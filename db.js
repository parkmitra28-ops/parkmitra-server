const fs = require("fs");
const path = require("path");
const { initializeApp, cert, getApps } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

function getServiceAccount() {
  const secretPath = path.resolve("/etc/secrets/serviceAccountKey.json");
  if (fs.existsSync(secretPath)) {
    return JSON.parse(fs.readFileSync(secretPath, "utf8"));
  }
  const localPath = path.resolve("./serviceAccountKey.json");
  if (fs.existsSync(localPath)) {
    return JSON.parse(fs.readFileSync(localPath, "utf8"));
  }
  throw new Error("Firebase service account key not found.");
}

function initDb() {
  if (getApps().length === 0) {
    initializeApp({
      credential: cert(getServiceAccount()),
    });
  }
  return {
    db: getFirestore(),
    FieldValue,
  };
}

module.exports = initDb;