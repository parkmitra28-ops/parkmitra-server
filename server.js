const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const Razorpay = require("razorpay");
const {
  getFirestore,
  FieldValue,
  FieldPath,
} = require("firebase-admin/firestore");
const {
  initializeApp,
  cert,
  getApps,
} = require("firebase-admin/app");

const { getAuth } = require("firebase-admin/auth");

const app = express();
const PORT = process.env.PORT || 3000;

// =====================================================
// FIREBASE CONFIGURATION
// =====================================================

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

// =====================================================
// RAZORPAY CONFIGURATION
// =====================================================

const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID;
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;
const RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET;

if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
  console.error("Razorpay keys missing in Render environment.");
}

const razorpay = new Razorpay({
  key_id: RAZORPAY_KEY_ID || "",
  key_secret: RAZORPAY_KEY_SECRET || "",
});

// =====================================================
// EXPRESS JSON AND RAW PARSER
// =====================================================

app.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = Buffer.from(buf);
    },
  })
);

// =====================================================
// AUTHENTICATION
// =====================================================

async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || "";

    if (!header.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Login required",
      });
    }

    const token = header.substring(7).trim();
    req.user = await auth.verifyIdToken(token);
    next();
  } catch (error) {
    console.error("verifyIdToken failed:", error.code || error.message);
    return res.status(401).json({
      success: false,
      message: "Invalid login token",
      code: error.code || "auth/invalid-token",
    });
  }
}

// =====================================================
// HELPER: SAFE SIGNATURE COMPARISON
// =====================================================

function safeCompareSignature(expected, received) {
  if (!expected || !received) {
    return false;
  }

  const expectedBuffer = Buffer.from(String(expected), "hex");
  const receivedBuffer = Buffer.from(String(received), "hex");

  if (
    expectedBuffer.length === 0 ||
    expectedBuffer.length !== receivedBuffer.length
  ) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuffer, receivedBuffer);
}

// =====================================================
// EXIT OVERSTAY CHECK
// =====================================================

function evaluateExitWindow(slotData, graceMinutes = 0) {
  const bookedAtTs = slotData?.bookedAt;
  const bookedHours = Number(slotData?.bookedHours || 0);

  if (!bookedAtTs || bookedHours <= 0) {
    return { isOverstay: false, allowedNormalExit: true };
  }

  const bookedAtDate =
    typeof bookedAtTs.toDate === "function"
      ? bookedAtTs.toDate()
      : new Date(bookedAtTs);

  if (Number.isNaN(bookedAtDate.getTime())) {
    return { isOverstay: false, allowedNormalExit: true };
  }

  const allowedUntilMs =
    bookedAtDate.getTime() +
    bookedHours * 60 * 60 * 1000 +
    graceMinutes * 60 * 1000;

  const nowMs = Date.now();
  const isOverstay = nowMs > allowedUntilMs;

  return {
    isOverstay,
    allowedNormalExit: !isOverstay,
    overdueMinutes: isOverstay
      ? Math.ceil((nowMs - allowedUntilMs) / 60000)
      : 0,
  };
}

// =====================================================
// AMOUNT CALCULATION
// =====================================================

