const express = require("express");
const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const fs = require("fs");
const serviceAccount = fs.existsSync("/etc/secrets/serviceAccountKey.json")
  ? require("/etc/secrets/serviceAccountKey.json")
  : require("./serviceAccountKey.json");

initializeApp({
  credential: cert(serviceAccount),
});

const db = getFirestore();
const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;

app.get("/", (req, res) => {
  res.send("ParkMitra server is running!");
});

app.post("/api/update-wallet", async (req, res) => {
  const { ownerId, amount } = req.body;
  const numericAmount = Number(amount);

  if (!ownerId || !Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).send("अवैध माहिती.");
  }

  const platformFeePercent = 5; // तुमची टक्केवारी
  const razorpayFeePercent = 2; // Razorpay टक्केवारी

  const platformFee = numericAmount * (platformFeePercent / 100);
  const razorpayFee = numericAmount * (razorpayFeePercent / 100);
  const netAmount = numericAmount - platformFee - razorpayFee;

  try {
    const walletRef = db.collection("wallets").doc(ownerId);
    await db.runTransaction(async (transaction) => {
      const walletDoc = await transaction.get(walletRef);
      const currentBalance = walletDoc.exists ? walletDoc.data().balance : 0;
      transaction.set(walletRef, {
        balance: currentBalance + netAmount,
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true });
    });
    res.status(200).send("यशस्वी.");
  } catch (error) {
    res.status(500).send("त्रुटी: " + error.message);
  }
});
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log("Firebase Admin SDK initialized successfully!");
});