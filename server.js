const express = require("express");
const crypto = require("crypto");
const axios = require("axios");
const fs = require("fs");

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

// CASHFREE CONFIG (सध्या SANDBOX; प्रोडक्शनसाठी api.cashfree.com/pg वापरा)
const CF_ENV = (process.env.CASHFREE_ENV || "SANDBOX").toUpperCase();
const CF_APP_ID = process.env.CASHFREE_APP_ID;
const CF_SECRET_KEY = process.env.CASHFREE_SECRET_KEY;
const CF_WEBHOOK_SECRET =
  process.env.CASHFREE_WEBHOOK_SECRET || process.env.CASHFREE_SECRET_KEY;
const CF_BASE_URL =
  CF_ENV === "PRODUCTION"
    ? "https://api.cashfree.com/pg"
    : "https://sandbox.cashfree.com/pg";

if (!CF_APP_ID || !CF_SECRET_KEY) {
  console.error("Cashfree keys missing in Render environment.");
}

// MIDDLEWARE (keep rawBody for webhook signature verification)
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

// AMOUNT CALCULATION (ALL AMOUNTS IN PAISE; Cashfree uses rupees)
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

// Easy Split order_splits helper
async function buildOrderSplits(ownerId, baseAmountRupees) {
  const ownerSnap = await db.collection("users").doc(ownerId).get();
  const vendorId = ownerSnap.data()?.cashfreeVendorId;
  const easySplitEnabled = process.env.CASHFREE_EASY_SPLIT_ENABLED === "true";

  if (!easySplitEnabled || !vendorId) return undefined;

  return [
    {
      vendor_id: vendorId,
      amount: Number(baseAmountRupees.toFixed(2)),
    },
  ];
}

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Park मित्रा server is running!",
  });
});

// 1) Landowner / Vendor नोंदणी (Firestore मध्ये सेव्ह + Easy Split साठी तयार)
app.post("/api/register-vendor", authenticate, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { name, email, phone, bankAccount, ifsc, upiId } = req.body;

    if (!name || !phone || !bankAccount || !ifsc) {
      return res.status(400).json({
        success: false,
        message: "name, phone, bankAccount आणि ifsc आवश्यक आहेत",
      });
    }

    const vendorId = `vendor_${uid}`;
    const vendorDoc = {
      vendorId,
      ownerId: uid,
      name: String(name).trim(),
      email: email ? String(email).trim() : "",
      phone: String(phone).replace(/\D/g, "").slice(-10),
      bankAccount: String(bankAccount).trim(),
      ifsc: String(ifsc).trim().toUpperCase(),
      upiId: upiId ? String(upiId).trim() : "",
      easySplitStatus: "pending_activation",
      updatedAt: FieldValue.serverTimestamp(),
    };

    await db.collection("vendors").doc(vendorId).set(vendorDoc, { merge: true });
    await db.collection("users").doc(uid).set(
      {
        cashfreeVendorId: vendorId,
        vendorRegisteredAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return res.json({
      success: true,
      vendorId,
      status: "saved_locally_pending_easysplit",
    });
  } catch (error) {
    console.error("Register vendor error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Vendor नोंदणी अयशस्वी" });
  }
});

