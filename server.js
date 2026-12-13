const express = require("express");
const crypto = require("crypto");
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

app.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);

const PORT = process.env.PORT || 3000;

const razorpay =
  process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET
    ? new Razorpay({
        key_id: process.env.RAZORPAY_KEY_ID,
        key_secret: process.env.RAZORPAY_KEY_SECRET,
      })
    : null;

// १ रुपया = १०० पैसे (पूर्णांकात हिशोब)
function toPaise(rupees) {
  return Math.round(Number(rupees) * 100);
}

function toRupees(paise) {
  return Number((paise / 100).toFixed(2));
}

// १०० पॉईंट्स = ₹१.
// नियम: Referral Points फक्त Parking Charge + Platform Fee वरच वापरता येतील, Gateway Fee वर नाही.
// लँड ओनरची मूळ रक्कम (baseAmount) कधीही कमी होणार नाही.
function calculateBreakdown(baseAmount, pointsUsed = 0) {
  const platformFeePercent = 2;
  const razorpayFeePercent = 2.36; // 2% + 18% GST = 2.36% (₹100 वर ₹2.36)

  const basePaise = toPaise(baseAmount);
  const platformFeePaise = Math.round(basePaise * (platformFeePercent / 100));
  const razorpayFeePaise = Math.round(basePaise * (razorpayFeePercent / 100));

  const rawCustomerChargePaise = basePaise + platformFeePaise + razorpayFeePaise;

  // पॉईंट्स फक्त Parking Charge + Platform Fee पर्यंतच मर्यादित (Gateway Fee वर नाही)
  const maxRedeemablePaise = basePaise + platformFeePaise;

  const rawSafePoints = Math.max(0, Math.floor(Number(pointsUsed) || 0));
  const usablePoints = Math.min(maxRedeemablePaise, rawSafePoints);
  const pointsDiscountPaise = Math.floor(usablePoints / 100) * 100;

  const finalCustomerChargePaise = Math.max(
    razorpayFeePaise,
    rawCustomerChargePaise - pointsDiscountPaise
  );

  // Platform Fee मधून डिस्काउंट वजा केल्यावर उरणारा निव्वळ नफा
  const netPlatformFeePaise = Math.max(0, platformFeePaise - pointsDiscountPaise);

  return {
    baseAmount: toRupees(basePaise),
    platformFeePercent,
    razorpayFeePercent,
    platformFee: toRupees(platformFeePaise),
    netPlatformFee: toRupees(netPlatformFeePaise),
    razorpayFee: toRupees(razorpayFeePaise),
    rawCustomerCharge: toRupees(rawCustomerChargePaise),
    pointsUsed: pointsDiscountPaise,
    pointsDiscount: toRupees(pointsDiscountPaise),
    totalCustomerCharge: toRupees(finalCustomerChargePaise),
    landownerPayable: toRupees(basePaise),

    // Internal Paise values for calculation
    basePaise,
    platformFeePaise,
    netPlatformFeePaise,
    razorpayFeePaise,
    finalCustomerChargePaise,
  };
}

app.get("/", (req, res) => {
  res.send("ParkMitra server is running (Paise & Gateway Fee Logic Active)!");
});

// १. लँड ओनरचे बँक डिटेल्स व रेझरपे लिंक अकाऊंट Firestore मध्ये सेव्ह करणे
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
        : "Bank details saved to Firestore.",
    });
  } catch (error) {
    console.error("Register Bank Error:", error);
    return res.status(500).json({ error: error.message });
  }
});

