const { db, FieldValue } = require("./db.js")();

// १. कमाई रेकॉर्ड करण्यासाठी (Earnings Recording)
async function recordEarning(ownerId, amountPaise, type, referenceId, idempotencyKey) {
  const idempotencyRef = db.collection("ledger_idempotency").doc(idempotencyKey);
  const ownerRef = db.collection("landowners").doc(ownerId);
  const ledgerRef = db.collection("ledger_entries").doc(idempotencyKey);

  return db.runTransaction(async (tx) => {
    const idempotencySnap = await tx.get(idempotencyRef);
    if (idempotencySnap.exists) {
      return { status: "already_processed", txId: idempotencyRef.id };
    }

    const ownerSnap = await tx.get(ownerRef);
    const ownerData = ownerSnap.data() || { pendingMinor: 0, paidMinor: 0, totalEarnedMinor: 0 };

    const newPending = ownerData.pendingMinor + amountPaise;
    const newTotal = ownerData.totalEarnedMinor + amountPaise;

    tx.set(idempotencyRef, { processedAt: FieldValue.serverTimestamp() });

    tx.set(ownerRef, {
      pendingMinor: FieldValue.increment(amountPaise),
      totalEarnedMinor: FieldValue.increment(amountPaise),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    tx.set(ledgerRef, {
      ledgerId: idempotencyKey,
      ownerId,
      referenceId,
      amountMinor: amountPaise,
      entryType: "EARNING",
      status: "ACTIVE",
      createdAt: FieldValue.serverTimestamp(),
    });

    return { status: "recorded", ledgerId: ledgerRef.id, pendingMinor: newPending, totalEarnedMinor: newTotal };
  });
}

// २. सेटलमेंट बॅच तयार करण्यासाठी (Create Settlement Intent)
async function createSettlementBatch(ownerId, amountPaise, referenceId) {
  if (amountPaise <= 0) throw new Error("Payout amount must be positive.");

  const ownerRef = db.collection("landowners").doc(ownerId);
  const settlementRef = db.collection("settlements").doc(`st_${Date.now()}_${ownerId}`);

  return db.runTransaction(async (tx) => {
    const ownerSnap = await tx.get(ownerRef);
    if (!ownerSnap.exists) throw new Error("Landowner not found.");

    const ownerData = ownerSnap.data();
    if ((ownerData.pendingMinor || 0) < amountPaise) {
      throw new Error("Insufficient pending earnings for this settlement.");
    }

    tx.set(settlementRef, {
      settlementId: settlementRef.id,
      ownerId,
      referenceId,
      amountMinor: amountPaise,
      status: "PENDING",
      requestedAt: FieldValue.serverTimestamp(),
    });

    return { settlementId: settlementRef.id, status: "PENDING" };
  });
}

// ३. पैसे बँकेत गेल्यावर व्यवहार पूर्ण (Mark Paid) करण्यासाठी
async function markSettlementPaid(settlementId, utr) {
  const settlementRef = db.collection("settlements").doc(settlementId);

  return db.runTransaction(async (tx) => {
    const settlementSnap = await tx.get(settlementRef);
    if (!settlementSnap.exists) throw new Error("Settlement not found.");

    const settlement = settlementSnap.data();
    if (settlement.status !== "PENDING") {
      throw new Error(`Settlement is already ${settlement.status}.`);
    }

    const ownerRef = db.collection("landowners").doc(settlement.ownerId);

    tx.update(settlementRef, {
      status: "PAID",
      utr,
      paidAt: FieldValue.serverTimestamp(),
    });

    tx.update(ownerRef, {
      pendingMinor: FieldValue.increment(-settlement.amountMinor),
      paidMinor: FieldValue.increment(settlement.amountMinor),
      updatedAt: FieldValue.serverTimestamp(),
    });

    return { settlementId, status: "PAID", utr };
  });
}

module.exports = {
  recordEarning,
  createSettlementBatch,
  markSettlementPaid,
};