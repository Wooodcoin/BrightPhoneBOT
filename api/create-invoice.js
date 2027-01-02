import crypto from 'crypto';
import admin from 'firebase-admin';

const DATABASE_URL =
  process.env.FIREBASE_DB_URL ||
  'https://brightphonebot-default-rtdb.europe-west1.firebasedatabase.app';
const MAX_AUTH_AGE_SEC = 60 * 60 * 24;

if (!admin.apps.length && process.env.FIREBASE_SERVICE_ACCOUNT) {
  try {
    const rawKey = process.env.FIREBASE_SERVICE_ACCOUNT.trim();
    const jsonStr = rawKey.startsWith('{')
      ? rawKey
      : Buffer.from(rawKey, 'base64').toString('utf8');
    admin.initializeApp({
      credential: admin.credential.cert(JSON.parse(jsonStr)),
      databaseURL: DATABASE_URL,
    });
  } catch (err) {
    console.error('Firebase admin init error in create-invoice:', err);
  }
}

const db = admin.apps.length ? admin.database() : null;

function round2(val) {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyInitData(initData, botToken) {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;

  const authDate = Number(params.get('auth_date') || 0);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!authDate || nowSec - authDate > MAX_AUTH_AGE_SEC) {
    return null;
  }

  params.delete('hash');
  const checkString = Array.from(params.entries())
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calculatedHash = crypto.createHmac('sha256', secretKey).update(checkString).digest('hex');
  if (!timingSafeHexEqual(calculatedHash, hash)) return null;

  const userRaw = params.get('user');
  if (!userRaw) return null;
  try {
    return JSON.parse(userRaw);
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const { initData, itemId, title, kind, useBonus } = req.body || {};
  if (!initData || !botToken || !itemId) {
    return res.status(400).json({ error: 'Missing required fields' });
  }
  if (!db) {
    return res.status(500).json({ error: 'Database not initialized' });
  }

  const tgUser = verifyInitData(initData, botToken);
  if (!tgUser?.id) {
    return res.status(403).json({ error: 'Invalid or expired initData' });
  }

  const userId = String(tgUser.id);
  const safeItemId = String(itemId).slice(0, 40);
  const isCustomService = kind === 'service' || safeItemId.startsWith('svc_');

  try {
    // Беремо ціну з БД, щоб клієнт не міг її підмінити
    const dbPath = isCustomService
      ? `catalog/services/${safeItemId}`
      : `catalog/items/${safeItemId}`;
    const catalogSnap = await db.ref(dbPath).once('value');
    const catalogEntry = catalogSnap.val();

    if (!catalogEntry || !catalogEntry.price) {
      return res.status(404).json({ error: 'Item or service not found in catalog' });
    }

    const fullPrice = Math.max(1, Math.trunc(Number(catalogEntry.price)));
    const orderId = `${isCustomService ? 'ord' : 'wp'}_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const now = Date.now();

    let usedBonus = 0;
    let remainingBonus = null;

    if (!isCustomService && useBonus) {
      const userBonusRef = db.ref(`users/${userId}/refBonus`);
      let desiredBonus = 0;

      await userBonusRef.transaction((current) => {
        const cur = round2(current || 0);
        const usableWhole = Math.max(0, Math.floor(cur));
        desiredBonus = Math.min(fullPrice, usableWhole);
        if (desiredBonus <= 0) {
          remainingBonus = cur;
          return cur;
        }
        remainingBonus = round2(Math.max(0, cur - desiredBonus));
        return remainingBonus;
      });

      usedBonus = desiredBonus;
      if (usedBonus > 0 && remainingBonus !== null) {
        await db.ref(`referrals_balance/${userId}`).set(remainingBonus);
      }
    }

    const starsToPay = Math.max(0, fullPrice - usedBonus);

    if (usedBonus > 0 || starsToPay === 0) {
      await db.ref(`bonus_holds/${orderId}`).set({
        orderId,
        userId,
        itemId: safeItemId,
        kind: isCustomService ? 'service' : 'wallpaper',
        fullPrice,
        usedBonus,
        starsToPay,
        status: starsToPay === 0 ? 'consumed_bonus_only' : 'reserved',
        createdAt: now,
      });
    }

    // Повне покриття бонусом — інвойс у Telegram не створюємо
    if (starsToPay === 0) {
      const orderRecord = {
        orderId,
        userId,
        itemId: safeItemId,
        title: String(catalogEntry.title || title || 'BrightPhone Wallpaper').slice(0, 80),
        amountXtr: 0,
        usedBonus,
        paidWithBonusOnly: true,
        status: 'pending_delivery',
        createdAt: now,
      };

      await db.ref().update({
        [`purchases/${userId}/${orderId}`]: orderRecord,
        'stats/purchasesTotal': admin.database.ServerValue.increment(1),
        [`catalog/items/${safeItemId}/purchasesTotal`]: admin.database.ServerValue.increment(1),
      });

      return res.status(200).json({
        success: true,
        paidWithBonusOnly: true,
        orderId,
        fullPrice,
        usedBonus,
        starsToPay: 0,
      });
    }

    const payloadObj = {
      kind: isCustomService ? 'service' : 'wallpaper',
      itemId: safeItemId,
      orderId,
      userId: tgUser.id,
      usedBonus,
    };
    const payload = JSON.stringify(payloadObj);

    if (Buffer.byteLength(payload, 'utf8') > 128) {
      return res.status(400).json({ error: 'Invoice payload too long' });
    }

    const description = isCustomService
      ? 'Custom photo or wallpaper service from BrightPhone'
      : usedBonus > 0
        ? `Digital wallpaper (${usedBonus} bonus ⭐ applied)`
        : 'Digital wallpaper from BrightPhone';

    const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/createInvoiceLink`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: String(catalogEntry.title || title || (isCustomService ? 'BrightPhone Service' : 'BrightPhone Wallpaper')).slice(0, 32),
        description,
        payload,
        currency: 'XTR',
        prices: [{ label: 'Stars', amount: starsToPay }],
      }),
    });

    const data = await tgRes.json();
    if (!data.ok || !data.result) {
      // Якщо Telegram не створив інвойс — повертаємо зарезервований бонус
      if (usedBonus > 0) {
        const userBonusRef = db.ref(`users/${userId}/refBonus`);
        let restored = 0;
        await userBonusRef.transaction((current) => {
          restored = round2((current || 0) + usedBonus);
          return restored;
        });
        await db.ref().update({
          [`referrals_balance/${userId}`]: restored,
          [`bonus_holds/${orderId}/status`]: 'refunded',
          [`bonus_holds/${orderId}/refundedAt`]: Date.now(),
        });
      }
      return res.status(500).json({ error: data.description || 'Invoice error' });
    }

    return res.status(200).json({
      success: true,
      invoiceLink: data.result,
      orderId,
      kind: payloadObj.kind,
      fullPrice,
      usedBonus,
      starsToPay,
    });
  } catch (err) {
    console.error('create-invoice error:', err);
    return res.status(500).json({ error: 'Failed to create invoice' });
  }
}
