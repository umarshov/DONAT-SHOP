const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

initializeApp();
const db = getFirestore();

// Переключите в false, когда подключите реальный API поставщика
const MOCK_MODE = true;

/**
 * Вызов внешнего API поставщика (или тестовый мок-обработчик).
 * В боевом режиме сюда подставляются URL, заголовок авторизации и подпись запроса.
 */
async function sendTopUpToProvider(order) {
  if (MOCK_MODE) {
    // Имитируем задержку сети
    await new Promise((resolve) => setTimeout(resolve, 600));

    // Тестовый сценарий ошибки: если playerId начинается с "err" или "error"
    if (String(order.playerId || "").toLowerCase().startsWith("err")) {
      return {
        ok: false,
        reason: "INVALID_PLAYER_ID_OR_MOCK_ERROR",
      };
    }

    return {
      ok: true,
      providerRef: `MOCK-${Date.now()}`,
    };
  }

  // --- Боевой запрос к API поставщика (пример каркаса) ---
  const endpoint = process.env.PROVIDER_API_URL;
  const apiKey = process.env.PROVIDER_API_KEY;

  if (!endpoint || !apiKey) {
    return {
      ok: false,
      reason: "PROVIDER_CREDENTIALS_MISSING",
    };
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      orderId: order.orderId,
      game: order.game,
      packageSku: order.packageSku,
      playerId: String(order.playerId),
      region: order.region || null,
    }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || data.status === "failed") {
    return {
      ok: false,
      reason: data.message || `PROVIDER_HTTP_${response.status}`,
    };
  }

  return {
    ok: true,
    providerRef: data.transactionId || data.providerRef || `PROV-${Date.now()}`,
  };
}

/**
 * Возврат средств на баланс пользователя при неудачной автовыдаче.
 */
async function refundOrderBalance(orderRef, order) {
  const amount = Number(order.amountTjs || 0);
  if (!order.userId || amount <= 0) return;

  const userRef = db.collection("users").doc(order.userId);

  await db.runTransaction(async (tx) => {
    const freshOrderSnap = await tx.get(orderRef);
    if (!freshOrderSnap.exists) return;

    const freshOrder = freshOrderSnap.data();
    // Защита от двойного возврата
    if (freshOrder.refunded === true) return;

    tx.update(userRef, {
      balanceTjs: FieldValue.increment(amount),
      updatedAt: FieldValue.serverTimestamp(),
    });

    tx.update(orderRef, {
      paymentStatus: "refunded",
      refunded: true,
      refundedAt: FieldValue.serverTimestamp(),
    });
  });
}

exports.processAutoTopUp = onDocumentWritten("orders/{orderId}", async (event) => {
  const afterSnap = event.data?.after;
  if (!afterSnap || !afterSnap.exists) return;

  const orderRef = afterSnap.ref;
  const orderId = event.params.orderId;

  // 1. Атомарно захватываем заказ в статус "processing", чтобы избежать дублей
  const claimed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) return null;

    const data = snap.data();

    const isEligible =
      data.paymentStatus === "paid" &&
      data.deliveryMode === "auto_api" &&
      data.deliveryStatus === "queued";

    if (!isEligible) {
      return null;
    }

    tx.update(orderRef, {
      deliveryStatus: "processing",
      processingStartedAt: FieldValue.serverTimestamp(),
      errorReason: null,
    });

    return { ...data, orderId: data.orderId || orderId };
  });

  // Если заказ уже обрабатывается, выполнен или не оплачен — выходим
  if (!claimed) return;

  // 2. Отправляем заказ в API поставщика (или мок-режим)
  const result = await sendTopUpToProvider(claimed);

  // 3. Фиксируем итог
  if (result.ok) {
    await orderRef.update({
      deliveryStatus: "delivered",
      providerRef: result.providerRef,
      deliveredAt: FieldValue.serverTimestamp(),
    });
    return;
  }

  await orderRef.update({
    deliveryStatus: "failed",
    errorReason: result.reason || "TOPUP_FAILED",
    failedAt: FieldValue.serverTimestamp(),
  });

  // Возвращаем средства на баланс, если автовыдача не прошла
  await refundOrderBalance(orderRef, claimed);
});
