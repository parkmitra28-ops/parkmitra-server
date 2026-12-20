const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const Razorpay = require("razorpay");
const { initializeApp, cert, getApps } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const app = express();
const PORT = process.env.PORT || 3000;

// FIREBASE
const serviceAccountPath = fs.existsSync("/etc/secrets/serviceAccountKey.json")
  ? "/etc/secrets/serviceAccountKey.json"
  : "./serviceAccountKey.json";

if (getApps().length === 0) {
  initializeApp({
    credential: cert(require(serviceAccountPath)),
  });
}

const db = getFirestore();
const auth = getAuth();

// RAZORPAY CONFIG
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

// EXIT OVERSTAY CHECK (Grace period in minutes, default 0)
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

// AMOUNT CALCULATION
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

// EXECUTE PAYMENT LOGIC (Reusable for Webhook & Verify-Payment)
async function processCompletedOrder(orderId, paymentIdOverride) {
  const orderRef = db.collection("payment_orders").doc(orderId);

  return await db.runTransaction(async (tx) => {
    const orderSnap = await tx.get(orderRef);
    if (!orderSnap.exists) return;

    const order = orderSnap.data();
    if (order.status === "completed") return;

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
      return;
    }

    const location = locationSnap.data() || {};
    const currentAvailableSlots = Number(location.availableSlots || 0);
    const ownerBalance = Number(ownerSnap.data()?.balance || 0);

    // Points deduction
    if (Number(order.pointsUsed || 0) > 0) {
      tx.update(userRef, {
        points: FieldValue.increment(-Number(order.pointsUsed)),
      });
    }

    // Owner wallet & Slot state updates
    if (!order.isExit) {
      // First booking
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
        customerId: order.customerId,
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
        bookedBy: order.customerId,
        paymentId,
        paidAmount: Number(order.totalPaise) / 100,
        lastBaseAmount: Number(order.basePaise) / 100,
        lastPlatformFee: Number(order.platformFeePaise) / 100,
        lastGatewayFee: Number(order.gatewayFeePaise) / 100,
        lastPointsUsed: Number(order.pointsUsed || 0),
        lastPointsDiscount: Number(order.pointsDiscountPaise || 0) / 100,
        lastTotalPaid: Number(order.totalPaise) / 100,
        ownerId: order.ownerId,
      });

      tx.update(locationRef, {
        availableSlots: Math.max(0, currentAvailableSlots - 1),
      });
    } else {
      // OVERSTAY / EXIT PAYMENT
      tx.set(
        ownerRef,
        {
          balance: ownerBalance + Number(order.basePaise) / 100,
          ownerId: order.ownerId,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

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

    // Transaction & Fee recording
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
      pointsUsed: Number(order.pointsUsed || 0),
      pointsDiscount: Number(order.pointsDiscountPaise || 0) / 100,
      totalPaid: Number(order.totalPaise) / 100,
      type: order.isExit ? "exit" : "booking",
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

    return paymentId;
  });
}

// ROUTES
app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Park मित्रा server is running!",
  });
});

// 0) GUARD: NORMAL EXIT (Blocks if booked time exceeded)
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

// 1) CREATE RAZORPAY ORDER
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

    if (!isExit && slot.isBooked === true) {
      return res.status(409).json({
        success: false,
        message: "This parking slot is already booked",
      });
    }

    if (isExit) {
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

    const receiptId = `rcpt_${crypto
      .randomUUID()
      .replace(/-/g, "")
      .slice(0, 20)}`;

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

// 2) NEW: VERIFY PAYMENT ENDPOINT (Called from Flutter)
app.post("/api/verify-payment", authenticate, async (req, res) => {
  try {
    const { orderId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    const effectiveOrderId = orderId || razorpay_order_id;

    if (!effectiveOrderId || !razorpay_payment_id) {
      return res.status(400).json({
        success: false,
        message: "Missing orderId or paymentId",
      });
    }

    // Verify signature if secret is available
    if (RAZORPAY_KEY_SECRET && razorpay_signature && razorpay_order_id) {
      const hmac = crypto.createHmac("sha256", RAZORPAY_KEY_SECRET);
      hmac.update(`${razorpay_order_id}|${razorpay_payment_id}`);
      const expectedSignature = hmac.digest("hex");
      if (expectedSignature !== razorpay_signature) {
        return res.status(400).json({
          success: false,
          message: "Invalid Razorpay signature",
        });
      }
    }

    // Process Firestore updates safely (Idempotent)
    const transactionId = await processCompletedOrder(effectiveOrderId, razorpay_payment_id);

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

// 3) RAZORPAY WEBHOOK ENDPOINT
app.post("/webhook", async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];

    if (RAZORPAY_WEBHOOK_SECRET) {
      const expected = crypto
        .createHmac("sha256", RAZORPAY_WEBHOOK_SECRET)
        .update(req.rawBody)
        .digest("hex");

      const a = Buffer.from(expected);
      const b = Buffer.from(String(signature));
      if (!crypto.timingSafeEqual(a, b)) {
        return res.status(400).send("Invalid webhook signature");
      }
    }

    const eventType = req.body?.event;
    const paymentEntity = req.body?.payload?.payment?.entity;
    const orderId = paymentEntity?.order_id;

    if (
      (eventType === "payment.captured" || eventType === "order.paid") &&
      orderId
    ) {
      await processCompletedOrder(orderId, paymentEntity?.id);
    } else if (eventType === "payment.failed" && orderId) {
      await db.collection("payment_orders").doc(orderId).set(
        {
          status: "failed",
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    return res.status(200).json({ received: true });
  } catch (error) {
    console.error("Razorpay webhook error:", error);
    return res.status(500).send("Webhook processing failed");
  }
});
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
app.listen(PORT, () => {
  console.log(`Park Mitra server running on port ${PORT}`);
});