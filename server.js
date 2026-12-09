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

const razorpay =
  process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET
    ? new Razorpay({
        key_id: process.env.RAZORPAY_KEY_ID,
        key_secret: process.env.RAZORPAY_KEY_SECRET,
      })
    : null;

function roundTwo(num) {
  return Number(Number(num).toFixed(2));
}

app.get("/", (req, res) => {
  res.send("ParkMitra server is running!");
});

// १. लँड ओनरचे बँक डिटेल्स Firestore मध्ये सेव्ह करणे
app.post("/api/register-landowner-bank", async (req, res) => {
  const { uid, name, email, phone, accountNumber, ifscCode, panNumber, upiId } =
    req.body;

  if (!uid || !name || !accountNumber || !ifscCode) {
    return res.status(400).json({ error: "Missing required bank details." });
  }

  try {
    const bankRef = db.collection("landowner_bank_details").doc(uid);

    await bankRef.set(
      {
        uid,
        accountHolderName: name,
        email: email || "",
        phone: phone || "",
        accountNumber: String(accountNumber).trim(),
        ifscCode: String(ifscCode).trim().toUpperCase(),
        panNumber: panNumber ? String(panNumber).trim().toUpperCase() : "",
        upiId: upiId ? String(upiId).trim().toLowerCase() : "",
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    let razorpayAccountId = null;
    if (
      process.env.ENABLE_RAZORPAY_ROUTE === "true" &&
      razorpay &&
      email &&
      panNumber
    ) {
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
            pan: String(panNumber).trim().toUpperCase(),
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
        : "Bank details saved to Firestore (Route disabled; wallet/payout flow active).",
    });
  } catch (error) {
    console.error("Register Bank Error:", error);
    return res.status(500).json({ error: error.message });
  }
});

// २. पेमेंट यशस्वी झाल्यावर लँड ओनरला मूळ रक्कम देणे (ग्राहक फी भरेल)
app.post("/api/transfer-to-landowner", async (req, res) => {
  const { ownerId, paymentId, amount } = req.body;
  const baseAmount = Number(amount); // मूळ रक्कम (उदा. 100)

  if (!ownerId || !Number.isFinite(baseAmount) || baseAmount <= 0) {
    return res.status(400).json({ error: "Invalid ownerId or amount." });
  }

  // Duplicate payment credit टाळण्यासाठी तपासणी
  if (paymentId) {
    const existingPayout = await db
      .collection("payouts")
      .where("paymentId", "==", String(paymentId).trim())
      .limit(1)
      .get();

    if (!existingPayout.empty) {
      return res.status(200).json({
        success: true,
        duplicate: true,
        message: "Payout already recorded for this paymentId.",
      });
    }
  }

  // फी ची गणना
  const platformFeePercent = 2;
  const razorpayFeePercent = 2;

  const platformFee = roundTwo(baseAmount * (platformFeePercent / 100));
  const razorpayFee = roundTwo(baseAmount * (razorpayFeePercent / 100));
  const totalCharge = roundTwo(baseAmount + platformFee + razorpayFee); // ग्राहकाकडून घ्यायची एकूण रक्कम (उदा. 104)

  try {
    const bankDoc = await db
      .collection("landowner_bank_details")
      .doc(ownerId)
      .get();
    const razorpayAccountId = bankDoc.exists
      ? bankDoc.data().razorpayAccountId
      : null;

    if (
      process.env.ENABLE_RAZORPAY_ROUTE === "true" &&
      razorpay &&
      razorpayAccountId &&
      paymentId
    ) {
      // route द्वारे पूर्ण मूळ रक्कम (baseAmount) मालकाला ट्रान्सफर होईल
      const transfer = await razorpay.payments.transfer(paymentId, {
        transfers: [
          {
            account: razorpayAccountId,
            amount: Math.round(baseAmount * 100),
            currency: "INR",
            notes: {
              ownerId,
              purpose: "Park Mitra Slot Payout",
            },
            on_hold: 0,
          },
        ],
      });

      const payoutRef = await db.collection("payouts").add({
        ownerId,
        paymentId: String(paymentId).trim(),
        razorpayAccountId,
        grossAmount: roundTwo(totalCharge),
        platformFee,
        razorpayFee,
        netAmount: baseAmount,
        status: "transferred",
        transferId: transfer.items?.[0]?.id || null,
        createdAt: FieldValue.serverTimestamp(),
      });

      return res.status(200).json({
        success: true,
        mode: "route_transfer",
        payoutId: payoutRef.id,
        totalCharge,
        platformFee,
        razorpayFee,
        payoutAmount: baseAmount,
      });
    }

    // Wallet fallback द्वारे मूळ रक्कम मालकाच्या वॉलेटमध्ये जमा होईल
    const walletRef = db.collection("wallets").doc(ownerId);
    await db.runTransaction(async (transaction) => {
      const walletDoc = await transaction.get(walletRef);
      const currentBalance = walletDoc.exists
        ? Number(walletDoc.data().balance || 0)
        : 0;
      transaction.set(
        walletRef,
        {
          uid: ownerId,
          balance: roundTwo(currentBalance + baseAmount),
          lastPaymentId: paymentId ? String(paymentId).trim() : null,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });

    const payoutRef = await db.collection("payouts").add({
      ownerId,
      paymentId: paymentId ? String(paymentId).trim() : null,
      grossAmount: roundTwo(totalCharge),
      platformFee,
      razorpayFee,
      netAmount: baseAmount,
      status: "credited_to_wallet",
      createdAt: FieldValue.serverTimestamp(),
    });

    return res.status(200).json({
      success: true,
      mode: "wallet_fallback",
      payoutId: payoutRef.id,
      totalCharge,
      platformFee,
      razorpayFee,
      payoutAmount: baseAmount,
    });
  } catch (error) {
    console.error("Transfer Error:", error);
    return res.status(500).json({ error: error.message });
  }
});

// ३. लँडओनरला थेट पैसे दिल्यावर त्याची नोंद करणे व वॉलेट बॅलन्स अद्ययावत करणे
app.post("/api/record-manual-settlement", async (req, res) => {
  const { ownerId, amount, utrOrRefId, notes } = req.body;
  const numericAmount = Number(amount);

  if (
    !ownerId ||
    !Number.isFinite(numericAmount) ||
    numericAmount <= 0 ||
    !utrOrRefId
  ) {
    return res.status(400).json({ error: "Invalid payout details." });
  }

  const settledAmount = roundTwo(numericAmount);

  try {
    const walletRef = db.collection("wallets").doc(ownerId);
    let remainingBalance = 0;

    await db.runTransaction(async (transaction) => {
      const walletDoc = await transaction.get(walletRef);
      const currentBalance = walletDoc.exists
        ? Number(walletDoc.data().balance || 0)
        : 0;

      if (settledAmount > roundTwo(currentBalance)) {
        throw new Error(
          `Settlement amount (${settledAmount}) exceeds wallet balance (${roundTwo(currentBalance)}).`
        );
      }

      remainingBalance = roundTwo(currentBalance - settledAmount);

      transaction.set(
        walletRef,
        {
          uid: ownerId,
          balance: remainingBalance,
          lastSettledAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });

    const payoutRef = await db.collection("payouts").add({
      ownerId,
      netAmount: settledAmount,
      remainingWalletBalance: remainingBalance,
      status: "settled",
      utrOrRefId: String(utrOrRefId).trim(),
      notes: notes || "Manual payout via bank/UPI",
      settledAt: FieldValue.serverTimestamp(),
    });

    return res.status(200).json({
      success: true,
      message: "Manual settlement recorded.",
      payoutId: payoutRef.id,
      remainingBalance,
    });
  } catch (error) {
    console.error("Manual Settlement Error:", error);
    const statusCode = error.message.includes("exceeds wallet balance")
      ? 400
      : 500;
    return res.status(statusCode).json({ error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log("Firebase Admin SDK initialized successfully!");
});