function calculateBreakdown(basePaise, availablePoints, requestedPoints) {
  const platformFee = Math.round(basePaise * 0.02);
  const gatewayFee = Math.round(basePaise * 0.0236);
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

// =====================================================
// OWNER WALLET CREDIT HELPER
// =====================================================

function creditOwnerWallet(tx, ownerRef, ownerSnap, ownerId, basePaise) {
  const walletData = ownerSnap.exists ? ownerSnap.data() || {} : {};
  const baseAmountPaise = Math.round(Number(basePaise));

  const existingPendingPaise = Math.round(
    Number(
      walletData.pendingAmount !== undefined
        ? walletData.pendingAmount
        : walletData.balance || 0
    ) * 100
  );

  const existingEarnedPaise = Math.round(
    Number(walletData.totalEarned || 0) * 100
  );

  const newPendingPaise = existingPendingPaise + baseAmountPaise;
  const newEarnedPaise = existingEarnedPaise + baseAmountPaise;

  tx.set(
    ownerRef,
    {
      ownerId,
      balance: newPendingPaise / 100,
      pendingAmount: newPendingPaise / 100,
      totalEarned: newEarnedPaise / 100,
      paidAmount: Number(walletData.paidAmount || 0),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
}

// =====================================================
// PROCESS COMPLETED PAYMENT
// =====================================================

async function processCompletedOrder(orderId, paymentIdOverride) {
  if (!orderId) {
    throw new Error("Order ID missing");
  }

  const orderRef = db.collection("payment_orders").doc(orderId);

  return await db.runTransaction(async (tx) => {
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) {
      throw new Error("Payment order not found");
    }

    const order = orderSnap.data();
    if (order.status === "completed") {
      return order.paymentId || paymentIdOverride;
    }

    const paymentId = paymentIdOverride || order.paymentId || orderId;
    const locationRef = db.collection("parking_locations").doc(order.locationId);
    const slotRef = locationRef.collection("slots").doc(order.slotId);
    const userRef = db.collection("users").doc(order.customerId);
    const ownerRef = db.collection("wallets").doc(order.ownerId);
    const transactionRef = db.collection("transactions").doc(paymentId);
    const payoutRef = db.collection("payouts").doc(paymentId);
    const feeRef = db.collection("platform_fees").doc(paymentId);

    const [locationSnap, slotSnap, userSnap, ownerSnap] = await Promise.all([
      tx.get(locationRef),
      tx.get(slotRef),
      tx.get(userRef),
      tx.get(ownerRef),
    ]);

    if (!locationSnap.exists || !slotSnap.exists || !userSnap.exists) {
      throw new Error("Parking location, slot or customer not found");
    }

    const location = locationSnap.data() || {};
    const currentAvailableSlots = Number(location.availableSlots || 0);
    const pointsUsed = Number(order.pointsUsed || 0);

    if (pointsUsed > 0) {
      const currentPoints = Number(userSnap.data()?.points || 0);
      if (currentPoints < pointsUsed) {
        throw new Error("Insufficient referral points");
      }
      tx.update(userRef, {
        points: FieldValue.increment(-pointsUsed),
      });
    }

    creditOwnerWallet(tx, ownerRef, ownerSnap, order.ownerId, order.basePaise);

    if (!order.isExit) {
      tx.update(slotRef, {
        isBooked: true,
        isPaymentPending: false,
        vehicle: order.vehicleNumber,
        bookedAt: FieldValue.serverTimestamp(),
        bookedHours: order.duration,
        bookedBy: order.customerId,
        paymentId,
        paidAmount: Number(order.totalPaise) / 100,
        lastBaseAmount: Number(order.basePaise) / 100,
        lastPlatformFee: Number(order.platformFeePaise) / 100,
        lastGatewayFee: Number(order.gatewayFeePaise) / 100,
        lastPointsUsed: pointsUsed,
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
        paymentId: null,
        paidAmount: 0,
        updatedAt: FieldValue.serverTimestamp(),
      });

      tx.update(locationRef, {
        availableSlots: currentAvailableSlots + 1,
      });
    }

    tx.set(payoutRef, {
      ownerId: order.ownerId,
      customerId: order.customerId,
      paymentId,
      orderId,
      locationId: order.locationId,
      slotId: order.slotId,
      baseAmount: Number(order.basePaise) / 100,
      type: order.isExit ? "exit" : "booking",
      status: "wallet_credited",
      createdAt: FieldValue.serverTimestamp(),
    });

    tx.set(transactionRef, {
      paymentId,
      orderId,
      customerId: order.customerId,
      ownerId: order.ownerId,
      locationId: order.locationId,
      slotId: order.slotId,
      baseAmount: Number(order.basePaise) / 100,
      platformFee: Number(order.platformFeePaise) / 100,
      gatewayFee: Number(order.gatewayFeePaise) / 100,
      pointsUsed,
      pointsDiscount: Number(order.pointsDiscountPaise || 0) / 100,
      totalPaid: Number(order.totalPaise) / 100,
      type: order.isExit ? "exit" : "booking",
      status: "completed",
      createdAt: FieldValue.serverTimestamp(),
    });

    tx.set(feeRef, {
      paymentId,
      orderId,
      ownerId: order.ownerId,
      platformFee: Number(order.platformFeePaise) / 100,
      gatewayFee: Number(order.gatewayFeePaise) / 100,
      createdAt: FieldValue.serverTimestamp(),
    });

    tx.update(orderRef, {
      status: "completed",
      paymentId,
      completedAt: FieldValue.serverTimestamp(),
    });

    return paymentId;
  });
}

// =====================================================
// SERVER HEALTH CHECK
// =====================================================

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Park मित्रा server is running!",
  });
});

// =====================================================
// 0. NORMAL EXIT
// =====================================================

app.post("/api/normal-exit", authenticate, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { locationId, slotId } = req.body;

    if (!locationId || !slotId) {
      return res.status(400).json({
        success: false,
        message: "locationId and slotId are required",
      });
    }

    const locationRef = db.collection("parking_locations").doc(locationId);
    const slotRef = locationRef.collection("slots").doc(slotId);

    const result = await db.runTransaction(async (tx) => {
      const [locationSnap, slotSnap] = await Promise.all([
        tx.get(locationRef),
        tx.get(slotRef),
      ]);

      if (!locationSnap.exists || !slotSnap.exists) {
        return { code: 404, body: { success: false, message: "Slot not found" } };
      }

      const slot = slotSnap.data() || {};
      if (slot.isBooked !== true) {
        return { code: 400, body: { success: false, message: "This slot is not booked" } };
      }

      if (slot.bookedBy && slot.bookedBy !== uid) {
        return { code: 403, body: { success: false, message: "Unauthorized exit" } };
      }

      const exitCheck = evaluateExitWindow(slot, 0);
      if (exitCheck.isOverstay) {
        tx.update(slotRef, { isPaymentPending: true });
        return {
          code: 409,
          body: {
            success: false,
            requirePayExit: true,
            overdueMinutes: exitCheck.overdueMinutes,
            message: "Booking time exceeded. Pay Exit is required.",
          },
        };
      }

      const currentAvailableSlots = Number(locationSnap.data()?.availableSlots || 0);

      tx.update(slotRef, {
        isBooked: false,
        isPaymentPending: false,
        vehicle: "",
        bookedAt: null,
        bookedHours: 0,
        bookedBy: null,
        paymentId: null,
        paidAmount: 0,
        updatedAt: FieldValue.serverTimestamp(),
      });

      tx.update(locationRef, {
        availableSlots: currentAvailableSlots + 1,
      });

      return { code: 200, body: { success: true, message: "Normal exit completed" } };
    });

    return res.status(result.code).json(result.body);
  } catch (error) {
    console.error("Normal exit error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to process normal exit",
    });
  }
});

// =====================================================
// 1. CREATE RAZORPAY ORDER
// =====================================================