// CREATE CASHFREE ORDER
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
      customerPhone = "9999999999",
      customerEmail = "user@parkmitra.in",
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

    const orderId = `order_${crypto
      .randomUUID()
      .replace(/-/g, "")
      .slice(0, 20)}`;
    const amountRupees = Number((breakdown.totalPaise / 100).toFixed(2));
    const cleanPhone =
      String(userData.phone || customerPhone).replace(/\D/g, "").slice(-10) ||
      "9999999999";

    const orderSplits = !isExit
      ? await buildOrderSplits(ownerId, breakdown.basePaise / 100)
      : undefined;

    const payload = {
      order_id: orderId,
      order_amount: amountRupees,
      order_currency: "INR",
      customer_details: {
        customer_id: uid,
        customer_name: userData.name || "Park Mitra User",
        customer_email: userData.email || customerEmail,
        customer_phone: cleanPhone,
      },
      order_meta: {
        notify_url: "https://parkmitra-server.onrender.com/webhook",
      },
      order_note: `${locationId}|${slotId}|${ownerId}|${Boolean(isExit)}`,
    };

    if (orderSplits) {
      payload.order_splits = orderSplits;
    }

    const cfResponse = await axios.post(`${CF_BASE_URL}/orders`, payload, {
      headers: {
        "x-client-id": CF_APP_ID,
        "x-client-secret": CF_SECRET_KEY,
        "x-api-version": "2023-08-01",
        "Content-Type": "application/json",
      },
    });

    const cfData = cfResponse.data;
    if (!cfData.payment_session_id) {
      throw new Error("Cashfree did not return payment_session_id");
    }

    await db.collection("payment_orders").doc(orderId).set({
      orderId,
      cfOrderId: cfData.cf_order_id || null,
      paymentSessionId: cfData.payment_session_id,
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
      orderId,
      paymentSessionId: cfData.payment_session_id,
      amount: breakdown.totalPaise,
      currency: "INR",
      baseAmount: breakdown.basePaise,
      platformFee: breakdown.platformFee,
      gatewayFee: breakdown.gatewayFee,
      pointsUsed: breakdown.pointsUsed,
      pointsDiscount: breakdown.pointsDiscount,
    });
  } catch (error) {
    console.error(
      "Create Cashfree order error:",
      error.response?.data || error.message
    );
    return res.status(500).json({
      success: false,
      message: error.response?.data?.message || "Unable to create payment order",
    });
  }
});

// CASHFREE WEBHOOK ENDPOINT
function verifyCashfreeWebhook(rawBody, timestamp, signature) {
  if (!CF_WEBHOOK_SECRET || !timestamp || !signature || !rawBody) return false;
  const signedPayload = `${timestamp}${rawBody.toString("utf8")}`;
  const expected = crypto
    .createHmac("sha256", CF_WEBHOOK_SECRET)
    .update(signedPayload)
    .digest("base64");

  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post("/webhook", async (req, res) => {
  try {
    const timestamp = req.headers["x-webhook-timestamp"];
    const signature = req.headers["x-webhook-signature"];

    const hasSignatureHeaders = Boolean(timestamp && signature);
    if (
      hasSignatureHeaders &&
      !verifyCashfreeWebhook(req.rawBody, timestamp, signature)
    ) {
      console.warn("Invalid Cashfree webhook signature");
      return res.status(400).send("Invalid webhook signature");
    }

    const eventType = req.body?.type;
    const orderId = req.body?.data?.order?.order_id;
    const paymentId = String(
      req.body?.data?.payment?.cf_payment_id || orderId || ""
    );

    if (eventType === "PAYMENT_SUCCESS_WEBHOOK" && orderId) {
      const orderRef = db.collection("payment_orders").doc(orderId);

      await db.runTransaction(async (tx) => {
        const orderSnap = await tx.get(orderRef);
        if (!orderSnap.exists) return;

        const order = orderSnap.data();
        if (order.status === "completed") return;

        const locationRef = db
          .collection("parking_locations")
          .doc(order.locationId);
        const slotRef = locationRef.collection("slots").doc(order.slotId);
        const userRef = db.collection("users").doc(order.customerId);
        const ownerRef = db.collection("wallets").doc(order.ownerId);
        const transactionRef = db.collection("transactions").doc(paymentId);
        const payoutRef = db.collection("payouts").doc(paymentId);
        const feeRef = db.collection("platform_fees").doc(paymentId);

        const [locationSnap, slotSnap, userSnap, ownerSnap] =
          await Promise.all([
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

        if (Number(order.pointsUsed || 0) > 0) {
          tx.update(userRef, {
            points: FieldValue.increment(-Number(order.pointsUsed)),
          });
        }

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
      });
    } else if (eventType === "PAYMENT_FAILED_WEBHOOK" && orderId) {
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
    console.error("Cashfree webhook error:", error);
    return res.status(500).send("Webhook processing failed");
  }
});

app.listen(PORT, () => {
  console.log(`Park Mitra server running on port ${PORT}`);
});