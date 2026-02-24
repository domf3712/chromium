const bcrypt = require("bcrypt");
const prompt = require("prompt-sync")({ sigint: true });
const fs = require("fs");
const path = require("path");

const USERS_FILE = path.join(__dirname, "users.json");

let users = {};
if (fs.existsSync(USERS_FILE)) {
  try {
    users = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
  } catch {
    console.error("users.json is corrupted");
    process.exit(1);
  }
} else {
  fs.writeFileSync(USERS_FILE, JSON.stringify({}, null, 2), "utf8");
}

const username = prompt("Enter username: ").trim();
if (!username) {
  console.log("Username cannot be empty");
  process.exit(1);
}

if (users[username]) {
  console.log(`User "${username}" already exists`);
  process.exit(1);
}

const password = prompt("Enter password: ", { echo: "*" });
if (!password) {
  console.log("Password cannot be empty");
  process.exit(1);
}

bcrypt
  .hash(password, 10)
  .then((hash) => {
    users[username] = hash;
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), "utf8");
    console.log(`\nUser "${username}" added successfully`);
  })
  .catch((err) => {
    console.error("Failed to create user:", err);
  });
