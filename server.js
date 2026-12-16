const express = require("express");
const crypto = require("crypto");
const Razorpay = require("razorpay");
const fs = require("fs");

const { initializeApp, cert, getApps } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const {
  getFirestore,
  FieldValue,
} = require("firebase-admin/firestore");

const app = express();
const PORT = process.env.PORT || 3000;

// FIREBASE
const serviceAccountPath = fs.existsSync(
  "/etc/secrets/serviceAccountKey.json"
)
  ? "/etc/secrets/serviceAccountKey.json"
  : "./serviceAccountKey.json";

if (getApps().length === 0) {
  initializeApp({
    credential: cert(require(serviceAccountPath)),
  });
}

const db = getFirestore();
const auth = getAuth();

// RAZORPAY
const KEY_ID = process.env.RAZORPAY_KEY_ID;
const KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;
const WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET;

if (!KEY_ID || !KEY_SECRET) {
  console.error("Razorpay keys missing in Render environment.");
}

const razorpay = new Razorpay({
  key_id: KEY_ID,
  key_secret: KEY_SECRET,
});

// MIDDLEWARE
app.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  })
);

// AUTHENTICATION
async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || "";

    if (!header.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Login required",
      });
    }

    const token = header.substring(7);
    req.user = await auth.verifyIdToken(token);
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: "Invalid login token",
    });
  }
}

// AMOUNT CALCULATION (ALL AMOUNTS IN PAISE)
function calculateBreakdown(basePaise, availablePoints, requestedPoints) {
  const platformFee = Math.round(basePaise * 0.02);
  const gatewayFee = Math.round(basePaise * 0.0236);

  // Points: 100 points = ₹1 = 100 paise
  const maximumPoints = basePaise + platformFee;
  const requested = Math.max(0, Math.floor(Number(requestedPoints) || 0));
  const usablePoints = Math.min(
    requested,
    Math.max(0, Math.floor(Number(availablePoints) || 0)),
    Math.floor(maximumPoints / 100) * 100
  );

  const pointsDiscount = Math.floor(usablePoints / 100) * 100;

  const totalBeforePoints = basePaise + platformFee + gatewayFee;
  const totalAfterPoints = Math.max(0, totalBeforePoints - pointsDiscount);

  return {
    basePaise,
    platformFee,
    gatewayFee,
    pointsUsed: usablePoints,
    pointsDiscount,
    totalPaise: totalAfterPoints,
  };
}

// GET SERVER STATUS
app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Park मित्रा server is running!",
  });
});