// मुख्य प्रोसेसिंग फंक्शन: पूर्ण हिशोब (पैशांत), पॉईंट्स कपात आणि Firestore मध्ये सर्व नोंदी
async function processBookingPayout({
  ownerId,
  paymentId,
  bookingId,
  customerId,
  baseAmount,
  pointsUsed = 0,
}) {
  const numericBase = Number(baseAmount);
  if (!ownerId || !Number.isFinite(numericBase) || numericBase <= 0) {
    throw new Error("Invalid ownerId or baseAmount.");
  }

  const cleanPaymentId = paymentId ? String(paymentId).trim() : null;

  if (cleanPaymentId) {
    const existingTx = await db
      .collection("transactions")
      .where("paymentId", "==", cleanPaymentId)
      .limit(1)
      .get();

    if (!existingTx.empty) {
      const existingData = existingTx.docs[0].data();
      return {
        duplicate: true,
        transactionId: existingTx.docs[0].id,
        ...existingData,
      };
    }
  }

  const breakdown = calculateBreakdown(numericBase, pointsUsed);

  // ग्राहकाचे रेफरल पॉईंट्स वापरले असल्यास users कलेक्शनमधून सुरक्षितपणे वजा करणे
  if (customerId && breakdown.pointsUsed > 0) {
    const userRef = db.collection("users").doc(customerId);
    await db.runTransaction(async (transaction) => {
      const userDoc = await transaction.get(userRef);
      if (userDoc.exists) {
        const currentPoints = Math.max(
          0,
          Math.floor(Number(userDoc.data()?.points || 0))
        );
        const actualDeduction = Math.min(currentPoints, breakdown.pointsUsed);
        const updatedPoints = currentPoints - actualDeduction;

        transaction.set(
          userRef,
          {
            points: updatedPoints,
            lastPointsRedeemedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
    });
  }

  const bankDoc = await db
    .collection("landowner_bank_details")
    .doc(ownerId)
    .get();
  const razorpayAccountId = bankDoc.exists
    ? bankDoc.data().razorpayAccountId
    : null;

  let mode = "wallet_fallback";
  let payoutStatus = "credited_to_wallet";
  let transferId = null;

  if (
    process.env.ENABLE_RAZORPAY_ROUTE === "true" &&
    razorpay &&
    razorpayAccountId &&
    cleanPaymentId
  ) {
    try {
      const transfer = await razorpay.payments.transfer(cleanPaymentId, {
        transfers: [
          {
            account: razorpayAccountId,
            amount: breakdown.basePaise, // लँड ओनरला 100% मूळ रक्कम
            currency: "INR",
            notes: {
              ownerId,
              bookingId: bookingId || "",
              purpose: "Park Mitra Slot Payout",
            },
            on_hold: 0,
          },
        ],
      });

      mode = "route_transfer";
      payoutStatus = "transferred";
      transferId = transfer.items?.[0]?.id || null;
    } catch (routeErr) {
      console.warn(
        "Razorpay transfer failed, defaulting to wallet:",
        routeErr.message
      );
    }
  }

  if (mode === "wallet_fallback") {
    const walletRef = db.collection("wallets").doc(ownerId);
    await db.runTransaction(async (transaction) => {
      const walletDoc = await transaction.get(walletRef);
      const data = walletDoc.exists ? walletDoc.data() : {};

      const currentBalancePaise = toPaise(data.balance || 0);
      const currentTotalEarnedPaise = toPaise(data.totalEarned || 0);
      const currentTotalSettledPaise = toPaise(data.totalSettled || 0);

      const newBalance = toRupees(currentBalancePaise + breakdown.basePaise);
      const newTotalEarned = toRupees(
        currentTotalEarnedPaise + breakdown.basePaise
      );

      transaction.set(
        walletRef,
        {
          uid: ownerId,
          balance: newBalance,
          totalEarned: newTotalEarned,
          totalSettled: toRupees(currentTotalSettledPaise),
          lastPaymentId: cleanPaymentId,
          lastCreditedAmount: breakdown.baseAmount,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });
  }

  // १. पूर्ण व्यवहार (Transaction) ची नोंद
  const txRef = await db.collection("transactions").add({
    ownerId,
    customerId: customerId || null,
    bookingId: bookingId || null,
    paymentId: cleanPaymentId,
    transferId,
    mode,
    status: "completed",
    baseAmount: breakdown.baseAmount,
    platformFeePercent: breakdown.platformFeePercent,
    platformFee: breakdown.platformFee,
    netPlatformFee: breakdown.netPlatformFee,
    razorpayFeePercent: breakdown.razorpayFeePercent,
    razorpayFee: breakdown.razorpayFee,
    rawCustomerCharge: breakdown.rawCustomerCharge,
    pointsUsed: breakdown.pointsUsed,
    pointsDiscount: breakdown.pointsDiscount,
    totalCustomerCharge: breakdown.totalCustomerCharge,
    landownerShare: breakdown.baseAmount,
    createdAt: FieldValue.serverTimestamp(),
  });

  // २. लँड ओनरच्या पेआउटची नोंद
  const payoutRef = await db.collection("payouts").add({
    ownerId,
    bookingId: bookingId || null,
    paymentId: cleanPaymentId,
    razorpayAccountId: razorpayAccountId || null,
    transferId,
    grossAmount: breakdown.rawCustomerCharge,
    pointsDiscount: breakdown.pointsDiscount,
    platformFee: breakdown.platformFee,
    razorpayFee: breakdown.razorpayFee,
    netAmount: breakdown.baseAmount,
    status: payoutStatus,
    createdAt: FieldValue.serverTimestamp(),
  });

  // ३. प्लॅटफॉर्म फी आणि रेझरपे फीची स्वतंत्र नोंद
  const feeRef = await db.collection("platform_fees").add({
    ownerId,
    bookingId: bookingId || null,
    paymentId: cleanPaymentId,
    baseAmount: breakdown.baseAmount,
    platformFee: breakdown.platformFee,
    netPlatformFee: breakdown.netPlatformFee,
    razorpayFee: breakdown.razorpayFee,
    pointsDiscount: breakdown.pointsDiscount,
    totalFees: toRupees(breakdown.platformFeePaise + breakdown.razorpayFeePaise),
    createdAt: FieldValue.serverTimestamp(),
  });

  return {
    duplicate: false,
    mode,
    transactionId: txRef.id,
    payoutId: payoutRef.id,
    feeRecordId: feeRef.id,
    ...breakdown,
  };
}

// २. पेमेंट झाल्यावर लँड ओनरला मूळ रक्कम देणे
app.post("/api/transfer-to-landowner", async (req, res) => {
  const { ownerId, paymentId, amount, bookingId, customerId, pointsUsed } =
    req.body;
  const baseAmount = Number(amount);

  if (!ownerId || !Number.isFinite(baseAmount) || baseAmount <= 0) {
    return res.status(400).json({ error: "Invalid ownerId or amount." });
  }

  try {
    const result = await processBookingPayout({
      ownerId,
      paymentId,
      bookingId,
      customerId,
      baseAmount,
      pointsUsed: Number(pointsUsed) || 0,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    console.error("Transfer Error:", error);
    return res.status(500).json({ error: error.message });
  }
});

// ३. Razorpay Webhook Endpoint
app.post("/api/razorpay-webhook", async (req, res) => {
  try {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    const signature = req.headers["x-razorpay-signature"];

    if (webhookSecret) {
      if (!signature || !req.rawBody) {
        return res.status(400).json({ error: "Missing webhook signature." });
      }
      const expectedSignature = crypto
        .createHmac("sha256", webhookSecret)
        .update(req.rawBody)
        .digest("hex");

      if (expectedSignature !== signature) {
        return res.status(400).json({ error: "Invalid webhook signature." });
      }
    }

    const event = req.body?.event;

    if (event === "payment.captured" || event === "order.paid") {
      const paymentEntity = req.body?.payload?.payment?.entity;
      const notes = paymentEntity?.notes || {};

      const ownerId = notes.ownerId;
      const bookingId = notes.bookingId || null;
      const customerId = notes.customerId || null;
      const baseAmount = notes.baseAmount ? Number(notes.baseAmount) : 0;
      const pointsUsed = notes.pointsUsed ? Number(notes.pointsUsed) : 0;

      if (ownerId && baseAmount > 0) {
        await processBookingPayout({
          ownerId,
          paymentId: paymentEntity.id,
          bookingId,
          customerId,
          baseAmount,
          pointsUsed,
        });
      }
    }
    return res.status(200).json({ received: true });
  } catch (error) {
    console.error("Webhook Error:", error);
    return res.status(500).json({ error: error.message });
  }
});

// ४. लँड ओनरला थेट पैसे दिल्यावर नोंद करणे (Manual Settlement)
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

  const settledAmountPaise = toPaise(numericAmount);

  try {
    const walletRef = db.collection("wallets").doc(ownerId);
    let remainingBalance = 0;

    await db.runTransaction(async (transaction) => {
      const walletDoc = await transaction.get(walletRef);
      const currentBalancePaise = walletDoc.exists
        ? toPaise(walletDoc.data().balance || 0)
        : 0;
      const currentTotalSettledPaise = toPaise(
        walletDoc.data()?.totalSettled || 0
      );

      if (settledAmountPaise > currentBalancePaise) {
        throw new Error(`Settlement amount exceeds available wallet balance.`);
      }

      const remainingBalancePaise = currentBalancePaise - settledAmountPaise;
      const nextTotalSettledPaise =
        currentTotalSettledPaise + settledAmountPaise;

      remainingBalance = toRupees(remainingBalancePaise);

      transaction.set(
        walletRef,
        {
          uid: ownerId,
          balance: remainingBalance,
          totalSettled: toRupees(nextTotalSettledPaise),
          lastSettledAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });

    const payoutRef = await db.collection("payouts").add({
      ownerId,
      netAmount: toRupees(settledAmountPaise),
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
    const statusCode = error.message.includes("exceeds") ? 400 : 500;
    return res.status(statusCode).json({ error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log("Firebase Admin SDK initialized successfully!");
});
