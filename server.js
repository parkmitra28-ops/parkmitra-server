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

function roundTwo(num) {
  return Number(Number(num).toFixed(2));
}

// १०० पॉईंट्स = ₹१. लँड ओनरची मूळ रक्कम (baseAmount) कधीही कमी होणार नाही.
function calculateBreakdown(baseAmount, pointsUsed = 0) {
  const platformFeePercent = 2;
  const razorpayFeePercent = 2;

  const cleanBase = roundTwo(baseAmount);
  const platformFee = roundTwo(cleanBase * (platformFeePercent / 100));
  const razorpayFee = roundTwo(cleanBase * (razorpayFeePercent / 100));
  const rawCustomerCharge = roundTwo(cleanBase + platformFee + razorpayFee);

  const safePoints = Math.max(0, Math.floor(Number(pointsUsed) || 0));
  const pointsDiscount = roundTwo(safePoints / 100);
  const finalCustomerCharge = roundTwo(
    Math.max(0, rawCustomerCharge - pointsDiscount)
  );

  return {
    baseAmount: cleanBase,
    platformFeePercent,
    razorpayFeePercent,
    platformFee,
    razorpayFee,
    rawCustomerCharge,
    pointsUsed: safePoints,
    pointsDiscount,
    totalCustomerCharge: finalCustomerCharge,
    landownerPayable: cleanBase,
  };
}

app.get("/", (req, res) => {
  res.send("ParkMitra server is running!");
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

// मुख्य प्रोसेसिंग फंक्शन: पूर्ण हिशोब, पॉईंट्स कपात आणि Firestore मध्ये सर्व नोंदी करणे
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

  // ग्राहकाचे रेफरल पॉईंट्स वापरले असल्यास users कलेक्शनमधून वजा करणे
  if (customerId && breakdown.pointsUsed > 0) {
    const userRef = db.collection("users").doc(customerId);
    await db.runTransaction(async (transaction) => {
      const userDoc = await transaction.get(userRef);
      if (userDoc.exists) {
        const currentPoints = Number(userDoc.data()?.points || 0);
        const updatedPoints = Math.max(0, currentPoints - breakdown.pointsUsed);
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
            amount: Math.round(breakdown.baseAmount * 100),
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
      const currentBalance = Number(data.balance || 0);
      const currentTotalEarned = Number(data.totalEarned || 0);
      const currentTotalSettled = Number(data.totalSettled || 0);

      transaction.set(
        walletRef,
        {
          uid: ownerId,
          balance: roundTwo(currentBalance + breakdown.baseAmount),
          totalEarned: roundTwo(currentTotalEarned + breakdown.baseAmount),
          totalSettled: currentTotalSettled,
          lastPaymentId: cleanPaymentId,
          lastCreditedAmount: breakdown.baseAmount,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });
  }

  // १. पूर्ण व्यवहार (Transaction) ची नोंद (पॉईंट्स डिस्काउंट आणि लँड ओनरचा वाटा स्पष्ट)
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
    razorpayFeePercent: breakdown.razorpayFeePercent,
    razorpayFee: breakdown.razorpayFee,
    rawCustomerCharge: breakdown.rawCustomerCharge,
    pointsUsed: breakdown.pointsUsed,
    pointsDiscount: breakdown.pointsDiscount,
    totalCustomerCharge: breakdown.totalCustomerCharge,
    landownerShare: breakdown.baseAmount,
    platformSubsidyForPoints: breakdown.pointsDiscount,
    createdAt: FieldValue.serverTimestamp(),
  });

  // २. लँड ओनरच्या पेआउटची नोंद (नेहमी मूळ रक्कमच netAmount म्हणून राहील)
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
    razorpayFee: breakdown.razorpayFee,
    pointsDiscount: breakdown.pointsDiscount,
    totalFees: roundTwo(breakdown.platformFee + breakdown.razorpayFee),
    createdAt: FieldValue.serverTimestamp(),
  });

  return {
    duplicate: false,
    mode,
    transactionId: txRef.id,
    payoutId: payoutRef.id,
    feeRecordId: feeRef.id,
    ...breakdown,
    payoutAmount: breakdown.baseAmount,
  };
}