// REGISTER LANDOWNER BANK & UPI DETAILS
app.post("/api/register-landowner-bank", authenticate, async (req, res) => {
  try {
    const uid = req.user.uid;
    const {
      accountNumber,
      confirmAccountNumber,
      ifscCode,
      panNumber,
      upiId,
      accountHolderName,
    } = req.body;

    const accNo = String(accountNumber || "").trim();
    const confirmAccNo = String(confirmAccountNumber || accNo).trim();
    const ifsc = String(ifscCode || "").trim().toUpperCase();
    const pan = String(panNumber || "").trim().toUpperCase();
    const upi = String(upiId || "").trim();

    if (!accNo || !ifsc) {
      return res.status(400).json({
        success: false,
        message: "Account number and IFSC code are required",
      });
    }

    if (confirmAccountNumber !== undefined && accNo !== confirmAccNo) {
      return res.status(400).json({
        success: false,
        message: "Account number and confirm account number do not match",
      });
    }

    await db
      .collection("users")
      .doc(uid)
      .set(
        {
          bankDetails: {
            accountHolderName: String(accountHolderName || "").trim(),
            accountNumber: accNo,
            ifscCode: ifsc,
            panNumber: pan,
            upiId: upi,
            updatedAt: FieldValue.serverTimestamp(),
          },
          upiId: upi,
        },
        { merge: true }
      );

    await db
      .collection("wallets")
      .doc(uid)
      .set(
        {
          ownerId: uid,
          upiId: upi,
          bankAccountLast4: accNo.slice(-4),
          ifscCode: ifsc,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

    return res.json({
      success: true,
      message: "Bank & payout details saved successfully",
    });
  } catch (error) {
    console.error("Register landowner bank error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to save bank details",
    });
  }
});

// CREATE RAZORPAY ORDER
app.post("/api/create-order", authenticate, async (req, res) => {
  try {
    const uid = req.user.uid;

    const {
      locationId,
      slotId,
      vehicleNumber,
      duration,
      baseAmount,
      pointsRequested = 0,
      isExit = false,
    } = req.body;

    const numericBase = Number(baseAmount);

    if (
      !locationId ||
      !slotId ||
      !vehicleNumber ||
      !duration ||
      !Number.isFinite(numericBase) ||
      numericBase <= 0
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid booking details",
      });
    }

    const locationRef = db.collection("parking_locations").doc(locationId);
    const slotRef = locationRef.collection("slots").doc(slotId);

    const [locationSnap, slotSnap, userSnap] = await Promise.all([
      locationRef.get(),
      slotRef.get(),
      db.collection("users").doc(uid).get(),
    ]);

    if (!locationSnap.exists || !slotSnap.exists) {
      return res.status(404).json({
        success: false,
        message: "Parking location or slot not found",
      });
    }

    const slot = slotSnap.data() || {};
    const location = locationSnap.data() || {};

    const ownerId =
      slot.ownerId ||
      location.ownerId ||
      location.userId ||
      location.createdBy;

    if (!ownerId) {
      return res.status(400).json({
        success: false,
        message: "Parking owner not found",
      });
    }

    if (isExit && ownerId !== uid) {
      return res.status(403).json({
        success: false,
        message: "Only the parking owner can complete exit payment",
      });
    }

    if (!isExit && slot.isBooked === true) {
      return res.status(409).json({
        success: false,
        message: "This parking slot is already booked",
      });
    }

    const pointsBalance = Number(userSnap.data()?.points || 0);
    const basePaise = Math.round(numericBase * 100);

    const breakdown = calculateBreakdown(
      basePaise,
      pointsBalance,
      pointsRequested
    );

    if (breakdown.totalPaise <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment amount",
      });
    }

    const order = await razorpay.orders.create({
      amount: breakdown.totalPaise,
      currency: "INR",
      receipt: `park_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`,
      notes: {
        customerId: uid,
        ownerId,
        locationId,
        slotId,
        isExit: String(Boolean(isExit)),
      },
    });

    await db.collection("payment_orders").doc(order.id).set({
      orderId: order.id,
      customerId: uid,
      ownerId,
      locationId,
      slotId,
      vehicleNumber: String(vehicleNumber).trim(),
      duration,
      isExit: Boolean(isExit),
      basePaise: breakdown.basePaise,
      platformFeePaise: breakdown.platformFee,
      gatewayFeePaise: breakdown.gatewayFee,
      pointsUsed: breakdown.pointsUsed,
      pointsDiscountPaise: breakdown.pointsDiscount,
      totalPaise: breakdown.totalPaise,
      status: "created",
      createdAt: FieldValue.serverTimestamp(),
    });

    return res.json({
      success: true,
      keyId: KEY_ID,
      orderId: order.id,
      amount: breakdown.totalPaise,
      currency: "INR",
      baseAmount: breakdown.basePaise,
      platformFee: breakdown.platformFee,
      gatewayFee: breakdown.gatewayFee,
      pointsUsed: breakdown.pointsUsed,
      pointsDiscount: breakdown.pointsDiscount,
    });
  } catch (error) {
    console.error("Create order error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to create payment order",
    });
  }
});

// VERIFY RAZORPAY PAYMENT SIGNATURE
function verifySignature(orderId, paymentId, signature) {
  if (!KEY_SECRET) return false;

  const expected = crypto
    .createHmac("sha256", KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");

  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature || ""));

  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// COMPLETE PAYMENT AND UPDATE FIREBASE
