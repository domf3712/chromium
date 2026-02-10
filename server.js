const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const puppeteer = require("puppeteer");
const os = require("os");
const path = require("path");
const fs = require("fs");
const bcrypt = require("bcrypt");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(__dirname));
app.use(express.json());

const USERS_DIR = path.join(__dirname, "users");
const USERS_FILE = path.join(USERS_DIR, "users.json");

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}
ensureDir(USERS_DIR);

function isGuestUser(user) {
  const u = String(user || "");
  return !u || u === "guest" || u.startsWith("guest:");
}

function loadUsers() {
  if (fs.existsSync(USERS_FILE)) {
    return JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
  }
  return {};
}

function safeUserDirName(username) {
  const cleaned = String(username || "").trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned || "user";
}

function getUserDir(user) {
  const dir = path.join(USERS_DIR, safeUserDirName(user));
  ensureDir(dir);
  return dir;
}

function getBookmarksFile(user) {
  return path.join(getUserDir(user), "bookmarks.json");
}

function loadBookmarks(user) {
  if (isGuestUser(user)) return [];

  const file = getBookmarksFile(user);
  if (fs.existsSync(file)) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return [];
    }
  }

  const legacy = path.join(__dirname, `bookmarks_${user}.json`);
  if (fs.existsSync(legacy)) {
    try {
      const data = JSON.parse(fs.readFileSync(legacy, "utf8"));
      saveBookmarks(user, data);
      return data;
    } catch {
      return [];
    }
  }

  return [];
}

function saveBookmarks(user, bookmarks) {
  if (isGuestUser(user)) return;
  try {
    fs.writeFileSync(
      getBookmarksFile(user),
      JSON.stringify(bookmarks, null, 2),
      "utf8"
    );
  } catch (e) {
    console.error("Failed to save bookmarks:", e.message);
  }
}

function getLastUrlFile(user) {
  return path.join(getUserDir(user), "last_url.json");
}

function normalizeAndValidateUrl(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;

  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.toString();
  } catch {
    return null;
  }
}

function loadLastUrl(user) {
  if (isGuestUser(user)) return null;
  const file = getLastUrlFile(user);
  if (!fs.existsSync(file)) return null;

  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const candidate = typeof data === "string" ? data : data?.url;
    return normalizeAndValidateUrl(candidate);
  } catch {
    return null;
  }
}

function saveLastUrl(user, url) {
  if (isGuestUser(user)) return;
  const v = normalizeAndValidateUrl(url);
  if (!v) return;

  try {
    fs.writeFileSync(getLastUrlFile(user), JSON.stringify(v), "utf8");
  } catch (e) {
    console.error("Failed to save last URL:", e.message);
  }
}

function getPuppeteerProfileDir(user) {
  const profileDir = path.join(getUserDir(user), "puppeteer");
  ensureDir(profileDir);
  return profileDir;
}

const PUPPETEER_ARGS = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
  "--disable-features=IsolateOrigins,site-per-process",
  "--disable-web-security",
];

async function launchBrowser({ userDataDir }) {
  return puppeteer.launch({
    headless: "new",
    userDataDir: userDataDir || null,
    defaultViewport: null,
    args: PUPPETEER_ARGS,
  });
}

const activeUsers = {};
const userBrowsers = {};
const guestBrowsers = {};

app.post("/login", async (req, res) => {
  const { username, password } = req.body || {};
  const u = String(username || "").trim();
  const p = String(password || "");

  if (!u && !p) return res.json({ success: true, username: "guest" });

  if (!u || !p) {
    return res.status(400).json({
      success: false,
      message: "Enter username and password (or leave both blank for guest)",
    });
  }

  const users = loadUsers();
  if (!users[u])
    return res.status(401).json({ success: false, message: "Invalid credentials" });

  if (activeUsers[u])
    return res.status(403).json({ success: false, message: "User already logged in" });

  try {
    const match = await bcrypt.compare(p, users[u]);
    if (!match)
      return res.status(401).json({ success: false, message: "Invalid credentials" });

    activeUsers[u] = null;
    return res.json({ success: true, username: u });
  } catch (e) {
    console.error("Login error:", e);
    return res.status(500).json({ success: false, message: "Server error" });
  }
});

