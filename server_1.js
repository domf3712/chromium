const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const puppeteer = require("puppeteer");
const os = require("os");
const path = require("path");
const fs = require("fs");
const bcrypt = require("bcrypt");
const crypto = require("crypto");

const PORT = 3000;
const MAX_USERS_PER_SERVER = 3;

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(__dirname));
app.use(express.json());

const USERS_DIR = path.join(__dirname, "users");
const USERS_FILE = path.join(__dirname, "users.json");

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}
ensureDir(USERS_DIR);

function loadUsers() {
  if (fs.existsSync(USERS_FILE)) {
    return JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
  }
  return {};
}

function safeUserDirName(username) {
  const cleaned = String(username || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "_");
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

const SESSIONS_FILE = path.join(__dirname, "sessions.json");
const SESSION_TTL_MS = 45_000;

function readSessions() {
  if (!fs.existsSync(SESSIONS_FILE)) return {};
  try {
    const obj = JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8"));
    return obj && typeof obj === "object" ? obj : {};
  } catch {
    return {};
  }
}

function writeSessionsAtomic(sessions) {
  const tmp = `${SESSIONS_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(sessions, null, 2), "utf8");
  fs.renameSync(tmp, SESSIONS_FILE);
}

function cleanupStaleSessions(sessions) {
  const now = Date.now();
  for (const [user, sess] of Object.entries(sessions)) {
    const updatedAt = Number(sess?.updatedAt || 0);
    if (!updatedAt || now - updatedAt > SESSION_TTL_MS) {
      delete sessions[user];
    }
  }
  return sessions;
}

function tryAcquireSession(username, token) {
  const sessions = cleanupStaleSessions(readSessions());

  if (sessions[username]) {
    return { ok: false };
  }

  sessions[username] = {
    token,
    serverPort: PORT,
    pid: process.pid,
    socketId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  try {
    writeSessionsAtomic(sessions);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

function verifySession(username, token) {
  const sessions = cleanupStaleSessions(readSessions());
  const sess = sessions[username];
  if (!sess) return false;
  if (sess.token !== token) return false;
  return true;
}

function touchSession(username, token, patch = {}) {
  const sessions = cleanupStaleSessions(readSessions());
  const sess = sessions[username];
  if (!sess || sess.token !== token) return false;

  sessions[username] = {
    ...sess,
    ...patch,
    updatedAt: Date.now(),
  };

  try {
    writeSessionsAtomic(sessions);
    return true;
  } catch {
    return false;
  }
}

function releaseSession(username, token) {
  const sessions = cleanupStaleSessions(readSessions());
  const sess = sessions[username];
  if (!sess) return;
  if (sess.token !== token) return;

  delete sessions[username];
  try {
    writeSessionsAtomic(sessions);
  } catch {}
}

/**
 * IMPORTANT:
 * - DO NOT disable GPU if you want WebGL / games.
 * - DO NOT use flags that break site isolation/security unless absolutely necessary.
 */
const PUPPETEER_ARGS = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",

  // More "normal" behavior (helps modern webapps & Cloudflare)
  "--enable-features=NetworkService,NetworkServiceInProcess",
  "--disable-blink-features=AutomationControlled",

  // GPU / WebGL / Vulkan-ish friendliness
  "--ignore-gpu-blocklist",
  "--enable-gpu-rasterization",
  "--enable-zero-copy",
  "--use-gl=desktop",
  "--enable-webgl",
  "--enable-accelerated-2d-canvas",
  "--enable-features=Vulkan,UseSkiaRenderer",

  // Prefer X11 (you already had this)
  "--ozone-platform=x11",
];

async function launchBrowser({ userDataDir }) {
  const chromePath = process.env.CHROME_PATH || "/usr/bin/google-chrome";

  return puppeteer.launch({
    headless: false,
    executablePath: chromePath,
    userDataDir: userDataDir || undefined,
    defaultViewport: null,
    args: PUPPETEER_ARGS,
  });
}

/**
 * Light stealth patch (NOT perfect, but helps a lot vs. basic bot checks)
 */
async function installStealth(page) {
  if (!page || page.isClosed()) return;

  // A common UA is better than Puppeteer's default.
  // NOTE: Keep it realistic for your installed Chrome version if you want maximum consistency.
  const UA =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36";

  try {
    await page.setUserAgent(UA);
  } catch {}

  try {
    await page.setExtraHTTPHeaders({
      "accept-language": "en-US,en;q=0.9",
    });
  } catch {}

  const stealthScript = () => {
    try {
      // webdriver
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });

      // languages
      Object.defineProperty(navigator, "languages", {
        get: () => ["en-US", "en"],
      });

      // plugins (basic shape)
      Object.defineProperty(navigator, "plugins", {
        get: () => [1, 2, 3, 4, 5],
      });

      // chrome runtime (some checks look for this)
      window.chrome = window.chrome || {};
      window.chrome.runtime = window.chrome.runtime || {};

      // permissions query shim (common bot check)
      const originalQuery = window.navigator.permissions?.query;
      if (originalQuery) {
        window.navigator.permissions.query = (parameters) => {
          if (parameters && parameters.name === "notifications") {
            return Promise.resolve({ state: Notification.permission });
          }
          return originalQuery(parameters);
        };
      }
    } catch {}
  };

  try {
    await page.evaluateOnNewDocument(stealthScript);
  } catch {}
  try {
    await page.evaluate(stealthScript);
  } catch {}
}

async function installSingleTabMode(browser, page) {
  if (!browser || !page || page.isClosed()) return;

  if (!page.__singleTabInstalled) {
    page.__singleTabInstalled = true;

    const patch = () => {
      try {
        window.open = function (url) {
          if (url) {
            try {
              window.location.assign(url);
            } catch {
              window.location.href = url;
            }
          }
          return window;
        };

        document.addEventListener(
          "click",
          (e) => {
            const a = e.target?.closest?.("a");
            if (!a) return;

            if (a.target === "_blank") a.target = "_self";
            if (a.rel && typeof a.rel === "string") {
              a.rel = a.rel.replace(/\bnoopener\b|\bnoreferrer\b/gi, "").trim();
            }
          },
          true
        );
      } catch {}
    };

    try {
      await page.evaluateOnNewDocument(patch);
    } catch {}
    try {
      await page.evaluate(patch);
    } catch {}

    page.on("popup", async (popup) => {
      try {
        if (!popup || popup.isClosed()) return;

        await popup
          .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 15000 })
          .catch(() => {});
        const u = popup.url && popup.url();
        if (u && u !== "about:blank" && !page.isClosed()) {
          await page
            .goto(u, { waitUntil: "domcontentloaded", timeout: 15000 })
            .catch(() => {});
        }
      } finally {
        try {
          await popup.close();
        } catch {}
      }
    });
  }

  if (!browser.__singleTabTargetGuardInstalled) {
    browser.__singleTabTargetGuardInstalled = true;

    browser.on("targetcreated", async (target) => {
      try {
        const newPage = await target.page().catch(() => null);
        if (!newPage) return;

        const mainPage = browser.__singleTabMainPage;
        if (!mainPage || mainPage.isClosed()) {
          try {
            await newPage.close();
          } catch {}
          return;
        }

        if (newPage !== mainPage) {
          const u = typeof newPage.url === "function" ? newPage.url() : "";
          if (u && u !== "about:blank") {
            await mainPage
              .goto(u, { waitUntil: "domcontentloaded", timeout: 15000 })
              .catch(() => {});
          }
          try {
            await newPage.close();
          } catch {}
        }
      } catch {}
    });
  }

  browser.__singleTabMainPage = page;
}

async function insertTextIntoActiveElement(page, text) {
  const s = String(text ?? "");
  if (!page || page.isClosed()) return;

  try {
    await page.evaluate((t) => {
      const el = document.activeElement;
      if (!el) return;

      if (el.isContentEditable) {
        try {
          document.execCommand("insertText", false, t);
          return;
        } catch {}
        try {
          const sel = window.getSelection();
          if (sel && sel.rangeCount) {
            sel.deleteFromDocument();
            sel.getRangeAt(0).insertNode(document.createTextNode(t));
            return;
          }
        } catch {}
      }

      const tag = (el.tagName || "").toLowerCase();
      if (tag === "textarea" || tag === "input") {
        const start = el.selectionStart ?? el.value?.length ?? 0;
        const end = el.selectionEnd ?? el.value?.length ?? 0;
        const val = String(el.value ?? "");
        el.value = val.slice(0, start) + t + val.slice(end);
        const pos = start + t.length;
        try {
          el.setSelectionRange(pos, pos);
        } catch {}
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return;
      }

      try {
        document.execCommand("insertText", false, t);
      } catch {}
    }, s);
  } catch {}
}

async function getBestGuessSelectionText(page) {
  if (!page || page.isClosed()) return "";
  try {
    return await page.evaluate(() => {
      try {
        const sel = window.getSelection?.();
        const txt = sel ? String(sel.toString() || "") : "";
        if (txt) return txt;
      } catch {}

      const el = document.activeElement;
      if (el) {
        const tag = (el.tagName || "").toLowerCase();
        if (tag === "textarea" || tag === "input") {
          const val = String(el.value ?? "");
          const s = typeof el.selectionStart === "number" ? el.selectionStart : 0;
          const e = typeof el.selectionEnd === "number" ? el.selectionEnd : 0;
          if (e > s) return val.slice(s, e);
        }
      }
      return "";
    });
  } catch {
    return "";
  }
}

const activeUsers = {};
const userBrowsers = {};

app.post("/login", async (req, res) => {
  const { username, password } = req.body || {};
  const u = String(username || "").trim();
  const p = String(password || "");

  if (!u || !p) {
    return res
      .status(400)
      .json({ success: false, message: "Enter username and password" });
  }

  const users = loadUsers();
  if (!users[u]) {
    return res
      .status(401)
      .json({ success: false, message: "Invalid credentials" });
  }

  try {
    const match = await bcrypt.compare(p, users[u]);
    if (!match) {
      return res
        .status(401)
        .json({ success: false, message: "Invalid credentials" });
    }

    if (activeUsers[u]) {
      return res
        .status(403)
        .json({ success: false, message: "User already logged in" });
    }

    if (Object.keys(activeUsers).length >= MAX_USERS_PER_SERVER) {
      return res.status(429).json({
        success: false,
        message: `Server is full. Try the other server.`,
      });
    }

    const token = crypto.randomBytes(24).toString("hex");
    const acquired = tryAcquireSession(u, token);
    if (!acquired.ok) {
      return res
        .status(403)
        .json({ success: false, message: "User already logged in" });
    }

    return res.json({ success: true, username: u, token });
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
  let sessionToken = null;

  let isNavigating = false;
  let failCount = 0;

  const FRAME_INTERVAL = 16;
  let loopsStarted = false;

  let lastEmittedUrl = "";
  let lastSavedUrl = "";
  let lastSaveAt = 0;

  let heartbeatInterval = null;

  // Track server-side cursor position for pointer lock deltas
  let mousePos = { x: 0, y: 0 };

  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

  socket.on("clientViewport", (size) => {
    if (size && size.width && size.height) viewport = size;
  });

  socket.on("initUser", async (payload) => {
    const u = String(payload?.username || "").trim();
    const t = String(payload?.token || "").trim();

    if (!u || !t) {
      socket.emit("loginError", "Missing session token");
      return;
    }

    if (!verifySession(u, t)) {
      socket.emit("loginError", "Session expired or already used elsewhere");
      return;
    }

    const currentActiveSocket = activeUsers[u];
    if (currentActiveSocket && currentActiveSocket !== socket.id) {
      socket.emit("loginError", "User already logged in elsewhere");
      return;
    }

    if (!activeUsers[u] && Object.keys(activeUsers).length >= MAX_USERS_PER_SERVER) {
      socket.emit(
        "loginError",
        `Server is full (max ${MAX_USERS_PER_SERVER} users). Try the other server.`
      );
      return;
    }

    currentUser = u;
    sessionToken = t;
    activeUsers[currentUser] = socket.id;

    touchSession(currentUser, sessionToken, { socketId: socket.id });

    if (!heartbeatInterval) {
      heartbeatInterval = setInterval(() => {
        if (currentUser && sessionToken) touchSession(currentUser, sessionToken, {});
      }, 10_000);
    }

    socket.emit("loadBookmarks", loadBookmarks(currentUser));

    try {
      if (!userBrowsers[currentUser]) {
        const userDataDir = getPuppeteerProfileDir(currentUser);
        browser = await launchBrowser({ userDataDir });
        page = await browser.newPage();
        await page.setViewport(viewport);

        await installStealth(page);
        await installSingleTabMode(browser, page);

        const startUrl = loadLastUrl(currentUser) || "https://www.google.com";
        await page.goto(startUrl, { waitUntil: "domcontentloaded" });

        userBrowsers[currentUser] = { browser, page };
      } else {
        browser = userBrowsers[currentUser].browser;
        page = userBrowsers[currentUser].page;

        if (!page || page.isClosed()) {
          page = await browser.newPage();
          await page.setViewport(viewport);

          await installStealth(page);
          await installSingleTabMode(browser, page);

          const startUrl = loadLastUrl(currentUser) || "https://www.google.com";
          await page.goto(startUrl, { waitUntil: "domcontentloaded" });

          userBrowsers[currentUser].page = page;
        } else {
          await installStealth(page);
          await installSingleTabMode(browser, page);
        }
      }
    } catch (e) {
      console.error(`Failed to launch browser for ${currentUser}:`, e.message);
      socket.emit("loginError", "Failed to start browser");

      try {
        delete activeUsers[currentUser];
      } catch {}
      releaseSession(currentUser, sessionToken);

      currentUser = null;
      sessionToken = null;
      return;
    }

    if (!loopsStarted) {
      loopsStarted = true;

      const frameLoop = async () => {
        try {
          if (!page || page.isClosed()) return;
          const img = await page.screenshot({
            type: "jpeg",
            quality: 80,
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

            if (currentUser && url && url !== lastSavedUrl) {
              const now = Date.now();
              if (now - lastSaveAt > 6000) {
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
        const u2 = page.url();
        socket.emit("pageUrl", u2);
        if (currentUser) {
          saveLastUrl(currentUser, u2);
          lastSavedUrl = u2;
          lastSaveAt = Date.now();
        }
      }
    } catch {}

    socket.emit("pageReady");
  });

  socket.on("saveBookmarks", (bookmarks) => {
    if (currentUser) saveBookmarks(currentUser, bookmarks);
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
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20000 });
      failCount = 0;

      const u2 = page.url();
      socket.emit("pageUrl", u2);
      if (currentUser) saveLastUrl(currentUser, u2);
      lastSavedUrl = u2;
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

      const u2 = page.url();
      socket.emit("pageUrl", u2);
      if (currentUser) saveLastUrl(currentUser, u2);
      lastSavedUrl = u2;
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

      const u2 = page.url();
      socket.emit("pageUrl", u2);
      if (currentUser) saveLastUrl(currentUser, u2);
      lastSavedUrl = u2;
      lastSaveAt = Date.now();
    } catch {
    } finally {
      isNavigating = false;
    }
  });

  socket.on("reload", async () => {
    if (!page || page.isClosed() || isNavigating) return;
    try {
      isNavigating = true;
      await page
        .reload({ waitUntil: "domcontentloaded", timeout: 20000 })
        .catch(() => {});
      const u2 = page.url();
      socket.emit("pageUrl", u2);
      if (currentUser) saveLastUrl(currentUser, u2);
      lastSavedUrl = u2;
      lastSaveAt = Date.now();
    } finally {
      isNavigating = false;
    }
  });

  socket.on("pasteText", async (payload) => {
    if (!page || page.isClosed() || isNavigating) return;
    const text = String(payload?.text ?? "");
    if (!text) return;
    await insertTextIntoActiveElement(page, text);
  });

  socket.on("copyRequest", async () => {
    if (!page || page.isClosed()) return;
    const text = await getBestGuessSelectionText(page);
    if (text) socket.emit("clipboardText", text);
  });

  socket.on("cutRequest", async () => {
    if (!page || page.isClosed()) return;
    const text = await getBestGuessSelectionText(page);
    if (text) socket.emit("clipboardText", text);

    try {
      await page.keyboard.down("Control");
      await page.keyboard.press("x");
      await page.keyboard.up("Control");
    } catch {}
  });

  // Absolute mouse move (normal mode)
  socket.on("mousemove", (p) => {
    if (page && !page.isClosed() && !isNavigating) {
      mousePos.x = clamp(p.x, 0, viewport.width - 1);
      mousePos.y = clamp(p.y, 0, viewport.height - 1);
      page.mouse.move(mousePos.x, mousePos.y).catch(() => {});
    }
  });

  // Pointer-lock delta move (FPS mode)
  socket.on("mouseDelta", (d) => {
    if (!page || page.isClosed() || isNavigating) return;
    const dx = Number(d?.dx || 0);
    const dy = Number(d?.dy || 0);
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;

    mousePos.x = clamp(mousePos.x + dx, 0, viewport.width - 1);
    mousePos.y = clamp(mousePos.y + dy, 0, viewport.height - 1);
    page.mouse.move(mousePos.x, mousePos.y).catch(() => {});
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

    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }

    try {
      if (currentUser && page && !page.isClosed()) {
        saveLastUrl(currentUser, page.url());
      }
    } catch {}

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

    if (currentUser && sessionToken) {
      releaseSession(currentUser, sessionToken);
    }

    currentUser = null;
    sessionToken = null;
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

server.listen(PORT, () => {
  console.log(`Remote browser running on http://${ip}:${PORT}`);
});