async function completePayment(orderId, paymentId, uid) {
  const orderRef = db.collection("payment_orders").doc(orderId);
  const payment = await razorpay.payments.fetch(paymentId);

  if (
    payment.order_id !== orderId ||
    payment.currency !== "INR" ||
    payment.amount === undefined ||
    payment.status !== "captured"
  ) {
    throw new Error("Payment is not captured or does not match order");
  }

  const result = await db.runTransaction(async (tx) => {
    const orderSnap = await tx.get(orderRef);

    if (!orderSnap.exists) {
      throw new Error("Payment order not found");
    }

    const order = orderSnap.data();

    if (order.customerId !== uid) {
      throw new Error("Payment user mismatch");
    }

    if (order.status === "completed") {
      return { alreadyCompleted: true, order };
    }

    if (order.status !== "created") {
      throw new Error("Order is not payable");
    }

    if (Number(payment.amount) !== Number(order.totalPaise)) {
      throw new Error("Payment amount mismatch");
    }

    const locationRef = db.collection("parking_locations").doc(order.locationId);
    const slotRef = locationRef.collection("slots").doc(order.slotId);
    const userRef = db.collection("users").doc(uid);
    const ownerRef = db.collection("wallets").doc(order.ownerId);
    const transactionRef = db.collection("transactions").doc(paymentId);
    const payoutRef = db.collection("payouts").doc(paymentId);
    const feeRef = db.collection("platform_fees").doc(paymentId);

    const [
      locationSnap,
      slotSnap,
      userSnap,
      ownerSnap,
      transactionSnap,
    ] = await Promise.all([
      tx.get(locationRef),
      tx.get(slotRef),
      tx.get(userRef),
      tx.get(ownerRef),
      tx.get(transactionRef),
    ]);

    if (transactionSnap.exists) {
      throw new Error("Payment already processed");
    }

    if (!locationSnap.exists || !slotSnap.exists || !userSnap.exists) {
      throw new Error("Location, slot, or customer account not found");
    }

    const slot = slotSnap.data() || {};
    const location = locationSnap.data() || {};
    const user = userSnap.data() || {};
    const currentPoints = Number(user.points || 0);

    if (currentPoints < Number(order.pointsUsed || 0)) {
      throw new Error("Insufficient referral points");
    }

    if (order.isExit) {
      if (order.ownerId !== uid) {
        throw new Error("Invalid exit payment owner");
      }

      if (slot.ownerId && slot.ownerId !== uid) {
        throw new Error("Exit slot owner mismatch");
      }
    } else if (slot.isBooked === true) {
      throw new Error("Slot has already been booked");
    }

    // Deduct referral points only after verified payment.
    if (Number(order.pointsUsed || 0) > 0) {
      tx.update(userRef, {
        points: FieldValue.increment(-Number(order.pointsUsed)),
      });

      tx.set(
        userRef.collection("points_redemptions").doc(paymentId),
        {
          pointsUsed: Number(order.pointsUsed),
          discountPaise: Number(order.pointsDiscountPaise || 0),
          paymentId,
          createdAt: FieldValue.serverTimestamp(),
        }
      );
    }

    // Owner receives full base amount in wallet.
    const ownerBalance = Number(ownerSnap.data()?.balance || 0);
    const currentAvailableSlots = Number(location.availableSlots || 0);

    if (!order.isExit) {
      tx.set(
        ownerRef,
        {
          balance: ownerBalance + Number(order.basePaise) / 100,
          ownerId: order.ownerId,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      tx.set(payoutRef, {
        ownerId: order.ownerId,
        customerId: uid,
        paymentId,
        baseAmount: Number(order.basePaise) / 100,
        status: "wallet_credited",
        createdAt: FieldValue.serverTimestamp(),
      });

      tx.update(slotRef, {
        isBooked: true,
        isPaymentPending: false,
        vehicle: order.vehicleNumber,
        bookedAt: FieldValue.serverTimestamp(),
        bookedHours: order.duration,
        bookedBy: uid,
        razorpayPaymentId: paymentId,
        paidAmount: Number(order.totalPaise) / 100,
        lastBaseAmount: Number(order.basePaise) / 100,
        lastPlatformFee: Number(order.platformFeePaise) / 100,
        lastRazorpayFee: Number(order.gatewayFeePaise) / 100,
        lastPointsUsed: Number(order.pointsUsed || 0),
        lastPointsDiscount: Number(order.pointsDiscountPaise || 0) / 100,
        lastTotalPaid: Number(order.totalPaise) / 100,
        ownerId: order.ownerId,
      });

      tx.update(locationRef, {
        availableSlots: Math.max(0, currentAvailableSlots - 1),
      });
    } else {
      tx.update(slotRef, {
        isBooked: false,
        isPaymentPending: false,
        vehicle: "",
        bookedAt: null,
        bookedHours: 0,
        bookedBy: null,
        razorpayPaymentId: null,
        paidAmount: 0,
        updatedAt: FieldValue.serverTimestamp(),
      });

      tx.update(locationRef, {
        availableSlots: currentAvailableSlots + 1,
      });
    }

    tx.set(transactionRef, {
      paymentId,
      orderId,
      customerId: uid,
      ownerId: order.ownerId,
      locationId: order.locationId,
      slotId: order.slotId,
      baseAmount: Number(order.basePaise) / 100,
      platformFee: Number(order.platformFeePaise) / 100,
      gatewayFee: Number(order.gatewayFeePaise) / 100,
      pointsUsed: Number(order.pointsUsed || 0),
      pointsDiscount: Number(order.pointsDiscountPaise || 0) / 100,
      totalPaid: Number(order.totalPaise) / 100,
      status: "completed",
      createdAt: FieldValue.serverTimestamp(),
    });

    tx.set(feeRef, {
      paymentId,
      platformFee: Number(order.platformFeePaise) / 100,
      gatewayFee: Number(order.gatewayFeePaise) / 100,
      createdAt: FieldValue.serverTimestamp(),
    });

    tx.update(orderRef, {
      status: "completed",
      paymentId,
      completedAt: FieldValue.serverTimestamp(),
    });

    return { alreadyCompleted: false, order };
  });

  return result;
}

// VERIFY PAYMENT API
app.post("/api/verify-payment", authenticate, async (req, res) => {
  try {
    const { orderId, paymentId, signature } = req.body;

    if (!orderId || !paymentId || !signature) {
      return res.status(400).json({
        success: false,
        message: "Payment verification details missing",
      });
    }

    if (!verifySignature(orderId, paymentId, signature)) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment signature",
      });
    }

    const result = await completePayment(orderId, paymentId, req.user.uid);

    return res.json({
      success: true,
      message: result.alreadyCompleted
        ? "Payment already completed"
        : "Payment verified successfully",
      order: result.order,
    });
  } catch (error) {
    console.error("Payment verification error:", error);

    return res.status(400).json({
      success: false,
      message: error.message,
    });
  }
});

// RAZORPAY WEBHOOK
app.post("/api/razorpay-webhook", async (req, res) => {
  try {
    if (!WEBHOOK_SECRET) {
      return res.status(503).send("Webhook secret not configured");
    }

    const signature = req.headers["x-razorpay-signature"];

    const expected = crypto
      .createHmac("sha256", WEBHOOK_SECRET)
      .update(req.rawBody)
      .digest("hex");

    const a = Buffer.from(expected);
    const b = Buffer.from(String(signature || ""));

    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(400).send("Invalid webhook signature");
    }

    const event = req.body.event;

    if (event === "payment.captured") {
      const payment = req.body.payload?.payment?.entity;

      if (payment?.order_id && payment?.id) {
        const orderSnap = await db
          .collection("payment_orders")
          .doc(payment.order_id)
          .get();

        if (orderSnap.exists) {
          const order = orderSnap.data();

          await completePayment(
            payment.order_id,
            payment.id,
            order.customerId
          );
        }
      }
    }

    return res.status(200).json({ received: true });
  } catch (error) {
    console.error("Webhook error:", error);
    return res.status(500).send("Webhook processing failed");
  }
});

// START SERVER
app.listen(PORT, () => {
  console.log(`Park Mitra server running on port ${PORT}`);
});