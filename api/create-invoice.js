import crypto from 'crypto';
import admin from 'firebase-admin';

const DATABASE_URL =
  process.env.FIREBASE_DB_URL ||
  'https://brightphonebot-default-rtdb.europe-west1.firebasedatabase.app';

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

function verifyInitData(initData, botToken) {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;

  params.delete('hash');
  const checkString = Array.from(params.entries())
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calculatedHash = crypto.createHmac('sha256', secretKey).update(checkString).digest('hex');
  if (calculatedHash !== hash) return null;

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
  const { initData, itemId, title, price, kind, useBonus } = req.body || {};
  if (!initData || !botToken || !itemId) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  const tgUser = verifyInitData(initData, botToken);
  if (!tgUser?.id) {
    return res.status(401).json({ error: 'Invalid initData' });
  }

  const userId = String(tgUser.id);
  const isCustomService = kind === 'service' || String(itemId).startsWith('svc_');
  const fullPrice = Math.max(1, Math.trunc(Number(price || 1)));

  let availableBonus = 0;
  if (!isCustomService && useBonus && db) {
    const userSnap = await db.ref(`users/${userId}/refBonus`).once('value');
    const legacySnap = await db.ref(`referrals_balance/${userId}`).once('value');
    const rawBonus = userSnap.exists() ? userSnap.val() : (legacySnap.val() ?? 0);
    availableBonus = round2(rawBonus);
  }

  const usableWholeBonus = !isCustomService && useBonus
    ? Math.max(0, Math.floor(availableBonus))
    : 0;

  const usedBonus = Math.min(fullPrice, usableWholeBonus);
  const starsToPay = Math.max(0, fullPrice - usedBonus);

  const orderId = `${isCustomService ? 'ord' : 'wp'}_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;

  if (db) {
    await db.ref(`bonus_holds/${orderId}`).set({
      orderId,
      userId,
      itemId: String(itemId).slice(0, 40),
      kind: isCustomService ? 'service' : 'wallpaper',
      fullPrice,
      usedBonus,
      starsToPay,
      status: 'reserved',
      createdAt: Date.now(),
    });
  }

  // Якщо бонус повністю покриває вартість шпалери — інвойс у Telegram не створюємо
  if (starsToPay === 0) {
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
    itemId: String(itemId).slice(0, 40),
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
      title: String(title || (isCustomService ? 'BrightPhone Service' : 'BrightPhone Wallpaper')).slice(0, 32),
      description,
      payload,
      currency: 'XTR',
      prices: [{ label: 'Stars', amount: starsToPay }],
    }),
  });

  const data = await tgRes.json();
  if (!data.ok || !data.result) {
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
}