// २. पेमेंट झाल्यावर लँड ओनरला मूळ रक्कम देणे (API Endpoint)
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
  console.log(
    "Raw Body received:",
    req.rawBody ? req.rawBody.toString() : "empty"
  );
  console.log("Headers received:", JSON.stringify(req.headers));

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
        console.error(
          "Signature mismatch. Expected:",
          expectedSignature,
          "Got:",
          signature
        );
        return res.status(400).json({ error: "Invalid webhook signature." });
      }
    }

    const event = req.body?.event;
    console.log("Webhook event received:", event);

    if (event === "payment.captured" || event === "order.paid") {
      const paymentEntity = req.body?.payload?.payment?.entity;
      const notes = paymentEntity?.notes || {};

      console.log("Payment Entity:", JSON.stringify(paymentEntity));
      console.log("Notes received:", JSON.stringify(notes));

      const ownerId = notes.ownerId;
      const bookingId = notes.bookingId || null;
      const customerId = notes.customerId || null;
      const baseAmount = notes.baseAmount ? Number(notes.baseAmount) : 0;
      const pointsUsed = notes.pointsUsed ? Number(notes.pointsUsed) : 0;

      console.log("Extracted data:", {
        ownerId,
        bookingId,
        customerId,
        baseAmount,
        pointsUsed,
      });

      if (ownerId && baseAmount > 0) {
        await processBookingPayout({
          ownerId,
          paymentId: paymentEntity.id,
          bookingId,
          customerId,
          baseAmount,
          pointsUsed,
        });
      } else {
        console.warn(
          "Skipping payout processing: missing ownerId or 0 baseAmount"
        );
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

  const settledAmount = roundTwo(numericAmount);

  try {
    const walletRef = db.collection("wallets").doc(ownerId);
    let remainingBalance = 0;

    await db.runTransaction(async (transaction) => {
      const walletDoc = await transaction.get(walletRef);
      const currentBalance = walletDoc.exists
        ? Number(walletDoc.data().balance || 0)
        : 0;
      const currentTotalSettled = Number(walletDoc.data()?.totalSettled || 0);

      if (settledAmount > roundTwo(currentBalance)) {
        throw new Error(
          `Settlement amount (${settledAmount}) exceeds wallet balance (${roundTwo(currentBalance)}).`
        );
      }

      remainingBalance = roundTwo(currentBalance - settledAmount);
      const nextTotalSettled = roundTwo(currentTotalSettled + settledAmount);

      transaction.set(
        walletRef,
        {
          uid: ownerId,
          balance: remainingBalance,
          totalSettled: nextTotalSettled,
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
// ५. बुकिंग रद्द झाल्यावर किंवा गरजेनुसार Razorpay रिफंड करणे
app.post("/api/refund", async (req, res) => {
  try {
    if (!razorpay) {
      return res.status(500).json({
        success: false,
        error: "Razorpay client is not initialized. Check RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.",
      });
    }

    const { paymentId, amount, reason, bookingId, ownerId, customerId } = req.body;

    if (!paymentId || typeof paymentId !== "string" || !paymentId.trim()) {
      return res.status(400).json({
        success: false,
        error: "Valid paymentId is required.",
      });
    }

    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({
        success: false,
        error: "Valid refund amount greater than 0 is required.",
      });
    }

    const cleanPaymentId = paymentId.trim();
    const refundAmount = roundTwo(numericAmount);
    const amountInPaise = Math.round(refundAmount * 100);

    // १. Razorpay वर रिफंड कॉल करणे
    const refund = await razorpay.payments.refund(cleanPaymentId, {
      amount: amountInPaise,
      speed: "normal",
      notes: {
        reason: reason || "पार्किंग कॅन्सलेशन",
        bookingId: bookingId || "",
        ownerId: ownerId || "",
        customerId: customerId || "",
      },
    });

    // २. Firestore मध्ये रिफंड व्यवहाराची नोंद करणे
    const refundDocRef = await db.collection("refunds").add({
      refundId: refund.id,
      paymentId: cleanPaymentId,
      bookingId: bookingId || null,
      ownerId: ownerId || null,
      customerId: customerId || null,
      amount: refundAmount,
      amountInPaise,
      status: refund.status || "processed",
      reason: reason || "पार्किंग कॅन्सलेशन",
      createdAt: FieldValue.serverTimestamp(),
    });

    // ३. बुकिंग डॉक्युमेंट अपडेट करणे (bookingId दिला असल्यास)
    if (bookingId) {
      await db
        .collection("bookings")
        .doc(String(bookingId))
        .set(
          {
            status: "refunded",
            refundId: refund.id,
            refundAmount,
            refundedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
    }

    // ४. लँड ओनरच्या वॉलेटमधून रक्कम वजा करायची असल्यास (ownerId आणि wallet_fallback मध्ये रक्कम जमा झाली असल्यास)
    if (ownerId) {
      const walletRef = db.collection("wallets").doc(String(ownerId));
      await db.runTransaction(async (transaction) => {
        const walletDoc = await transaction.get(walletRef);
        if (walletDoc.exists) {
          const data = walletDoc.data();
          const currentBalance = Number(data.balance || 0);
          const nextBalance = roundTwo(Math.max(0, currentBalance - refundAmount));
          transaction.set(
            walletRef,
            {
              balance: nextBalance,
              lastRefundId: refund.id,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }
      });
    }

    return res.status(200).json({
      success: true,
      message: "रिफंड यशस्वी झाला",
      refundRecordId: refundDocRef.id,
      refund,
    });
  } catch (error) {
    console.error("Refund Error:", error);
    return res.status(500).json({
      success: false,
      message: "रिफंड प्रक्रियेत त्रुटी आली",
      error: error?.error?.description || error.message,
    });
  }
});
app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log("Firebase Admin SDK initialized successfully!");
});
