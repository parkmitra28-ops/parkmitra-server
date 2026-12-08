const express = require("express");
const Razorpay = require("razorpay");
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

// Render Environment Variables मधून Razorpay सुरक्षितपणे लोड करा
const razorpay =
  process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET
    ? new Razorpay({
        key_id: process.env.RAZORPAY_KEY_ID,
        key_secret: process.env.RAZORPAY_KEY_SECRET,
      })
    : null;

app.get("/", (req, res) => {
  res.send("ParkMitra server is running!");
});

// जुना वॉलेट अपडेट रौट (तसाच सुरक्षित ठेवला आहे)
app.post("/api/update-wallet", async (req, res) => {
  const { ownerId, amount } = req.body;
  const numericAmount = Number(amount);

  if (!ownerId || !Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).send("अवैध माहिती.");
  }

  const platformFeePercent = 5;
  const razorpayFeePercent = 2;

  const platformFee = numericAmount * (platformFeePercent / 100);
  const razorpayFee = numericAmount * (razorpayFeePercent / 100);
  const netAmount = numericAmount - platformFee - razorpayFee;

  try {
    const walletRef = db.collection("wallets").doc(ownerId);
    await db.runTransaction(async (transaction) => {
      const walletDoc = await transaction.get(walletRef);
      const currentBalance = walletDoc.exists ? walletDoc.data().balance : 0;
      transaction.set(
        walletRef,
        {
          balance: currentBalance + netAmount,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });
    res.status(200).send("यशस्वी.");
  } catch (error) {
    res.status(500).send("त्रुटी: " + error.message);
  }
});

// १. लँड ओनरचे बँक खाते Firestore आणि Razorpay Route वर नोंदवणे
app.post("/api/register-landowner-bank", async (req, res) => {
  const { uid, name, email, phone, accountNumber, ifscCode, panNumber, upiId } =
    req.body;

  if (!uid || !name || !accountNumber || !ifscCode) {
    return res.status(400).json({ error: "Missing required bank details." });
  }

  try {
    const bankRef = db.collection("landowner_bank_details").doc(uid);

    // Firestore मध्ये बँक डिटेल्स सेव्ह/अपडेट करा
    await bankRef.set(
      {
        uid,
        accountHolderName: name,
        email: email || "",
        accountNumber,
        ifscCode: ifscCode.toUpperCase(),
        panNumber: panNumber ? panNumber.toUpperCase() : "",
        upiId: upiId || "",
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    // Razorpay Keys उपलब्ध असल्यास Linked Account तयार करा
    let razorpayAccountId = null;
    if (razorpay && email && panNumber) {
      try {
        const linkedAccount = await razorpay.accounts.create({
          email,
          phone: phone || "9999999999",
          type: "route",
          legal_business_name: name,
          business_type: "individual",
          contact_name: name,
          profile: {
            category: "parking",
            subcategory: "parking_lot",
          },
          legal_info: {
            pan: panNumber.toUpperCase(),
          },
        });
        razorpayAccountId = linkedAccount.id;

        await bankRef.update({
          razorpayAccountId,
          isVerified: true,
        });
      } catch (rzpErr) {
        console.warn("Razorpay Route skipped/pending:", rzpErr.message);
      }
    }

    return res.status(200).json({
      success: true,
      razorpayAccountId,
      message: razorpayAccountId
        ? "Bank & Razorpay Linked Account saved."
        : "Bank details saved to Firestore (Razorpay Route pending).",
    });
  } catch (error) {
    console.error("Register Bank Error:", error);
    return res.status(500).json({ error: error.message });
  }
});

// २. पेमेंट यशस्वी झाल्यावर लँड ओनरला पैसे ट्रान्सफर करणे
app.post("/api/transfer-to-landowner", async (req, res) => {
  const { ownerId, paymentId, amount } = req.body;
  const numericAmount = Number(amount);

  if (!ownerId || !Number.isFinite(numericAmount) || numericAmount <= 0) {
    return res.status(400).json({ error: "Invalid ownerId or amount." });
  }

  const platformFeePercent = 5;
  const razorpayFeePercent = 2;
  const netAmount =
    numericAmount -
    numericAmount * (platformFeePercent / 100) -
    numericAmount * (razorpayFeePercent / 100);

  try {
    const bankDoc = await db
      .collection("landowner_bank_details")
      .doc(ownerId)
      .get();
    const razorpayAccountId = bankDoc.exists
      ? bankDoc.data().razorpayAccountId
      : null;

    // जर Razorpay Route आणि Linked Account तयार असेल, तर थेट बँकेत ट्रान्सफर करा
    if (razorpay && razorpayAccountId && paymentId) {
      const transfer = await razorpay.payments.transfer(paymentId, {
        transfers: [
          {
            account: razorpayAccountId,
            amount: Math.round(netAmount * 100), // रक्कम पैशांत (paise)
            currency: "INR",
            notes: {
              ownerId,
              purpose: "Park Mitra Slot Payout",
            },
            on_hold: 0,
          },
        ],
      });

      await db.collection("payouts").add({
        ownerId,
        paymentId,
        razorpayAccountId,
        grossAmount: numericAmount,
        netAmount,
        status: "transferred",
        transferId: transfer.items?.[0]?.id || null,
        createdAt: FieldValue.serverTimestamp(),
      });

      return res.status(200).json({ success: true, mode: "route_transfer", netAmount });
    }

    // अन्यथा तात्पुरते wallets मध्ये जमा करा (जेणेकरून हिशोब चुकणार नाही)
    const walletRef = db.collection("wallets").doc(ownerId);
    await db.runTransaction(async (transaction) => {
      const walletDoc = await transaction.get(walletRef);
      const currentBalance = walletDoc.exists ? walletDoc.data().balance : 0;
      transaction.set(
        walletRef,
        {
          balance: currentBalance + netAmount,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });

    return res.status(200).json({
      success: true,
      mode: "wallet_fallback",
      netAmount,
    });
  } catch (error) {
    console.error("Transfer Error:", error);
    return res.status(500).json({ error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log("Firebase Admin SDK initialized successfully!");
});