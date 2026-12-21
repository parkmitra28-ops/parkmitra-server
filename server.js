const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const Razorpay = require("razorpay");

const {
  initializeApp,
  cert,
  getApps,
} = require("firebase-admin/app");

const { getAuth } = require("firebase-admin/auth");

const {
  getFirestore,
  FieldValue,
} = require("firebase-admin/firestore");

const app = express();
const PORT = process.env.PORT || 3000;

// =====================================================
// ADMIN CONFIGURATION
// =====================================================

// Firebase Admin UID येथे टाका.
const ADMIN_UID = process.env.ADMIN_UID;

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
// EXPRESS JSON PARSER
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
    console.error(
      "verifyIdToken failed:",
      error.code || error.message
    );

    return res.status(401).json({
      success: false,
      message: "Invalid login token",
      code: error.code || "auth/invalid-token",
    });
  }
}

// =====================================================
// ADMIN AUTHENTICATION
// =====================================================

async function authenticateAdmin(req, res, next) {
  try {
    if (
      !ADMIN_UID ||
      ADMIN_UID === "PASTE_ADMIN_UID_HERE" ||
      req.user.uid !== ADMIN_UID
    ) {
      return res.status(403).json({
        success: false,
        message: "Admin access denied",
      });
    }

    next();
  } catch (error) {
    console.error("Admin authentication error:", error);

    return res.status(403).json({
      success: false,
      message: "Admin access denied",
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

  return crypto.timingSafeEqual(
    expectedBuffer,
    receivedBuffer
  );
}

// =====================================================
// EXIT OVERSTAY CHECK
// =====================================================

function evaluateExitWindow(slotData, graceMinutes = 0) {
  const bookedAtTs = slotData?.bookedAt;
  const bookedHours = Number(slotData?.bookedHours || 0);

  if (!bookedAtTs || bookedHours <= 0) {
    return {
      isOverstay: false,
      allowedNormalExit: true,
    };
  }

  const bookedAtDate =
    typeof bookedAtTs.toDate === "function"
      ? bookedAtTs.toDate()
      : new Date(bookedAtTs);

  if (Number.isNaN(bookedAtDate.getTime())) {
    return {
      isOverstay: false,
      allowedNormalExit: true,
    };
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

function calculateBreakdown(
  basePaise,
  availablePoints,
  requestedPoints
) {
  const platformFee = Math.round(basePaise * 0.02);
  const gatewayFee = Math.round(basePaise * 0.0236);

  const maximumPoints = basePaise + platformFee;

  const requested = Math.max(
    0,
    Math.floor(Number(requestedPoints) || 0)
  );

  const usablePoints = Math.min(
    requested,
    Math.max(0, Math.floor(Number(availablePoints) || 0)),
    Math.floor(maximumPoints / 100) * 100
  );

  const pointsDiscount =
    Math.floor(usablePoints / 100) * 100;

  const totalBeforePoints =
    basePaise + platformFee + gatewayFee;

  const totalAfterPoints = Math.max(
    0,
    totalBeforePoints - pointsDiscount
  );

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

// balance आणि pendingAmount म्हणजे Landowner ला अजून
// प्रत्यक्ष न दिलेली रक्कम.
//
// paidAmount म्हणजे Admin ने प्रत्यक्ष पाठवलेली रक्कम.

function creditOwnerWallet(
  tx,
  ownerRef,
  ownerSnap,
  ownerId,
  basePaise
) {
  const walletData = ownerSnap.exists
    ? ownerSnap.data() || {}
    : {};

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

  const newPendingPaise =
    existingPendingPaise + baseAmountPaise;

  const newEarnedPaise =
    existingEarnedPaise + baseAmountPaise;

  const pendingRupees = newPendingPaise / 100;
  const earnedRupees = newEarnedPaise / 100;

  tx.set(
    ownerRef,
    {
      ownerId,
      balance: pendingRupees,
      pendingAmount: pendingRupees,
      totalEarned: earnedRupees,
      paidAmount: Number(walletData.paidAmount || 0),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
}

// =====================================================
// PROCESS COMPLETED PAYMENT
// =====================================================

async function processCompletedOrder(
  orderId,
  paymentIdOverride
) {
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

    const paymentId =
      paymentIdOverride || order.paymentId || orderId;

    const locationRef = db
      .collection("parking_locations")
      .doc(order.locationId);

    const slotRef = locationRef
      .collection("slots")
      .doc(order.slotId);

    const userRef = db
      .collection("users")
      .doc(order.customerId);

    const ownerRef = db
      .collection("wallets")
      .doc(order.ownerId);

    const transactionRef = db
      .collection("transactions")
      .doc(paymentId);

    const payoutRef = db
      .collection("payouts")
      .doc(paymentId);

    const feeRef = db
      .collection("platform_fees")
      .doc(paymentId);

    const [
      locationSnap,
      slotSnap,
      userSnap,
      ownerSnap,
    ] = await Promise.all([
      tx.get(locationRef),
      tx.get(slotRef),
      tx.get(userRef),
      tx.get(ownerRef),
    ]);

    if (
      !locationSnap.exists ||
      !slotSnap.exists ||
      !userSnap.exists
    ) {
      throw new Error(
        "Parking location, slot or customer not found"
      );
    }

    const location = locationSnap.data() || {};
    const slot = slotSnap.data() || {};

    const currentAvailableSlots = Number(
      location.availableSlots || 0
    );

    // Points deduction
    const pointsUsed = Number(order.pointsUsed || 0);

    if (pointsUsed > 0) {
      const currentPoints = Number(
        userSnap.data()?.points || 0
      );

      if (currentPoints < pointsUsed) {
        throw new Error("Insufficient referral points");
      }

      tx.update(userRef, {
        points: FieldValue.increment(-pointsUsed),
      });
    }

    // Owner wallet credit
    creditOwnerWallet(
      tx,
      ownerRef,
      ownerSnap,
      order.ownerId,
      order.basePaise
    );

    // First booking
    if (!order.isExit) {
      if (slot.isBooked === true) {
        throw new Error("This parking slot is already booked");
      }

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
        lastPlatformFee:
          Number(order.platformFeePaise) / 100,
        lastGatewayFee:
          Number(order.gatewayFeePaise) / 100,
        lastPointsUsed: pointsUsed,
        lastPointsDiscount:
          Number(order.pointsDiscountPaise || 0) / 100,
        lastTotalPaid: Number(order.totalPaise) / 100,
        ownerId: order.ownerId,
      });

      tx.update(locationRef, {
        availableSlots: Math.max(
          0,
          currentAvailableSlots - 1
        ),
      });
    } else {
      // OVERSTAY / EXIT PAYMENT

      if (
        slot.isBooked !== true ||
        slot.bookedBy !== order.customerId
      ) {
        throw new Error(
          "Exit payment does not match the active booking"
        );
      }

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

    // Payout record: wallet credited, not actually paid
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

    // Transaction record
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
      pointsDiscount:
        Number(order.pointsDiscountPaise || 0) / 100,
      totalPaid: Number(order.totalPaise) / 100,
      type: order.isExit ? "exit" : "booking",
      status: "completed",
      createdAt: FieldValue.serverTimestamp(),
    });

    // Platform fee record
    tx.set(feeRef, {
      paymentId,
      orderId,
      ownerId: order.ownerId,
      platformFee:
        Number(order.platformFeePaise) / 100,
      gatewayFee:
        Number(order.gatewayFeePaise) / 100,
      createdAt: FieldValue.serverTimestamp(),
    });

    // Complete order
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

app.post(
  "/api/normal-exit",
  authenticate,
  async (req, res) => {
    try {
      const uid = req.user.uid;
      const { locationId, slotId } = req.body;

      if (!locationId || !slotId) {
        return res.status(400).json({
          success: false,
          message: "locationId and slotId are required",
        });
      }

      const locationRef = db
        .collection("parking_locations")
        .doc(locationId);

      const slotRef = locationRef
        .collection("slots")
        .doc(slotId);

      const result = await db.runTransaction(async (tx) => {
        const [
          locationSnap,
          slotSnap,
        ] = await Promise.all([
          tx.get(locationRef),
          tx.get(slotRef),
        ]);

        if (!locationSnap.exists || !slotSnap.exists) {
          return {
            code: 404,
            body: {
              success: false,
              message: "Slot not found",
            },
          };
        }

        const slot = slotSnap.data() || {};

        if (slot.isBooked !== true) {
          return {
            code: 400,
            body: {
              success: false,
              message: "This slot is not booked",
            },
          };
        }

        if (slot.bookedBy && slot.bookedBy !== uid) {
          return {
            code: 403,
            body: {
              success: false,
              message: "Unauthorized exit",
            },
          };
        }

        const exitCheck = evaluateExitWindow(slot, 0);

        if (exitCheck.isOverstay) {
          tx.update(slotRef, {
            isPaymentPending: true,
          });

          return {
            code: 409,
            body: {
              success: false,
              requirePayExit: true,
              overdueMinutes: exitCheck.overdueMinutes,
              message:
                "Booking time exceeded. Pay Exit is required.",
            },
          };
        }

        const currentAvailableSlots = Number(
          locationSnap.data()?.availableSlots || 0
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

        return {
          code: 200,
          body: {
            success: true,
            message: "Normal exit completed",
          },
        };
      });

      return res.status(result.code).json(result.body);
    } catch (error) {
      console.error("Normal exit error:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to process normal exit",
      });
    }
  }
);

// =====================================================
// 1. CREATE RAZORPAY ORDER
// =====================================================

app.post(
  "/api/create-order",
  authenticate,
  async (req, res) => {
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

      const locationRef = db
        .collection("parking_locations")
        .doc(locationId);

      const slotRef = locationRef
        .collection("slots")
        .doc(slotId);

      const [
        locationSnap,
        slotSnap,
        userSnap,
      ] = await Promise.all([
        locationRef.get(),
        slotRef.get(),
        db.collection("users").doc(uid).get(),
      ]);

      if (
        !locationSnap.exists ||
        !slotSnap.exists ||
        !userSnap.exists
      ) {
        return res.status(404).json({
          success: false,
          message: "Parking location, slot or user not found",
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
        if (
          slot.isBooked !== true ||
          slot.bookedBy !== uid
        ) {
          return res.status(403).json({
            success: false,
            message: "No active booking found for this user",
          });
        }

        const exitCheck = evaluateExitWindow(slot, 0);

        if (!exitCheck.isOverstay) {
          return res.status(400).json({
            success: false,
            message:
              "Booking time has not expired yet. Use Normal Exit.",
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

      await db
        .collection("payment_orders")
        .doc(rzpOrder.id)
        .set({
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
        message:
          error.error?.description ||
          "Unable to create payment order",
      });
    }
  }
);

// =====================================================
// 2. VERIFY RAZORPAY PAYMENT
// =====================================================

app.post(
  "/api/verify-payment",
  authenticate,
  async (req, res) => {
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

      if (
        !safeCompareSignature(
          expectedSignature,
          razorpay_signature
        )
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid Razorpay signature",
        });
      }

      const orderRef = db
        .collection("payment_orders")
        .doc(effectiveOrderId);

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

      // Verify payment directly with Razorpay
      const payment = await razorpay.payments.fetch(
        razorpay_payment_id
      );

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
        transactionId:
          transactionId || razorpay_payment_id,
      });
    } catch (error) {
      console.error("Verify payment error:", error);

      return res.status(500).json({
        success: false,
        message: "Payment verification failed",
      });
    }
  }
);

// =====================================================
// 3. RAZORPAY WEBHOOK
// =====================================================

app.post("/webhook", async (req, res) => {
  try {
    const signature =
      req.headers["x-razorpay-signature"];

    if (!RAZORPAY_WEBHOOK_SECRET) {
      console.error("Razorpay webhook secret missing");

      return res.status(503).send(
        "Webhook secret is not configured"
      );
    }

    const expected = crypto
      .createHmac("sha256", RAZORPAY_WEBHOOK_SECRET)
      .update(req.rawBody || Buffer.from(""))
      .digest("hex");

    if (!safeCompareSignature(expected, signature)) {
      return res.status(400).send(
        "Invalid webhook signature"
      );
    }

    const eventType = req.body?.event;

    const paymentEntity =
      req.body?.payload?.payment?.entity;

    const orderEntity =
      req.body?.payload?.order?.entity;

    const orderId =
      paymentEntity?.order_id || orderEntity?.id;

    const paymentId = paymentEntity?.id;

    if (
      eventType === "payment.captured" ||
      eventType === "order.paid"
    ) {
      if (!orderId) {
        return res.status(400).send(
          "Order ID missing in webhook"
        );
      }

      if (
        paymentEntity &&
        paymentEntity.status !== "captured"
      ) {
        return res.status(400).send(
          "Payment is not captured"
        );
      }

      await processCompletedOrder(
        orderId,
        paymentId
      );
    } else if (
      eventType === "payment.failed" &&
      orderId
    ) {
      await db
        .collection("payment_orders")
        .doc(orderId)
        .set(
          {
            status: "failed",
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
    }

    return res.status(200).json({
      received: true,
    });
  } catch (error) {
    console.error("Razorpay webhook error:", error);

    return res.status(500).send(
      "Webhook processing failed"
    );
  }
});

// =====================================================
// 4. REGISTER LANDOWNER BANK DETAILS
// =====================================================

app.post(
  "/api/register-landowner-bank",
  authenticate,
  async (req, res) => {
    try {
      const uid = req.user.uid;

      const {
        accountHolderName,
        accountNumber,
        confirmAccountNumber,
        ifscCode,
        panNumber,
      } = req.body;

      if (
        !accountHolderName ||
        !accountNumber ||
        !ifscCode ||
        !panNumber
      ) {
        return res.status(400).json({
          success: false,
          message: "All bank details are required",
        });
      }

      if (
        confirmAccountNumber &&
        String(accountNumber).trim() !==
          String(confirmAccountNumber).trim()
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
            accountHolderName:
              String(accountHolderName).trim(),
            accountNumber:
              String(accountNumber).trim(),
            ifscCode:
              String(ifscCode).trim().toUpperCase(),
            panNumber:
              String(panNumber).trim().toUpperCase(),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

      return res.status(200).json({
        success: true,
        message: "Bank details saved successfully",
      });
    } catch (error) {
      console.error(
        "Register landowner bank error:",
        error
      );

      return res.status(500).json({
        success: false,
        message: "Unable to save bank details",
      });
    }
  }
);

// =====================================================
// 5. ADMIN: MARK LANDOWNER PAYMENT AS PAID
// =====================================================

app.post(
  "/api/admin/mark-owner-paid",
  authenticate,
  authenticateAdmin,
  async (req, res) => {
    try {
      const {
        ownerId,
        amount,
        utrNumber,
        method = "NEFT",
      } = req.body;

      const numericAmount = Number(amount);

      const cleanUtr = String(
        utrNumber || ""
      )
        .trim()
        .toUpperCase();

      const cleanMethod = String(method || "NEFT")
        .trim()
        .toUpperCase();

      if (
        !ownerId ||
        !cleanUtr ||
        !Number.isFinite(numericAmount) ||
        numericAmount <= 0
      ) {
        return res.status(400).json({
          success: false,
          message:
            "ownerId, valid amount and UTR number are required",
        });
      }

      const amountPaise = Math.round(
        numericAmount * 100
      );

      if (amountPaise <= 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid payment amount",
        });
      }

      // Same UTR cannot be used again.
      // Settlement ID is also unique for owner + UTR.

      const utrHash = crypto
        .createHash("sha256")
        .update(cleanUtr)
        .digest("hex");

      const settlementId = crypto
        .createHash("sha256")
        .update(`${ownerId}_${cleanUtr}`)
        .digest("hex");

      const walletRef = db
        .collection("wallets")
        .doc(ownerId);

      const settlementRef = db
        .collection("owner_settlements")
        .doc(settlementId);

      const utrRegistryRef = db
        .collection("utr_registry")
        .doc(utrHash);

      const result = await db.runTransaction(
        async (tx) => {
          const [
            walletSnap,
            settlementSnap,
            utrSnap,
          ] = await Promise.all([
            tx.get(walletRef),
            tx.get(settlementRef),
            tx.get(utrRegistryRef),
          ]);

          if (settlementSnap.exists || utrSnap.exists) {
            return {
              errorCode: 409,
              message:
                "This UTR number has already been used",
            };
          }

          if (!walletSnap.exists) {
            return {
              errorCode: 404,
              message: "Landowner wallet not found",
            };
          }

          const wallet = walletSnap.data() || {};

          // Legacy wallets: if pendingAmount does not exist,
          // use the old balance field.
          const pendingAmount = Number(
            wallet.pendingAmount !== undefined
              ? wallet.pendingAmount
              : wallet.balance || 0
          );

          const paidAmount = Number(
            wallet.paidAmount || 0
          );

          const pendingPaise = Math.round(
            pendingAmount * 100
          );

          const paidPaise = Math.round(
            paidAmount * 100
          );

          if (amountPaise > pendingPaise) {
            return {
              errorCode: 400,
              message:
                "Payment amount cannot exceed pending amount",
              pendingAmount: pendingPaise / 100,
            };
          }

          const remainingPaise =
            pendingPaise - amountPaise;

          const updatedPaidPaise =
            paidPaise + amountPaise;

          const remainingAmount =
            remainingPaise / 100;

          const updatedPaidAmount =
            updatedPaidPaise / 100;

          // Wallet update
          tx.update(walletRef, {
            balance: remainingAmount,
            pendingAmount: remainingAmount,
            paidAmount: updatedPaidAmount,
            lastPaidAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });

          // Settlement history
          tx.create(settlementRef, {
            settlementId,
            ownerId,
            amount: amountPaise / 100,
            utrNumber: cleanUtr,
            method: cleanMethod,
            status: "paid",
            paidBy: req.user.uid,
            paidAt: FieldValue.serverTimestamp(),
            createdAt: FieldValue.serverTimestamp(),
          });

          // UTR registry prevents reuse across owners too.
          tx.create(utrRegistryRef, {
            utrHash,
            settlementId,
            ownerId,
            createdAt: FieldValue.serverTimestamp(),
          });

          return {
            remainingAmount,
            paidAmount: updatedPaidAmount,
          };
        }
      );

      if (result.errorCode) {
        return res.status(result.errorCode).json({
          success: false,
          message: result.message,
          pendingAmount: result.pendingAmount,
        });
      }

      return res.status(200).json({
        success: true,
        message:
          "Landowner payment marked as paid successfully",
        settlementId,
        remainingAmount: result.remainingAmount,
        paidAmount: result.paidAmount,
      });
    } catch (error) {
      console.error(
        "Mark owner paid error:",
        error
      );

      return res.status(500).json({
        success: false,
        message: "Unable to mark owner payment as paid",
      });
    }
  }
);

// =====================================================
// 6. LANDOWNER: VIEW OWN WALLET
// =====================================================

app.get(
  "/api/owner/wallet",
  authenticate,
  async (req, res) => {
    try {
      const ownerId = req.user.uid;

      const walletSnap = await db
        .collection("wallets")
        .doc(ownerId)
        .get();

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
  }
);

// =====================================================
// 7. LANDOWNER: VIEW PAYMENT HISTORY
// =====================================================

app.get(
  "/api/owner/payment-history",
  authenticate,
  async (req, res) => {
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
      console.error(
        "Owner payment history error:",
        error
      );

      return res.status(500).json({
        success: false,
        message: "Unable to fetch payment history",
      });
    }
  }
);
// =====================================================
// 8. ADMIN: VIEW ALL PENDING LANDOWNER PAYMENTS
// =====================================================

app.get(
  "/api/admin/pending-owner-payments",
  authenticate,
  authenticateAdmin,
  async (req, res) => {
    try {
      const walletSnap = await db
        .collection("wallets")
        .get();

      const payments = walletSnap.docs
        .map((doc) => {
          const data = doc.data() || {};

          const pendingAmount = Number(
            data.pendingAmount !== undefined
              ? data.pendingAmount
              : data.balance || 0
          );

          return {
            ownerId: doc.id,
            pendingAmount,
            totalEarned: Number(data.totalEarned || 0),
            paidAmount: Number(data.paidAmount || 0),
          };
        })
        .filter((item) => item.pendingAmount > 0);

      const totalPending = payments.reduce(
        (sum, item) => sum + item.pendingAmount,
        0
      );

      return res.status(200).json({
        success: true,
        count: payments.length,
        totalPending,
        payments,
      });
    } catch (error) {
      console.error("Admin pending payments error:", error);

      return res.status(500).json({
        success: false,
        message: "Unable to fetch pending payments",
      });
    }
  }
);
// =====================================================
// START SERVER
// =====================================================

app.listen(PORT, () => {
  console.log(
    `Park Mitra server running on port ${PORT}`
  );
});
