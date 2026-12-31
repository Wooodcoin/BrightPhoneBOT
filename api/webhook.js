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

    // 2. Успішна оплата Stars -> запис у RTDB + видача оригіналу з Vault
    const msg = update.message;
    if (msg?.successful_payment) {
      const payment = msg.successful_payment;
      const userId = msg.from.id;
      const chatId = msg.chat.id;

      let payloadData = {};
      try {
        payloadData = JSON.parse(payment.invoice_payload || "{}");
      } catch {
        payloadData = { itemId: payment.invoice_payload };
      }

      const itemId = payloadData.itemId || "unknown";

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
        title: item?.title || "",
        amountXtr: payment.total_amount,
        chargeId: payment.telegram_payment_charge_id,
        paidAt: Date.now(),
      };

      if (db) {
        await db.ref(`purchases/${userId}/${itemId}`).set(purchaseRecord);
        await db.ref("stats/purchasesTotal").transaction((v) => (Number(v) || 0) + 1);
        if (itemId !== "unknown") {
          await db
            .ref(`catalog/items/${itemId}/purchasesTotal`)
            .transaction((v) => (Number(v) || 0) + 1);
        }
      } else {
        await fetch(`${DATABASE_URL}/purchases/${userId}/${itemId}.json`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(purchaseRecord),
        });
      }

      const fileId = item?.vaultFileId || payloadData.vaultFileId;
      const vaultMsgId = item?.vaultMessageId || payloadData.vaultMessageId;
      const mediaType = item?.vaultMediaType || payloadData.vaultMediaType || "video";
      const caption = `✅ Оплату отримано! Твій оригінал: ${item?.title || "BrightPhone"}`;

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
            payment.telegram_payment_charge_id,
        });

        await tgApi("sendMessage", {
          chat_id: ADMIN_ID,
          text: `🚨 Не видано файл після оплати!\nUser: ${userId}\nItem: ${itemId}\nCharge: ${payment.telegram_payment_charge_id}`,
        });
      }

      return res.status(200).json({ ok: true });
    }

    // 3. Допомога для адміна: file_id з надісланого медіа
    if (msg && msg.from?.id === ADMIN_ID) {
      const media =
        msg.video ||
        msg.document ||
        (Array.isArray(msg.photo) ? msg.photo[msg.photo.length - 1] : null);

      if (media?.file_id) {
        const kind = msg.video ? "video" : msg.document ? "document" : "photo";
        await tgApi("sendMessage", {
          chat_id: msg.chat.id,
          text: `type: ${kind}\nfile_id:\n<code>${media.file_id}</code>`,
          parse_mode: "HTML",
        });
      }
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("Webhook error:", err);
    return res.status(200).json({ ok: true });
  }
}