io.on("connection", (socket) => {
  console.log("Client connected", socket.id);

  let page = null;
  let browser = null;
  let viewport = { width: 1920, height: 1080 };
  let currentUser = null;
  let isNavigating = false;
  let failCount = 0;

  const FRAME_INTERVAL = 22;
  let loopsStarted = false;

  let lastEmittedUrl = "";
  let lastSavedUrl = "";
  let lastSaveAt = 0;

  socket.on("clientViewport", (size) => {
    if (size && size.width && size.height) viewport = size;
  });

  socket.on("initUser", async (user) => {
    user = String(user || "").trim() || "guest";
    if (user === "guest") user = `guest:${socket.id}`;

    currentUser = user;
    const isGuest = isGuestUser(currentUser);

    if (!isGuest) {
      const currentActiveSocket = activeUsers[currentUser];
      if (currentActiveSocket && currentActiveSocket !== socket.id) {
        socket.emit("loginError", "User already logged in elsewhere");
        return;
      }
      activeUsers[currentUser] = socket.id;
    }

    socket.emit("loadBookmarks", loadBookmarks(currentUser));

    try {
      if (isGuest) {
        if (!guestBrowsers[socket.id]) {
          browser = await launchBrowser({ userDataDir: null });
          page = await browser.newPage();
          await page.setViewport(viewport);
          await page.goto("https://www.google.com", { waitUntil: "domcontentloaded" });
          guestBrowsers[socket.id] = { browser, page };
        } else {
          ({ browser, page } = guestBrowsers[socket.id]);
          if (!page || page.isClosed()) {
            page = await browser.newPage();
            await page.setViewport(viewport);
            guestBrowsers[socket.id].page = page;
          }
        }
      } else {
        if (!userBrowsers[currentUser]) {
          const userDataDir = getPuppeteerProfileDir(currentUser);
          browser = await launchBrowser({ userDataDir });
          page = await browser.newPage();
          await page.setViewport(viewport);
          const startUrl = loadLastUrl(currentUser) || "https://www.google.com";
          await page.goto(startUrl, { waitUntil: "domcontentloaded" });
          userBrowsers[currentUser] = { browser, page };
        } else {
          browser = userBrowsers[currentUser].browser;
          page = userBrowsers[currentUser].page;
          if (!page || page.isClosed()) {
            page = await browser.newPage();
            await page.setViewport(viewport);
            const startUrl = loadLastUrl(currentUser) || "https://www.google.com";
            await page.goto(startUrl, { waitUntil: "domcontentloaded" });
            userBrowsers[currentUser].page = page;
          }
        }
      }
    } catch (e) {
      console.error(`Failed to launch browser for ${currentUser}:`, e.message);
      socket.emit("loginError", "Failed to start browser");
      if (!isGuest) delete activeUsers[currentUser];
      return;
    }

    if (!loopsStarted) {
      loopsStarted = true;

      const frameLoop = async () => {
        try {
          if (!page || page.isClosed()) return;
          const img = await page.screenshot({
            type: "jpeg",
            quality: 60,
            encoding: "base64",
          });
          socket.emit("frame", img);
        } catch {
        } finally {
          setTimeout(frameLoop, FRAME_INTERVAL);
        }
      };

      const urlLoop = async () => {
        try {
          if (page && !page.isClosed()) {
            const url = page.url();

            if (url && url !== lastEmittedUrl) {
              lastEmittedUrl = url;
              socket.emit("pageUrl", url);
            }

            if (
              currentUser &&
              !isGuestUser(currentUser) &&
              url &&
              url !== lastSavedUrl
            ) {
              const now = Date.now();
              if (now - lastSaveAt > 2000) {
                saveLastUrl(currentUser, url);
                lastSavedUrl = url;
                lastSaveAt = now;
              }
            }
          }
        } catch {
        }
        setTimeout(urlLoop, 1000);
      };

      frameLoop();
      urlLoop();
    }

    try {
      if (page && !page.isClosed()) {
        const u = page.url();
        socket.emit("pageUrl", u);
        if (currentUser && !isGuestUser(currentUser)) {
          saveLastUrl(currentUser, u);
          lastSavedUrl = u;
          lastSaveAt = Date.now();
        }
      }
    } catch {}

    socket.emit("pageReady");
  });

  socket.on("saveBookmarks", (bookmarks) => {
    if (currentUser && !isGuestUser(currentUser)) saveBookmarks(currentUser, bookmarks);
  });

  socket.on("resize", async (size) => {
    if (!size || !size.width || !size.height) return;
    viewport = { width: size.width, height: size.height };
    try {
      if (page && !page.isClosed()) await page.setViewport(viewport);
    } catch {}
  });

  socket.on("navigate", async (url) => {
    if (!page || page.isClosed() || isNavigating) return;
    try {
      isNavigating = true;
      if (!String(url || "").startsWith("http")) url = "https://" + url;
      await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: 15000,
      });
      failCount = 0;

      const u = page.url();
      socket.emit("pageUrl", u);
      if (currentUser && !isGuestUser(currentUser)) saveLastUrl(currentUser, u);
      lastSavedUrl = u;
      lastSaveAt = Date.now();
    } catch {
      failCount++;
      if (failCount >= 3 && page && !page.isClosed()) {
        try {
          await page.reload({ waitUntil: "domcontentloaded" });
        } catch {}
        failCount = 0;
      }
    } finally {
      isNavigating = false;
    }
  });

  socket.on("back", async () => {
    if (!page || page.isClosed() || isNavigating) return;
    try {
      isNavigating = true;
      await page.goBack({ waitUntil: "domcontentloaded" });

      const u = page.url();
      socket.emit("pageUrl", u);
      if (currentUser && !isGuestUser(currentUser)) saveLastUrl(currentUser, u);
      lastSavedUrl = u;
      lastSaveAt = Date.now();
    } catch {
    } finally {
      isNavigating = false;
    }
  });

  socket.on("forward", async () => {
    if (!page || page.isClosed() || isNavigating) return;
    try {
      isNavigating = true;
      await page.goForward({ waitUntil: "domcontentloaded" });

      const u = page.url();
      socket.emit("pageUrl", u);
      if (currentUser && !isGuestUser(currentUser)) saveLastUrl(currentUser, u);
      lastSavedUrl = u;
      lastSaveAt = Date.now();
    } catch {
    } finally {
      isNavigating = false;
    }
  });

  socket.on("mousemove", (p) => {
    if (page && !page.isClosed() && !isNavigating)
      page.mouse.move(p.x, p.y).catch(() => {});
  });

  socket.on("mousedown", (p) => {
    if (!page || page.isClosed() || isNavigating) return;
    page.mouse
      .down({ button: ["left", "middle", "right"][p.button] || "left" })
      .catch(() => {});
  });

  socket.on("mouseup", (p) => {
    if (!page || page.isClosed() || isNavigating) return;
    page.mouse
      .up({ button: ["left", "middle", "right"][p.button] || "left" })
      .catch(() => {});
  });

  socket.on("wheel", async (w) => {
    if (!page || page.isClosed() || isNavigating) return;
    try {
      await page.mouse.wheel({ deltaX: w.deltaX, deltaY: w.deltaY });
    } catch {}
  });

  socket.on("keyDown", async (k) => {
    if (!page || page.isClosed() || isNavigating) return;
    try {
      if (k.ctrl) await page.keyboard.down("Control");
      if (k.shift) await page.keyboard.down("Shift");
      if (k.alt) await page.keyboard.down("Alt");
      if (k.meta) await page.keyboard.down("Meta");
      if (k.key) await page.keyboard.press(k.key);
    } catch {}
  });

  socket.on("keyUp", async (k) => {
    if (!page || page.isClosed() || isNavigating) return;
    try {
      if (k.key) await page.keyboard.up(k.key);
    } catch {}
  });

  socket.on("disconnect", async () => {
    console.log("Client disconnected", socket.id);

    try {
      if (currentUser && !isGuestUser(currentUser) && page && !page.isClosed()) {
        saveLastUrl(currentUser, page.url());
      }
    } catch {}

    if (isGuestUser(currentUser)) {
      const entry = guestBrowsers[socket.id];
      if (entry) {
        try {
          await entry.browser.close();
        } catch {}
        delete guestBrowsers[socket.id];
      }
      return;
    }

    if (currentUser && activeUsers[currentUser] === socket.id) {
      const entry = userBrowsers[currentUser];
      if (entry) {
        try {
          await entry.browser.close();
        } catch {}
        delete userBrowsers[currentUser];
      }
      delete activeUsers[currentUser];
    }
  });
});

const ip = (() => {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return "127.0.0.1";
})();

server.listen(3000, () => {
  console.log(`Remote browser running on http://${ip}:3000`);
});
