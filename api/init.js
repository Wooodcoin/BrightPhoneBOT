import admin from 'firebase-admin';
import crypto from 'crypto';

const ADMIN_ID = '6043278492';
const DATABASE_URL = 'https://brightphonebot-default-rtdb.europe-west1.firebasedatabase.app';

if (!admin.apps.length) {
  try {
    const rawKey = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!rawKey) {
      console.error('Missing FIREBASE_SERVICE_ACCOUNT');
    } else {
      const jsonStr = rawKey.trim().startsWith('{')
        ? rawKey
        : Buffer.from(rawKey.trim(), 'base64').toString('utf8');
      const serviceAccount = JSON.parse(jsonStr);

      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: DATABASE_URL,
      });
    }
  } catch (err) {
    console.error('Firebase admin init error:', err);
  }
}

const db = admin.database();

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

  const { initData } = req.body || {};
  const botToken = process.env.TELEGRAM_BOT_TOKEN;

  if (!initData) {
    return res.status(400).json({ error: 'Missing initData' });
  }
  if (!botToken) {
    return res.status(500).json({ error: 'Server missing TELEGRAM_BOT_TOKEN' });
  }

  const tgUser = verifyInitData(initData, botToken);
  if (!tgUser || !tgUser.id) {
    return res.status(403).json({ error: 'Invalid initData' });
  }

  const userId = String(tgUser.id);
  const isAdmin = userId === ADMIN_ID;
  const now = Date.now();

  try {
    const userRef = db.ref(`users/${userId}`);
    const userSnap = await userRef.once('value');
    let isNewUser = false;

    if (!userSnap.exists()) {
      isNewUser = true;
      await userRef.set({
        id: userId,
        role: isAdmin ? 'admin' : 'user',
        firstSeen: now,
        lastSeen: now,
        purchasesTotal: 0,
      });

      await db.ref(`stats/unique_users/${userId}`).set(true);
      await db.ref('stats/global/total_users').set(admin.database.ServerValue.increment(1));
    } else {
      await userRef.update({
        lastSeen: now,
        role: isAdmin ? 'admin' : (userSnap.val()?.role || 'user'),
      });
    }

    const totalUsersSnap = await db.ref('stats/global/total_users').once('value');
    const pagesSnap = await db.ref('catalog/pages').once('value');
    const categoriesSnap = await db.ref('catalog/categories').once('value');
    const itemsSnap = await db.ref('catalog/items').once('value');
    const servicesSnap = await db.ref('catalog/services').once('value');

    return res.status(200).json({
      success: true,
      userId,
      role: isAdmin ? 'admin' : 'user',
      isNewUser,
      stats: {
        totalUsers: Number(totalUsersSnap.val() || 0),
      },
      catalog: {
        pages: pagesSnap.val() || {},
        categories: categoriesSnap.val() || {},
        items: itemsSnap.val() || {},
        services: servicesSnap.val() || {},
      },
    });
  } catch (err) {
    console.error('init error:', err);
    return res.status(500).json({ error: 'Database error' });
  }
}
