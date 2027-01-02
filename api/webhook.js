import admin from "firebase-admin";

const ADMIN_ID = 6043278492;
const DATABASE_URL =
  process.env.FIREBASE_DB_URL ||
  "https://brightphonebot-default-rtdb.europe-west1.firebasedatabase.app";

if (!admin.apps.length && process.env.FIREBASE_SERVICE_ACCOUNT) {
  const rawKey = process.env.FIREBASE_SERVICE_ACCOUNT.trim();
  const jsonStr = rawKey.startsWith("{")
    ? rawKey
    : Buffer.from(rawKey, "base64").toString("utf8");
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(jsonStr)),
    databaseURL: DATABASE_URL,
  });
}

const db = admin.apps.length ? admin.database() : null;

const SERVICE_TITLES = {
  svc_colorize: "Створення кольору",
  svc_photo_wallpaper: "Шпалери на телефон: міні копія мене",
  svc_photobooth_collage: "Шпалери на телефон: Колаж фотокабінки",
};

function round2(val) {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function extractMedia(msg) {
  if (!msg) return null;
  if (msg.video) return { kind: "video", fileId: msg.video.file_id, field: "video", method: "sendVideo" };
  if (msg.document) return { kind: "document", fileId: msg.document.file_id, field: "document", method: "sendDocument" };
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const best = msg.photo[msg.photo.length - 1];
    return { kind: "photo", fileId: best.file_id, field: "photo", method: "sendPhoto" };
  }
  return null;
}

async function claimPaymentCharge({ chargeId, userId, orderId, itemId, amountXtr }) {
  if (!db || !chargeId) return true;
  const ref = db.ref(`payments_processed/${chargeId}`);
  let claimed = false;

  await ref.transaction((current) => {
    if (current) return current;
    claimed = true;
    return {
      chargeId,
      userId: String(userId),
      orderId,
      itemId,
      amountXtr: Number(amountXtr || 0),
      processedAt: Date.now(),
    };
  });

  return claimed;
}

async function awardReferralBonus({ buyerId, buyerUsername, amountXtr, itemId, orderId, chargeId, isService, tgApi }) {
  if (!db) return null;
  const paidAmount = Number(amountXtr || 0);
  if (paidAmount <= 0) return null;

  const buyerSnap = await db.ref(`users/${buyerId}/referredBy`).once("value");
  const referrerId = buyerSnap.val();
  if (!referrerId || String(referrerId) === String(buyerId)) return null;

  const reward = round2(paidAmount * 0.05);
  if (reward <= 0) return null;

  const refUserRef = db.ref(`users/${referrerId}/refBonus`);
  let newBalance = 0;

  await refUserRef.transaction((current) => {
    const cur = round2(current || 0);
    newBalance = round2(cur + reward);
    return newBalance;
  });

  await db.ref().update({
    [`referrals_balance/${referrerId}`]: newBalance,
    [`referral_earnings/${referrerId}/${chargeId || orderId}`]: {
      fromUserId: String(buyerId),
      fromUsername: buyerUsername,
      itemId,
      orderId,
      isService: Boolean(isService),
      paidStars: paidAmount,
      reward,
      createdAt: Date.now(),
    },
  });

  await tgApi("sendMessage", {
    chat_id: Number(referrerId),
    text:
      `🎁 Реферальний бонус: +${reward.toFixed(2)} ⭐ (5% від покупки ${buyerUsername}).\n` +
      `Поточний баланс: ${newBalance.toFixed(2)} ⭐`,
  });

  return { referrerId: String(referrerId), reward, newBalance };
}