app.post("/api/create-order", authenticate, async (req, res) => {
  try {
    if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
      return res.status(503).json({
        success: false,
        message: "Payment gateway is not configured",
      });
    }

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

    if (!locationSnap.exists || !slotSnap.exists || !userSnap.exists) {
      return res.status(404).json({
        success: false,
        message: "Parking location, slot or user not found",
      });
    }

    const slot = slotSnap.data() || {};
    const location = locationSnap.data() || {};
    const ownerId =
      slot.ownerId || location.ownerId || location.userId || location.createdBy;

    if (!ownerId) {
      return res.status(400).json({
        success: false,
        message: "Parking owner not found",
      });
    }

    if (!isExit && slot.isBooked === true) {
      return res.status(409).json({
        success: false,
        message: "This parking slot is already booked",
      });
    }

    if (isExit) {
      if (slot.isBooked !== true || slot.bookedBy !== uid) {
        return res.status(403).json({
          success: false,
          message: "No active booking found for this user",
        });
      }

      const exitCheck = evaluateExitWindow(slot, 0);
      if (!exitCheck.isOverstay) {
        return res.status(400).json({
          success: false,
          message: "Booking time has not expired yet. Use Normal Exit.",
        });
      }
    }

    const userData = userSnap.data() || {};
    const pointsBalance = Number(userData.points || 0);
    const basePaise = Math.round(numericBase * 100);
    const breakdown = calculateBreakdown(basePaise, pointsBalance, pointsRequested);

    if (breakdown.totalPaise <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment amount",
      });
    }

    const receiptId = `rcpt_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;

    const rzpOrder = await razorpay.orders.create({
      amount: breakdown.totalPaise,
      currency: "INR",
      receipt: receiptId,
      notes: {
        customerId: uid,
        ownerId,
        locationId,
        slotId,
        isExit: String(Boolean(isExit)),
      },
    });

    if (!rzpOrder || !rzpOrder.id) {
      throw new Error("Razorpay did not return order id");
    }

    await db.collection("payment_orders").doc(rzpOrder.id).set({
      orderId: rzpOrder.id,
      receiptId,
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
      orderId: rzpOrder.id,
      keyId: RAZORPAY_KEY_ID,
      amount: breakdown.totalPaise,
      currency: "INR",
      baseAmount: breakdown.basePaise,
      platformFee: breakdown.platformFee,
      gatewayFee: breakdown.gatewayFee,
      pointsUsed: breakdown.pointsUsed,
      pointsDiscount: breakdown.pointsDiscount,
    });
  } catch (error) {
    console.error("Create Razorpay order error:", error);
    return res.status(500).json({
      success: false,
      message: error.error?.description || "Unable to create payment order",
    });
  }
});

// =====================================================
// 2. VERIFY RAZORPAY PAYMENT
// =====================================================

app.post("/api/verify-payment", authenticate, async (req, res) => {
  try {
    const {
      orderId,
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body;

    const effectiveOrderId = orderId || razorpay_order_id;

    if (
      !effectiveOrderId ||
      !razorpay_order_id ||
      !razorpay_payment_id ||
      !razorpay_signature
    ) {
      return res.status(400).json({
        success: false,
        message: "Missing payment verification details",
      });
    }

    if (effectiveOrderId !== razorpay_order_id) {
      return res.status(400).json({
        success: false,
        message: "Order ID mismatch",
      });
    }

    const expectedSignature = crypto
      .createHmac("sha256", RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    if (!safeCompareSignature(expectedSignature, razorpay_signature)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Razorpay signature",
      });
    }

    const orderRef = db.collection("payment_orders").doc(effectiveOrderId);
    const orderSnap = await orderRef.get();

    if (!orderSnap.exists) {
      return res.status(404).json({
        success: false,
        message: "Payment order not found",
      });
    }

    const order = orderSnap.data() || {};
    if (order.customerId !== req.user.uid) {
      return res.status(403).json({
        success: false,
        message: "This payment order does not belong to you",
      });
    }

    const payment = await razorpay.payments.fetch(razorpay_payment_id);

    if (
      payment.order_id !== effectiveOrderId ||
      payment.status !== "captured" ||
      Number(payment.amount) !== Number(order.totalPaise) ||
      payment.currency !== "INR"
    ) {
      return res.status(400).json({
        success: false,
        message: "Payment details do not match",
      });
    }

    const transactionId = await processCompletedOrder(
      effectiveOrderId,
      razorpay_payment_id
    );

    return res.status(200).json({
      success: true,
      message: "पैसे यशस्वीरित्या व्हेरिफाय झाले आहेत.",
      transactionId: transactionId || razorpay_payment_id,
    });
  } catch (error) {
    console.error("Verify payment error:", error);
    return res.status(500).json({
      success: false,
      message: "Payment verification failed",
    });
  }
});

// =====================================================
// 3. RAZORPAY WEBHOOK
// =====================================================

app.post("/webhook", async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];

    if (!RAZORPAY_WEBHOOK_SECRET) {
      console.error("Razorpay webhook secret missing");
      return res.status(503).send("Webhook secret is not configured");
    }

    const expected = crypto
      .createHmac("sha256", RAZORPAY_WEBHOOK_SECRET)
      .update(req.rawBody || Buffer.from(""))
      .digest("hex");

    if (!safeCompareSignature(expected, signature)) {
      return res.status(400).send("Invalid webhook signature");
    }

    const eventType = req.body?.event;
    const paymentEntity = req.body?.payload?.payment?.entity;
    const orderEntity = req.body?.payload?.order?.entity;
    const orderId = paymentEntity?.order_id || orderEntity?.id;
    const paymentId = paymentEntity?.id;

    if (eventType === "payment.captured" || eventType === "order.paid") {
      if (!orderId) {
        return res.status(400).send("Order ID missing in webhook");
      }
      if (paymentEntity && paymentEntity.status !== "captured") {
        return res.status(400).send("Payment is not captured");
      }
      await processCompletedOrder(orderId, paymentId);
    } else if (eventType === "payment.failed" && orderId) {
      await db
        .collection("payment_orders")
        .doc(orderId)
        .set(
          { status: "failed", updatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        );
    }

    return res.status(200).json({ received: true });
  } catch (error) {
    console.error("Razorpay webhook error:", error);
    return res.status(500).send("Webhook processing failed");
  }
});

// =====================================================
// 4. REGISTER LANDOWNER BANK DETAILS
// =====================================================

app.post("/api/register-landowner-bank", authenticate, async (req, res) => {
  try {
    const uid = req.user.uid;
    const {
      accountHolderName,
      accountNumber,
      confirmAccountNumber,
      ifscCode,
      panNumber,
    } = req.body;

    if (!accountHolderName || !accountNumber || !ifscCode || !panNumber) {
      return res.status(400).json({
        success: false,
        message: "All bank details are required",
      });
    }

    if (
      confirmAccountNumber &&
      String(accountNumber).trim() !== String(confirmAccountNumber).trim()
    ) {
      return res.status(400).json({
        success: false,
        message: "Account numbers do not match",
      });
    }

    await db
      .collection("landowner_bank_details")
      .doc(uid)
      .set(
        {
          ownerId: uid,
          accountHolderName: String(accountHolderName).trim(),
          accountNumber: String(accountNumber).trim(),
          ifscCode: String(ifscCode).trim().toUpperCase(),
          panNumber: String(panNumber).trim().toUpperCase(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

    return res.status(200).json({
      success: true,
      message: "Bank details saved successfully",
    });
  } catch (error) {
    console.error("Register landowner bank error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to save bank details",
    });
  }
});

// =====================================================
// 5. LANDOWNER: VIEW OWN WALLET
// =====================================================

app.get("/api/owner/wallet", authenticate, async (req, res) => {
  try {
    const ownerId = req.user.uid;
    const walletSnap = await db.collection("wallets").doc(ownerId).get();

    if (!walletSnap.exists) {
      return res.status(200).json({
        success: true,
        ownerId,
        balance: 0,
        pendingAmount: 0,
        totalEarned: 0,
        paidAmount: 0,
      });
    }

    const wallet = walletSnap.data() || {};
    const pendingAmount = Number(
      wallet.pendingAmount !== undefined
        ? wallet.pendingAmount
        : wallet.balance || 0
    );

    return res.status(200).json({
      success: true,
      ownerId,
      balance: pendingAmount,
      pendingAmount,
      totalEarned: Number(wallet.totalEarned || 0),
      paidAmount: Number(wallet.paidAmount || 0),
      lastPaidAt: wallet.lastPaidAt || null,
    });
  } catch (error) {
    console.error("Owner wallet error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to fetch wallet",
    });
  }
});

// =====================================================
// 6. LANDOWNER: VIEW PAYMENT HISTORY
// =====================================================

app.get("/api/owner/payment-history", authenticate, async (req, res) => {
  try {
    const ownerId = req.user.uid;
    const historySnap = await db
      .collection("owner_settlements")
      .where("ownerId", "==", ownerId)
      .orderBy("paidAt", "desc")
      .limit(100)
      .get();

    const history = historySnap.docs.map((doc) => {
      const data = doc.data();
      return {
        settlementId: data.settlementId,
        ownerId: data.ownerId,
        amount: Number(data.amount || 0),
        utrNumber: data.utrNumber || "",
        method: data.method || "",
        status: data.status || "",
        paidAt: data.paidAt || null,
        paidBy: data.paidBy || "",
      };
    });

    return res.status(200).json({
      success: true,
      count: history.length,
      history,
    });
  } catch (error) {
    console.error("Owner payment history error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to fetch payment history",
    });
  }
});

// =====================================================
// ADMIN AUTH (Render Env: ADMIN_UID & ADMIN_PIN)
// =====================================================

const ADMIN_UID = (process.env.ADMIN_UID || "").trim();
const ADMIN_PIN = (process.env.ADMIN_PIN || "").trim();

function safeEqualText(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

async function requireAdmin(req, res, next) {
  try {
    if (!ADMIN_UID || !ADMIN_PIN) {
      return res.status(503).json({
        success: false,
        message: "ADMIN_UID or ADMIN_PIN is not configured on server",
      });
    }

    const header = req.headers.authorization || "";
    if (!header.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Admin login token required",
      });
    }

    const token = header.substring(7).trim();
    const decoded = await auth.verifyIdToken(token);

    if (decoded.uid !== ADMIN_UID) {
      return res.status(403).json({
        success: false,
        message: "Access denied: not an admin account",
      });
    }

    const pin = String(req.headers["x-admin-pin"] || "").trim();
    if (!safeEqualText(pin, ADMIN_PIN)) {
      return res.status(401).json({
        success: false,
        message: "Invalid admin PIN",
      });
    }

    req.admin = decoded;
    next();
  } catch (error) {
    console.error("requireAdmin failed:", error.code || error.message);
    return res.status(401).json({
      success: false,
      message: "Admin authentication failed",
    });
  }
}

// =====================================================
// ADMIN ENDPOINTS
// =====================================================

app.post("/api/admin/verify", requireAdmin, (req, res) => {
  return res.status(200).json({
    success: true,
    message: "Admin verified",
    uid: req.admin.uid,
  });
});
// =====================================================
// ADMIN DASHBOARD STATS
// =====================================================

app.get("/api/admin/dashboard-stats", requireAdmin, async (req, res) => {
  try {
    const [
      usersSnap,
      parkingSnap,
      bookingsSnap,
      transactionsSnap,
      complaintsSnap,
      walletsSnap,
    ] = await Promise.all([
      db.collection("users").count().get(),
      db.collection("parking_locations").count().get(),
      db.collection("bookings").count().get(),
      db.collection("transactions").get(),
      db.collection("complaints").count().get(),
      db.collection("wallets").get(),
    ]);

    let paymentCollection = 0;
    let platformCommission = 0;
    let gatewayFees = 0;

    transactionsSnap.docs.forEach((doc) => {
      const data = doc.data() || {};

      if (data.status === "completed") {
        paymentCollection += Number(data.totalPaid || 0);
        platformCommission += Number(data.platformFee || 0);
        gatewayFees += Number(data.gatewayFee || 0);
      }
    });

    let ownerPending = 0;
    let ownerPaid = 0;

    walletsSnap.docs.forEach((doc) => {
      const data = doc.data() || {};

      ownerPending += Number(
        data.pendingAmount !== undefined
          ? data.pendingAmount
          : data.balance || 0
      );

      ownerPaid += Number(data.paidAmount || 0);
    });

    return res.status(200).json({
      success: true,
      stats: {
        totalUsers: usersSnap.data().count,
        totalParking: parkingSnap.data().count,
        totalBookings: bookingsSnap.data().count,
        totalTransactions: transactionsSnap.size,
        paymentCollection: Number(paymentCollection.toFixed(2)),
        platformCommission: Number(platformCommission.toFixed(2)),
        gatewayFees: Number(gatewayFees.toFixed(2)),
        ownerPending: Number(ownerPending.toFixed(2)),
        ownerPaid: Number(ownerPaid.toFixed(2)),
        totalComplaints: complaintsSnap.data().count,
      },
    });
  } catch (error) {
    console.error("Admin dashboard stats error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to load dashboard statistics",
    });
  }
});
// =====================================================
// ADMIN: LANDOWNER INFORMATION
// =====================================================

app.get("/api/admin/landowners", requireAdmin, async (req, res) => {
  try {
    const [landsSnap, parkingSnap] = await Promise.all([
      db.collection("lands").get(),
      db.collection("parking_locations").get(),
    ]);

    // Collect unique owner IDs from lands
    const ownersMap = {};

    landsSnap.docs.forEach((doc) => {
      const land = doc.data() || {};
      const ownerId = String(land.ownerId || "").trim();

      if (!ownerId) return;

      if (!ownersMap[ownerId]) {
        ownersMap[ownerId] = {
          ownerId,
          lands: [],
          parkingLocations: [],
          totalSlots: 0,
          occupiedSlots: 0,
          availableSlots: 0,
        };
      }

      ownersMap[ownerId].lands.push({
        landId: doc.id,
        name: land.name || "",
        address: land.address || "",
        capacity: Number(land.capacity || 0),
        isAvailable: land.isAvailable === true,
        ratePerHour: Number(land.ratePerHour || 0),
        photoUrl: land.photoUrl || "",
        createdAt: land.createdAt || null,
      });
    });

    // Match parking locations with landowners
    const parkingTasks = [];

    parkingSnap.docs.forEach((doc) => {
      const parking = doc.data() || {};
      const ownerId = String(
        parking.ownerId || parking.userId || parking.createdBy || ""
      ).trim();

      if (!ownerId || !ownersMap[ownerId]) return;

      parkingTasks.push(
        (async () => {
          const slotsSnap = await doc.ref.collection("slots").get();

          let occupied = 0;
          let available = 0;

          const slots = slotsSnap.docs.map((slotDoc) => {
            const slot = slotDoc.data() || {};
            const isBooked = slot.isBooked === true;

            if (isBooked) {
              occupied++;
            } else {
              available++;
            }

            return {
              slotId: slotDoc.id,
              slotName: slot.name || slot.slotName || slotDoc.id,
              isBooked,
              isPaymentPending: slot.isPaymentPending === true,
            };
          });

          ownersMap[ownerId].parkingLocations.push({
            locationId: doc.id,
            name: parking.name || "",
            address: parking.address || "",
            totalSlots: slots.length,
            occupiedSlots: occupied,
            availableSlots: available,
            slots,
          });

          ownersMap[ownerId].totalSlots += slots.length;
          ownersMap[ownerId].occupiedSlots += occupied;
          ownersMap[ownerId].availableSlots += available;
        })()
      );
    });

    await Promise.all(parkingTasks);

    // Fetch user profile and bank information
    const ownerTasks = Object.values(ownersMap).map(async (owner) => {
      const [userSnap, bankSnap] = await Promise.all([
        db.collection("users").doc(owner.ownerId).get(),
        db.collection("landowner_bank_details").doc(owner.ownerId).get(),
      ]);

      const user = userSnap.exists ? userSnap.data() || {} : {};
      const bank = bankSnap.exists ? bankSnap.data() || {} : {};

      let authUser = {};

      try {
        const record = await auth.getUser(owner.ownerId);
        authUser = {
          email: record.email || "",
          phoneNumber: record.phoneNumber || "",
          displayName: record.displayName || "",
        };
      } catch (error) {
        console.log("Auth user lookup skipped:", owner.ownerId);
      }

      const landCapacity = owner.lands.reduce(
        (sum, land) => sum + land.capacity,
        0
      );

      return {
        ownerId: owner.ownerId,
        name:
          user.name ||
          user.fullName ||
          user.displayName ||
          authUser.displayName ||
          "",
        email: user.email || authUser.email || "",
        phone:
          user.phone ||
          user.phoneNumber ||
          authUser.phoneNumber ||
          "",
        totalLands: owner.lands.length,
        totalCapacity: landCapacity,
        totalParkingLocations: owner.parkingLocations.length,
        totalSlots: owner.totalSlots,
        occupiedSlots: owner.occupiedSlots,
        availableSlots: owner.availableSlots,
        lands: owner.lands,
        parkingLocations: owner.parkingLocations,
        bank: {
          accountHolderName: bank.accountHolderName || "",
          accountNumber: bank.accountNumber
            ? "******" + String(bank.accountNumber).slice(-4)
            : "",
          ifscCode: bank.ifscCode || "",
          panNumber: bank.panNumber
            ? "******" + String(bank.panNumber).slice(-4)
            : "",
        },
      };
    });

    const landowners = await Promise.all(ownerTasks);

    return res.status(200).json({
      success: true,
      count: landowners.length,
      landowners,
    });
  } catch (error) {
    console.error("Admin landowners error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to load landowner information",
    });
  }
});
app.get("/api/admin/ledger", requireAdmin, async (req, res) => {
  try {
    const [walletsSnap, banksSnap] = await Promise.all([
      db.collection("wallets").get(),
      db.collection("landowner_bank_details").get(),
    ]);

    const banksByOwner = {};
    banksSnap.docs.forEach((doc) => {
      banksByOwner[doc.id] = doc.data() || {};
    });

    const rows = walletsSnap.docs.map((doc) => {
      const w = doc.data() || {};
      const ownerId = w.ownerId || doc.id;
      const bank = banksByOwner[ownerId] || {};
      const pendingAmount = Number(
        w.pendingAmount !== undefined ? w.pendingAmount : w.balance || 0
      );

      return {
        ownerId,
        balance: pendingAmount,
        pendingAmount,
        totalEarned: Number(w.totalEarned || 0),
        paidAmount: Number(w.paidAmount || 0),
        lastPaidAt: w.lastPaidAt || null,
        bank: {
          accountHolderName: bank.accountHolderName || "",
          accountNumber: bank.accountNumber || "",
          ifscCode: bank.ifscCode || "",
          panNumber: bank.panNumber || "",
        },
      };
    });

    return res.status(200).json({
      success: true,
      count: rows.length,
      ledger: rows,
    });
  } catch (error) {
    console.error("Admin ledger error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to load admin ledger",
    });
  }
});

app.post("/api/admin/settle", requireAdmin, async (req, res) => {
  try {
    const { ownerId, amount, utrNumber, method = "IMPS/NEFT" } = req.body;
    const settleAmount = Number(amount);

    if (!ownerId || !Number.isFinite(settleAmount) || settleAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Valid ownerId and amount are required",
      });
    }

    const walletRef = db.collection("wallets").doc(ownerId);
    const settlementRef = db.collection("owner_settlements").doc();

    await db.runTransaction(async (tx) => {
      const walletSnap = await tx.get(walletRef);
      const wallet = walletSnap.exists ? walletSnap.data() || {} : {};

      const currentPending = Number(
        wallet.pendingAmount !== undefined
          ? wallet.pendingAmount
          : wallet.balance || 0
      );

      if (settleAmount > currentPending) {
        throw new Error("Settlement amount exceeds pending balance");
      }

      const newPending = Number((currentPending - settleAmount).toFixed(2));
      const newPaid = Number((Number(wallet.paidAmount || 0) + settleAmount).toFixed(2));

      tx.set(
        walletRef,
        {
          ownerId,
          balance: newPending,
          pendingAmount: newPending,
          paidAmount: newPaid,
          lastPaidAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      tx.set(settlementRef, {
        settlementId: settlementRef.id,
        ownerId,
        amount: settleAmount,
        utrNumber: String(utrNumber || "").trim(),
        method: String(method).trim(),
        status: "paid",
        paidBy: req.admin.uid,
        paidAt: FieldValue.serverTimestamp(),
      });
    });

    return res.status(200).json({
      success: true,
      settlementId: settlementRef.id,
      message: "Settlement recorded successfully",
    });
  } catch (error) {
    console.error("Admin settle error:", error);
    return res.status(400).json({
      success: false,
      message: error.message || "Unable to record settlement",
    });
  }
});
// =====================================================
// LANDOWNER INDEX SYNC
// =====================================================

app.post("/api/landowner/sync-index", authenticate, async (req, res) => {
  try {
    const uid = req.user.uid;

    const [landsSnap, userSnap] = await Promise.all([
      db.collection("lands").where("ownerId", "==", uid).get(),
      db.collection("users").doc(uid).get(),
    ]);

    const user = userSnap.exists ? userSnap.data() || {} : {};

    let totalCapacity = 0;

    landsSnap.docs.forEach((doc) => {
      totalCapacity += Number(doc.data().capacity || 0);
    });

    let authUser = {};
    try {
      const record = await auth.getUser(uid);
      authUser = {
        displayName: record.displayName || "",
        email: record.email || "",
      };
    } catch (_) {}

    const name = String(
      user.name ||
      user.fullName ||
      user.displayName ||
      authUser.displayName ||
      ""
    ).trim();

    const normalizedName = name.toLowerCase();

    await db.collection("landowner_index").doc(uid).set({
      ownerId: uid,
      name,
      normalizedName,
      email: user.email || authUser.email || "",
      totalLands: landsSnap.size,
      totalCapacity,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    return res.status(200).json({
      success: true,
      message: "Landowner index updated",
    });
  } catch (error) {
    console.error("Landowner index sync error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to update landowner index",
    });
  }
});

// =====================================================
// ADMIN: LANDOWNER SEARCH WITH PAGINATION
// =====================================================

app.get("/api/admin/landowners/search", requireAdmin, async (req, res) => {
  try {
    const search = String(req.query.q || "").trim();
    const type = String(req.query.type || "name").trim();
    const cursorValue = String(req.query.cursorValue || "");
    const cursorId = String(req.query.cursorId || "");

    if (!search) {
      return res.status(200).json({
        success: true,
        landowners: [],
        hasMore: false,
      });
    }

    if (type !== "name" && type !== "uid") {
      return res.status(400).json({
        success: false,
        message: "Invalid search type",
      });
    }

    const field = type === "uid" ? "ownerId" : "normalizedName";
    const searchValue = type === "uid"
      ? search
      : search.toLowerCase();

    let query = db.collection("landowner_index")
      .orderBy(field)
      .orderBy(FieldPath.documentId())
      .startAt(searchValue)
      .endAt(searchValue + "\uf8ff");

    if (cursorValue && cursorId) {
      query = query.startAfter(cursorValue, cursorId);
    }

    const snap = await query.limit(21).get();
    const hasMore = snap.docs.length > 20;
    const docs = snap.docs.slice(0, 20);

    const landowners = docs.map((doc) => {
      const data = doc.data() || {};
      return {
        ownerId: data.ownerId || doc.id,
        name: data.name || "",
        email: data.email || "",
        totalLands: Number(data.totalLands || 0),
        totalCapacity: Number(data.totalCapacity || 0),
      };
    });

    const lastDoc = docs.length ? docs[docs.length - 1] : null;
    const lastData = lastDoc ? lastDoc.data() : {};

    return res.status(200).json({
      success: true,
      landowners,
      hasMore,
      nextCursor: lastDoc ? {
        cursorValue: lastData[field] || "",
        cursorId: lastDoc.id,
      } : null,
    });
  } catch (error) {
    console.error("Landowner search error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to search landowners",
    });
  }
});
// =====================================================
// ADMIN: LANDOWNER DETAILS (ONE OWNER ONLY)
// =====================================================

app.get("/api/admin/landowners/:ownerId", requireAdmin, async (req, res) => {
  try {
    const ownerId = String(req.params.ownerId || "").trim();

    if (!ownerId) {
      return res.status(400).json({
        success: false,
        message: "Owner ID is required",
      });
    }

    const [landsSnap, parkingOwnerSnap, parkingUserSnap, parkingCreatedSnap,
      userSnap, bankSnap] = await Promise.all([
      db.collection("lands").where("ownerId", "==", ownerId).get(),
      db.collection("parking_locations").where("ownerId", "==", ownerId).get(),
      db.collection("parking_locations").where("userId", "==", ownerId).get(),
      db.collection("parking_locations").where("createdBy", "==", ownerId).get(),
      db.collection("users").doc(ownerId).get(),
      db.collection("landowner_bank_details").doc(ownerId).get(),
    ]);

    const parkingMap = new Map();

    [
      ...parkingOwnerSnap.docs,
      ...parkingUserSnap.docs,
      ...parkingCreatedSnap.docs,
    ].forEach((doc) => parkingMap.set(doc.id, doc));

    const parkingLocations = [];
    let totalSlots = 0;
    let occupiedSlots = 0;
    let availableSlots = 0;

    for (const doc of parkingMap.values()) {
      const parking = doc.data() || {};
      const slotsSnap = await doc.ref.collection("slots").get();

      let occupied = 0;
      let available = 0;

      const slots = slotsSnap.docs.map((slotDoc) => {
        const slot = slotDoc.data() || {};
        const isBooked = slot.isBooked === true;

        if (isBooked) occupied++;
        else available++;

        return {
          slotId: slotDoc.id,
          slotName: slot.name || slot.slotName || slotDoc.id,
          isBooked,
          isPaymentPending: slot.isPaymentPending === true,
        };
      });

      totalSlots += slots.length;
      occupiedSlots += occupied;
      availableSlots += available;

      parkingLocations.push({
        locationId: doc.id,
        name: parking.name || "",
        address: parking.address || "",
        totalSlots: slots.length,
        occupiedSlots: occupied,
        availableSlots: available,
        slots,
      });
    }

    const lands = landsSnap.docs.map((doc) => {
      const land = doc.data() || {};

      return {
        landId: doc.id,
        name: land.name || "",
        address: land.address || "",
        capacity: Number(land.capacity || 0),
        isAvailable: land.isAvailable === true,
        ratePerHour: Number(land.ratePerHour || 0),
        photoUrl: land.photoUrl || "",
        createdAt: land.createdAt || null,
      };
    });

    const user = userSnap.exists ? userSnap.data() || {} : {};
    const bank = bankSnap.exists ? bankSnap.data() || {} : {};

    let authUser = {};
    try {
      const record = await auth.getUser(ownerId);
      authUser = {
        email: record.email || "",
        phoneNumber: record.phoneNumber || "",
        displayName: record.displayName || "",
      };
    } catch (_) {}

    const landCapacity = lands.reduce(
      (sum, land) => sum + land.capacity,
      0
    );

    return res.status(200).json({
      success: true,
      owner: {
        ownerId,
        name: user.name || user.fullName || user.displayName ||
          authUser.displayName || "",
        email: user.email || authUser.email || "",
        phone: user.phone || user.phoneNumber ||
          authUser.phoneNumber || "",
        totalLands: lands.length,
        totalCapacity: landCapacity,
        totalParkingLocations: parkingLocations.length,
        totalSlots,
        occupiedSlots,
        availableSlots,
        lands,
        parkingLocations,
        bank: {
          accountHolderName: bank.accountHolderName || "",
          accountNumber: bank.accountNumber
            ? "******" + String(bank.accountNumber).slice(-4)
            : "",
          ifscCode: bank.ifscCode || "",
          panNumber: bank.panNumber
            ? "******" + String(bank.panNumber).slice(-4)
            : "",
        },
      },
    });
  } catch (error) {
    console.error("Admin landowner details error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to load landowner details",
    });
  }
});
// =====================================================
// START SERVER
// =====================================================
// =====================================================
// ADMIN: BOOKINGS & EXITS
// =====================================================

app.get("/api/admin/bookings", requireAdmin, async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 25)));
    const search = String(req.query.search || "").trim().toLowerCase();

    const [bookingsSnap, txSnap] = await Promise.all([
      db.collection("bookings").orderBy("createdAt", "desc").limit(200).get(),
      db.collection("transactions").orderBy("createdAt", "desc").limit(200).get(),
    ]);

    const items = [];

    bookingsSnap.docs.forEach((doc) => {
      const d = doc.data() || {};
      items.push({
        id: doc.id,
        bookingId: d.bookingId || doc.id,
        userName: d.userName || d.customerName || "",
        userEmail: d.userEmail || "",
        userPhone: d.userPhone || d.phone || "",
        vehicleNumber: d.vehicleNumber || d.vehicle || "",
        slotNumber: d.slotNumber || d.slotId || "",
        status: d.status || (d.isExited ? "exited" : "active"),
        paymentStatus: d.paymentStatus || "paid",
        amount: Number(d.amount || d.totalPaid || 0),
        isExited: d.isExited === true,
        entryTime: d.entryTime || d.bookedAt || d.createdAt || null,
        exitTime: d.exitTime || null,
        duration: d.duration || d.bookedHours || "",
      });
    });

    if (items.length === 0) {
      txSnap.docs.forEach((doc) => {
        const d = doc.data() || {};
        items.push({
          id: doc.id,
          bookingId: d.orderId || doc.id,
          userName: d.customerId || "Customer",
          userEmail: "",
          userPhone: "",
          vehicleNumber: d.vehicleNumber || "",
          slotNumber: d.slotId || "",
          status: d.type === "exit" ? "exited" : (d.status || "completed"),
          paymentStatus: d.status || "completed",
          amount: Number(d.totalPaid || 0),
          isExited: d.type === "exit",
          entryTime: d.createdAt || null,
          exitTime: d.type === "exit" ? d.createdAt : null,
          duration: "",
        });
      });
    }

    const filtered = search
      ? items.filter((row) =>
          JSON.stringify(row).toLowerCase().includes(search)
        )
      : items;

    const totalCount = filtered.length;
    const totalPages = Math.max(1, Math.ceil(totalCount / limit));
    const start = (page - 1) * limit;
    const paged = filtered.slice(start, start + limit);

    return res.status(200).json({
      success: true,
      bookings: paged,
      totalCount,
      totalPages,
      hasMore: page < totalPages,
      pagination: {
        page,
        limit,
        total: totalCount,
        totalPages,
        hasMore: page < totalPages,
      },
    });
  } catch (error) {
    console.error("Admin bookings error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to load bookings",
    });
  }
});

// =====================================================
// ADMIN: PAYMENT INFORMATION
// =====================================================

app.get("/api/admin/payments", requireAdmin, async (req, res) => {
  try {
    const statusFilter = String(req.query.status || "").trim().toLowerCase();
    const search = String(req.query.search || "").trim().toLowerCase();

    const txSnap = await db
      .collection("transactions")
      .orderBy("createdAt", "desc")
      .limit(200)
      .get();

    let payments = txSnap.docs.map((doc) => {
      const d = doc.data() || {};
      return {
        order_id: d.orderId || doc.id,
        payment_id: d.paymentId || doc.id,
        amount: Number(d.totalPaid || 0),
        base_fee: Number(d.baseAmount || 0),
        platform_fee: Number(d.platformFee || 0),
        gateway_fee: Number(d.gatewayFee || 0),
        status: d.status || "paid",
        payout_status: d.type === "exit" ? "exit_credited" : "wallet_credited",
        method: "Razorpay",
        customer_name: d.customerId || "Guest",
        customer_phone: "",
        created_at: d.createdAt || null,
      };
    });

    if (statusFilter && statusFilter !== "all") {
      payments = payments.filter((p) => {
        const st = String(p.status || "").toLowerCase();
        if (statusFilter === "paid") return st === "completed" || st === "paid";
        return st === statusFilter;
      });
    }

    if (search) {
      payments = payments.filter((p) =>
        JSON.stringify(p).toLowerCase().includes(search)
      );
    }

    return res.status(200).json({
      success: true,
      payments,
    });
  } catch (error) {
    console.error("Admin payments error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to load payments",
    });
  }
});
app.listen(PORT, () => {
  console.log(`Park Mitra server running on port ${PORT}`);
});