const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const Razorpay = require("razorpay");
const axios = require("axios");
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
const RAZORPAYX_ACCOUNT_NUMBER = process.env.RAZORPAYX_ACCOUNT_NUMBER;

if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) {
  console.error("Razorpay keys missing in Render environment.");
}

if (!RAZORPAYX_ACCOUNT_NUMBER) {
  console.warn("RAZORPAYX_ACCOUNT_NUMBER missing in Render environment.");
}

const razorpay = new Razorpay({
  key_id: RAZORPAY_KEY_ID || "",
  key_secret: RAZORPAY_KEY_SECRET || "",
});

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

// AMOUNT CALCULATION (ALL AMOUNTS IN PAISE; Razorpay also uses paise)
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

// RAZORPAY WEBHOOK VERIFICATION HELPER
function verifyRazorpayWebhook(rawBody, signature) {
  if (!RAZORPAY_WEBHOOK_SECRET || !signature || !rawBody) return false;
  const expected = crypto
    .createHmac("sha256", RAZORPAY_WEBHOOK_SECRET)
    .update(rawBody)
    .digest("hex");

  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// RAZORPAYX PAYOUT HELPERS
async function createVendorContact(name, email, phone) {
  const response = await axios.post(
    "https://api.razorpay.com/v1/contacts",
    {
      name: String(name).trim(),
      email: email ? String(email).trim() : "",
      contact: String(phone).replace(/\D/g, "").slice(-10),
      type: "vendor",
    },
    {
      auth: {
        username: RAZORPAY_KEY_ID,
        password: RAZORPAY_KEY_SECRET,
      },
      headers: {
        "Content-Type": "application/json",
      },
    }
  );
  return response.data.id;
}

async function createFundAccount(
  contactId,
  accountType,
  accountNumber,
  ifscCode,
  holderName
) {
  const accountDetails =
    accountType === "vpa"
      ? { vpa: { address: String(accountNumber).trim() } }
      : {
          bank_account: {
            name: String(holderName || "Vendor").trim(),
            ifsc: String(ifscCode || "").trim().toUpperCase(),
            account_number: String(accountNumber).trim(),
          },
        };

  const response = await axios.post(
    "https://api.razorpay.com/v1/fund_accounts",
    {
      contact_id: contactId,
      account_type: accountType,
      ...accountDetails,
    },
    {
      auth: {
        username: RAZORPAY_KEY_ID,
        password: RAZORPAY_KEY_SECRET,
      },
      headers: {
        "Content-Type": "application/json",
      },
    }
  );

  return response.data.id;
}

async function triggerPayout(fundAccountId, amountInPaise, narration) {
  if (!RAZORPAYX_ACCOUNT_NUMBER) {
    throw new Error("RAZORPAYX_ACCOUNT_NUMBER is not configured");
  }

  const response = await axios.post(
    "https://api.razorpay.com/v1/payouts",
    {
      account_number: RAZORPAYX_ACCOUNT_NUMBER,
      fund_account_id: fundAccountId,
      amount: amountInPaise,
      currency: "INR",
      mode: "IMPS",
      purpose: "payout",
      queue_if_low_balance: true,
      reference_id: `payout_${Date.now()}`,
      narration: narration || "Park Mitra Payout",
    },
    {
      auth: {
        username: RAZORPAY_KEY_ID,
        password: RAZORPAY_KEY_SECRET,
      },
      headers: {
        "Content-Type": "application/json",
      },
    }
  );

  return response.data.id;
}

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Park मित्रा server is running!",
  });
});

// 1) Landowner / Vendor नोंदणी
app.post("/api/register-vendor", authenticate, async (req, res) => {
  try {
    const uid = req.user.uid;
    const { name, email, phone, bankAccount, ifsc } = req.body;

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
      payoutStatus: "pending_setup",
      updatedAt: FieldValue.serverTimestamp(),
    };

    await db.collection("vendors").doc(vendorId).set(vendorDoc, { merge: true });
    await db.collection("users").doc(uid).set(
      {
        vendorId,
        vendorRegisteredAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return res.json({
      success: true,
      vendorId,
      status: "saved_locally",
    });
  } catch (error) {
    console.error("Register vendor error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Vendor नोंदणी अयशस्वी" });
  }
});

// 2) CREATE RAZORPAY ORDER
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

// 3) TRIGGER PAYOUT (AUTHENTICATED)
app.post("/api/trigger-payout", authenticate, async (req, res) => {
  try {
    const {
      name,
      email,
      phone,
      accountType = "bank_account",
      accountNumber,
      ifscCode,
      amountInPaise,
      narration,
      bookingId,
    } = req.body;

    const amount = Number(amountInPaise);
    if (
      !name ||
      !phone ||
      !accountNumber ||
      !Number.isInteger(amount) ||
      amount <= 0
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid payout details",
      });
    }

    if (accountType === "bank_account" && !ifscCode) {
      return res.status(400).json({
        success: false,
        message: "IFSC code is required for bank_account payouts",
      });
    }

    const payoutRef = bookingId
      ? db.collection("payouts").doc(String(bookingId))
      : null;

    if (payoutRef) {
      const existing = await payoutRef.get();
      if (
        existing.exists &&
        ["processed", "processing", "queued"].includes(existing.data()?.status)
      ) {
        return res.status(409).json({
          success: false,
          message: "Payout already initiated for this booking",
        });
      }
    }

    const contactId = await createVendorContact(name, email || "", phone);
    const fundAccountId = await createFundAccount(
      contactId,
      accountType,
      accountNumber,
      ifscCode,
      name
    );
    const payoutId = await triggerPayout(
      fundAccountId,
      amount,
      narration || "Park Mitra Payout"
    );

    if (payoutRef) {
      await payoutRef.set(
        {
          payoutId,
          status: "processing",
          amountPaise: amount,
          initiatedBy: req.user.uid,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    return res.status(200).json({
      success: true,
      message: "पेआउट यशस्वीरित्या ट्रिगर झाला आहे.",
      payoutId,
    });
  } catch (error) {
    console.error("Trigger payout error:", error.response?.data || error.message);
    return res.status(500).json({
      success: false,
      error: error.response?.data?.error?.description || error.message,
    });
  }
});

// 4) RAZORPAY WEBHOOK ENDPOINT
app.post("/webhook", async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];

    if (!verifyRazorpayWebhook(req.rawBody, signature)) {
      console.warn("Invalid Razorpay webhook signature");
      return res.status(400).send("Invalid webhook signature");
    }

    const eventType = req.body?.event;
    const paymentEntity = req.body?.payload?.payment?.entity;
    const orderId = paymentEntity?.order_id;
    const paymentId = String(paymentEntity?.id || orderId || "");

    if (
      (eventType === "payment.captured" || eventType === "order.paid") &&
      orderId
    ) {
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

app.listen(PORT, () => {
  console.log(`Park Mitra server running on port ${PORT}`);
});