async function finalizeBonusHold({ userId, orderId, fallbackUsedBonus }) {
  if (!db) {
    return { usedBonus: Math.max(0, Math.trunc(Number(fallbackUsedBonus || 0))), remainingBonus: null };
  }

  let usedBonus = 0;
  let wasReserved = false;

  if (orderId) {
    const holdRef = db.ref(`bonus_holds/${orderId}`);
    await holdRef.transaction((hold) => {
      if (!hold) return hold;
      if (String(hold.userId) === String(userId) && hold.status === "reserved") {
        usedBonus = Math.max(0, Math.trunc(Number(hold.usedBonus || 0)));
        wasReserved = true;
        return {
          ...hold,
          status: "consumed",
          consumedAt: Date.now(),
        };
      }
      if (String(hold.userId) === String(userId) && hold.status === "consumed") {
        usedBonus = Math.max(0, Math.trunc(Number(hold.usedBonus || 0)));
      }
      return hold;
    });
  }

  // Fallback лише для старих інвойсів без резерву в bonus_holds
  if (!wasReserved && !usedBonus && fallbackUsedBonus) {
    const desired = Math.max(0, Math.trunc(Number(fallbackUsedBonus || 0)));
    if (desired > 0) {
      const bonusRef = db.ref(`users/${userId}/refBonus`);
      let actualDeducted = 0;
      let remaining = 0;
      await bonusRef.transaction((current) => {
        const cur = round2(current || 0);
        actualDeducted = Math.min(desired, Math.floor(cur));
        remaining = round2(Math.max(0, cur - actualDeducted));
        return remaining;
      });
      await db.ref(`referrals_balance/${userId}`).set(remaining);
      usedBonus = actualDeducted;
    }
  }

  const curSnap = await db.ref(`users/${userId}/refBonus`).once("value");
  const remainingBonus = round2(curSnap.val() || 0);
  return { usedBonus, remainingBonus };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(200).send("OK");
  }

  const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN;
  const VAULT_CHAT_ID = process.env.VAULT_CHAT_ID;

  if (!BOT_TOKEN) {
    return res.status(500).json({ error: "TELEGRAM_BOT_TOKEN or BOT_TOKEN is missing" });
  }

  const update = req.body || {};

  const tgApi = async (method, payload) => {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return r.json();
  };

  try {
    // 1. Підтвердження перед оплатою (обов'язково для Stars)
    if (update.pre_checkout_query) {
      await tgApi("answerPreCheckoutQuery", {
        pre_checkout_query_id: update.pre_checkout_query.id,
        ok: true,
      });
      return res.status(200).json({ ok: true });
    }

    const msg = update.message;

    // 2. Успішна оплата Stars -> ідемпотентність + рефералка + видача або запуск замовлення
    if (msg?.successful_payment && msg.from?.id && msg.chat?.id) {
      const payment = msg.successful_payment;
      const userId = msg.from.id;
      const username = msg.from.username ? `@${msg.from.username}` : "без нікнейму";
      const chatId = msg.chat.id;
      const chargeId = payment.telegram_payment_charge_id;

      let payloadData = {};
      try {
        payloadData = JSON.parse(payment.invoice_payload || "{}");
      } catch {
        payloadData = { itemId: payment.invoice_payload };
      }

      const itemId = payloadData.itemId || "unknown";
      const orderId = payloadData.orderId || `ord_${Date.now()}`;
      const isService =
        payloadData.kind === "service" || String(itemId).startsWith("svc_");

      const claimed = await claimPaymentCharge({
        chargeId,
        userId,
        orderId,
        itemId,
        amountXtr: payment.total_amount,
      });

      if (!claimed) {
        return res.status(200).json({ ok: true, duplicate: true });
      }

      // Нарахування 5% рефереру з будь-якої оплати (включно з послугами)
      await awardReferralBonus({
        buyerId: userId,
        buyerUsername: username,
        amountXtr: payment.total_amount,
        itemId,
        orderId,
        chargeId,
        isService,
        tgApi,
      });

      if (isService) {
        const serviceTitle = SERVICE_TITLES[itemId] || itemId;
        const orderRecord = {
          orderId,
          userId,
          username,
          serviceId: itemId,
          serviceTitle,
          amountXtr: payment.total_amount,
          usedBonus: 0,
          chargeId,
          status: "paid_awaiting_photo",
          paidAt: Date.now(),
        };

        if (db) {
          const updates = {
            [`orders/${orderId}`]: orderRecord,
            [`user_orders/${userId}/${orderId}`]: orderRecord,
            "stats/ordersTotal": admin.database.ServerValue.increment(1),
            [`users/${userId}/purchasesTotal`]: admin.database.ServerValue.increment(1),
          };
          if (itemId !== "unknown") {
            updates[`catalog/services/${itemId}/purchasesTotal`] = admin.database.ServerValue.increment(1);
          }
          await db.ref().update(updates);
        }

        await tgApi("sendMessage", {
          chat_id: chatId,
          text:
            `✅ Оплату послуги «${serviceTitle}» (${payment.total_amount} ⭐) отримано!\n` +
            `Номер замовлення: <code>${orderId}</code>\n\n` +
            `Тепер надішли сюди фото (якщо ще не надіслав) і короткий коментар/побажання.`,
          parse_mode: "HTML",
        });

        await tgApi("sendMessage", {
          chat_id: ADMIN_ID,
          text:
            `🎨 <b>Нове оплачене замовлення!</b>\n` +
            `Послуга: ${serviceTitle} (<code>${itemId}</code>)\n` +
            `Замовлення: <code>${orderId}</code>\n` +
            `Клієнт: ${username} (<code>${userId}</code>)\n` +
            `Сума: ${payment.total_amount} ⭐ (бонус не застосовується)\n` +
            `Charge: <code>${chargeId}</code>\n\n` +
            `Відправка результату: надішли фото/файл з підписом <code>/send ${userId} Готово!</code>`,
          parse_mode: "HTML",
        });

        return res.status(200).json({ ok: true });
      }

      // Фіксуємо списання зарезервованого реферального бонусу для шпалер
      const { usedBonus, remainingBonus } = await finalizeBonusHold({
        userId,
        orderId,
        fallbackUsedBonus: payloadData.usedBonus,
      });

      // Звичайна шпалера з каталогу
      let item = null;
      if (db && itemId !== "unknown") {
        const snap = await db.ref(`catalog/items/${itemId}`).once("value");
        item = snap.val();
      } else if (itemId !== "unknown") {
        const itemRes = await fetch(`${DATABASE_URL}/catalog/items/${itemId}.json`);
        if (itemRes.ok) item = await itemRes.json();
      }

      const purchaseRecord = {
        userId,
        itemId,
        orderId,
        title: item?.title || "",
        amountXtr: payment.total_amount,
        usedBonus,
        chargeId,
        paidAt: Date.now(),
      };

      if (db) {
        const updates = {
          [`purchases/${userId}/${orderId}`]: purchaseRecord,
          "stats/purchasesTotal": admin.database.ServerValue.increment(1),
          [`users/${userId}/purchasesTotal`]: admin.database.ServerValue.increment(1),
        };
        if (itemId !== "unknown") {
          updates[`catalog/items/${itemId}/purchasesTotal`] = admin.database.ServerValue.increment(1);
        }
        await db.ref().update(updates);
      } else {
        await fetch(`${DATABASE_URL}/purchases/${userId}/${orderId}.json`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(purchaseRecord),
        });
      }

      if (usedBonus > 0) {
        const remText = remainingBonus !== null ? `${remainingBonus.toFixed(2)} ⭐` : "невідомо";
        await tgApi("sendMessage", {
          chat_id: ADMIN_ID,
          text:
            `💫 <b>Використано реферальний бонус при оплаті!</b>\n` +
            `Клієнт: ${username} (<code>${userId}</code>)\n` +
            `Товар: ${item?.title || itemId} (<code>${itemId}</code>)\n` +
            `Списано з бонусу: <b>${usedBonus} ⭐</b>\n` +
            `Оплачено в Stars: <b>${payment.total_amount} ⭐</b>\n` +
            `Залишок бонусу клієнта: ${remText}`,
          parse_mode: "HTML",
        });
      }

      const fileId = item?.vaultFileId || payloadData.vaultFileId;
      const vaultMsgId = item?.vaultMessageId || payloadData.vaultMessageId;
      const mediaType = item?.vaultMediaType || payloadData.vaultMediaType || "video";
      const caption =
        usedBonus > 0
          ? `✅ Оплату отримано (${payment.total_amount} ⭐ + ${usedBonus} бонусних ⭐)! Твій оригінал: ${item?.title || "BrightPhone"}`
          : `✅ Оплату отримано! Твій оригінал: ${item?.title || "BrightPhone"}`;

      let delivered = false;

      if (fileId) {
        const method =
          mediaType === "document"
            ? "sendDocument"
            : mediaType === "photo"
            ? "sendPhoto"
            : "sendVideo";
        const field =
          mediaType === "document"
            ? "document"
            : mediaType === "photo"
            ? "photo"
            : "video";

        const sendRes = await tgApi(method, {
          chat_id: chatId,
          [field]: fileId,
          caption,
        });
        delivered = Boolean(sendRes.ok);
      } else if (VAULT_CHAT_ID && vaultMsgId) {
        const copyRes = await tgApi("copyMessage", {
          chat_id: chatId,
          from_chat_id: VAULT_CHAT_ID,
          message_id: Number(vaultMsgId),
          caption,
        });
        delivered = Boolean(copyRes.ok);
      }

      if (!delivered) {
        await tgApi("sendMessage", {
          chat_id: chatId,
          text:
            "⚠️ Оплату зараховано, але файл ще не прив'язаний до картки. Напиши в підтримку та вкажи ID транзакції: " +
            chargeId,
        });

        await tgApi("sendMessage", {
          chat_id: ADMIN_ID,
          text: `🚨 Не видано файл після оплати!\nUser: ${userId}\nItem: ${itemId}\nCharge: ${chargeId}`,
        });
      }

      return res.status(200).json({ ok: true });
    }

    // 3. Адмінські дії: /send <userId> [підпис] або показ file_id
    if (msg && msg.from?.id === ADMIN_ID) {
      const text = String(msg.text || msg.caption || "").trim();
      const media = extractMedia(msg);

      const sendMatch = text.match(/^\/send\s+(\d+)(?:\s+([\s\S]*))?$/i);
      if (sendMatch) {
        const targetUserId = Number(sendMatch[1]);
        const customCaption = (sendMatch[2] || "").trim() || "✅ Ваше замовлення готове! Ось оброблений файл від BrightPhone.";

        const replyMedia = extractMedia(msg.reply_to_message);
        const payloadMedia = media || replyMedia;

        if (!payloadMedia) {
          await tgApi("sendMessage", {
            chat_id: msg.chat.id,
            text: "⚠️ Прикріпи фото/документ/відео до <code>/send userId</code> або зроби реплай на медіа.",
            parse_mode: "HTML",
          });
          return res.status(200).json({ ok: true });
        }

        const sendRes = await tgApi(payloadMedia.method, {
          chat_id: targetUserId,
          [payloadMedia.field]: payloadMedia.fileId,
          caption: customCaption,
        });

        if (sendRes.ok) {
          if (db) {
            await db.ref(`service_deliveries/${targetUserId}`).push({
              kind: payloadMedia.kind,
              fileId: payloadMedia.fileId,
              caption: customCaption,
              sentAt: Date.now(),
            });

            const ordersSnap = await db.ref(`user_orders/${targetUserId}`).once("value");
            const ordersVal = ordersSnap.val() || {};
            const pendingOrder = Object.values(ordersVal)
              .filter((o) => o && o.status === "paid_awaiting_photo")
              .sort((a, b) => Number(b.paidAt || 0) - Number(a.paidAt || 0))[0];

            if (pendingOrder?.orderId) {
              await db.ref().update({
                [`orders/${pendingOrder.orderId}/status`]: "delivered",
                [`user_orders/${targetUserId}/${pendingOrder.orderId}/status`]: "delivered",
              });
            }
          }

          await tgApi("sendMessage", {
            chat_id: msg.chat.id,
            text: `✅ Відправлено клієнту <code>${targetUserId}</code>.`,
            parse_mode: "HTML",
          });
        } else {
          await tgApi("sendMessage", {
            chat_id: msg.chat.id,
            text: `❌ Не вдалося відправити клієнту <code>${targetUserId}</code>: ${sendRes.description || "error"}`,
            parse_mode: "HTML",
          });
        }
        return res.status(200).json({ ok: true });
      }

      if (media?.fileId) {
        await tgApi("sendMessage", {
          chat_id: msg.chat.id,
          text: `type: ${media.kind}\nfile_id:\n<code>${media.fileId}</code>`,
          parse_mode: "HTML",
        });
      }
      return res.status(200).json({ ok: true });
    }

    // 4. Матеріали від користувача для послуг (фото / документ / відео)
    if (msg && msg.from?.id && msg.from.id !== ADMIN_ID) {
      const userId = msg.from.id;
      const username = msg.from.username ? `@${msg.from.username}` : "без нікнейму";
      const media = extractMedia(msg);

      if (media?.fileId) {
        if (db) {
          await db.ref(`service_submissions/${userId}`).push({
            userId,
            username,
            kind: media.kind,
            fileId: media.fileId,
            caption: msg.caption || "",
            receivedAt: Date.now(),
          });
        }

        await tgApi("forwardMessage", {
          chat_id: ADMIN_ID,
          from_chat_id: msg.chat.id,
          message_id: msg.message_id,
        });

        await tgApi("sendMessage", {
          chat_id: ADMIN_ID,
          text:
            `📩 Фото/файл для замовлення від ${username} (<code>${userId}</code>)\n` +
            `Тип: ${media.kind}` +
            (msg.caption ? `\nКоментар: ${msg.caption}` : "") +
            `\nВідповідь: <code>/send ${userId} Готово!</code>`,
          parse_mode: "HTML",
        });

        await tgApi("sendMessage", {
          chat_id: msg.chat.id,
          text: "✅ Матеріал отримано! Передав розробнику.",
        });
      }
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("Webhook error:", err);
    return res.status(200).json({ ok: true });
  }
}
