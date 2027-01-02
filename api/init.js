import admin from 'firebase-admin';
import crypto from 'crypto';

const ADMIN_ID = '6043278492';
const DATABASE_URL =
  process.env.FIREBASE_DB_URL ||
  'https://brightphonebot-default-rtdb.europe-west1.firebasedatabase.app';
const MAX_AUTH_AGE_SEC = 60 * 60 * 24;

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

const db = admin.apps.length ? admin.database() : null;

function round2(val) {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function parseRefId(startParam) {
  if (!startParam || typeof startParam !== 'string') return null;
  const match = startParam.trim().match(/^ref_(\d+)$/);
  return match ? match[1] : null;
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

  const startParam = params.get('start_param') || '';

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
    const user = JSON.parse(userRaw);
    return { user, startParam };
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { initData, startParam: bodyStartParam } = req.body || {};
  const botToken = process.env.TELEGRAM_BOT_TOKEN;

  if (!initData) {
    return res.status(400).json({ error: 'Missing initData' });
  }
  if (!botToken) {
    return res.status(500).json({ error: 'Server missing TELEGRAM_BOT_TOKEN' });
  }
  if (!db) {
    return res.status(500).json({ error: 'Database not initialized' });
  }

  const verified = verifyInitData(initData, botToken);
  const tgUser = verified?.user;
  if (!tgUser || !tgUser.id) {
    return res.status(403).json({ error: 'Invalid or expired initData' });
  }

  const userId = String(tgUser.id);
  const isAdmin = userId === ADMIN_ID;
  const now = Date.now();
  const refCandidate = parseRefId(bodyStartParam || verified?.startParam || '');
  const username = tgUser.username ? String(tgUser.username).slice(0, 64) : '';
  const firstName = tgUser.first_name ? String(tgUser.first_name).slice(0, 64) : '';

  try {
    const userRef = db.ref(`users/${userId}`);
    const userSnap = await userRef.once('value');
    const existingUser = userSnap.val() || {};
    let isNewUser = false;
    let referredBy = existingUser.referredBy ? String(existingUser.referredBy) : null;

    if (!userSnap.exists()) {
      const uniqueRef = db.ref(`stats/unique_users/${userId}`);
      let claimedUnique = false;
      await uniqueRef.transaction((cur) => {
        if (cur === true) return cur;
        claimedUnique = true;
        return true;
      });

      isNewUser = claimedUnique;
      const updates = {
        [`users/${userId}`]: {
          id: userId,
          username,
          firstName,
          role: isAdmin ? 'admin' : 'user',
          firstSeen: now,
          lastSeen: now,
          purchasesTotal: 0,
          refBonus: 0,
          referredBy: null,
        },
        [`referrals_balance/${userId}`]: 0,
      };
      if (claimedUnique) {
        updates['stats/global/total_users'] = admin.database.ServerValue.increment(1);
      }
      await db.ref().update(updates);
    } else {
      const legacyBalSnap = await db.ref(`referrals_balance/${userId}`).once('value');
      const rawBonus =
        existingUser.refBonus !== undefined
          ? existingUser.refBonus
          : (legacyBalSnap.val() ?? 0);
      const syncedBonus = round2(rawBonus);

      await db.ref().update({
        [`users/${userId}/lastSeen`]: now,
        [`users/${userId}/role`]: isAdmin ? 'admin' : (existingUser.role || 'user'),
        [`users/${userId}/username`]: username,
        [`users/${userId}/firstName`]: firstName,
        [`users/${userId}/refBonus`]: syncedBonus,
        [`referrals_balance/${userId}`]: syncedBonus,
      });
    }

    // Прив'язуємо реферала лише один раз і без саморефералу
    if (!referredBy && refCandidate && refCandidate !== userId) {
      const refUserSnap = await db.ref(`users/${refCandidate}`).once('value');
      if (refUserSnap.exists()) {
        referredBy = refCandidate;
        await db.ref().update({
          [`users/${userId}/referredBy`]: referredBy,
          [`users/${userId}/referredAt`]: now,
          [`referrals/${refCandidate}/${userId}`]: {
            userId,
            joinedAt: now,
          },
        });
      }
    }

    const finalUserSnap = await userRef.once('value');
    const finalUser = finalUserSnap.val() || {};
    const balance = round2(finalUser.refBonus ?? 0);
    const usable = Math.max(0, Math.floor(balance));

    const refListSnap = await db.ref(`referrals/${userId}`).once('value');
    const invitedCount = refListSnap.exists() ? Object.keys(refListSnap.val() || {}).length : 0;

    const [totalUsersSnap, pagesSnap, categoriesSnap, itemsSnap, servicesSnap] = await Promise.all([
      db.ref('stats/global/total_users').once('value'),
      db.ref('catalog/pages').once('value'),
      db.ref('catalog/categories').once('value'),
      db.ref('catalog/items').once('value'),
      db.ref('catalog/services').once('value'),
    ]);

    return res.status(200).json({
      success: true,
      userId,
      role: isAdmin ? 'admin' : 'user',
      isNewUser,
      referral: {
        balance,
        usable,
        invitedCount,
        referredBy,
      },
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
