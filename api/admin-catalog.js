import admin from 'firebase-admin';
import crypto from 'crypto';

const ADMIN_ID = '6043278492';
const DATABASE_URL =
  process.env.FIREBASE_DB_URL ||
  'https://brightphonebot-default-rtdb.europe-west1.firebasedatabase.app';
const MAX_AUTH_AGE_SEC = 60 * 60 * 24;

if (!admin.apps.length) {
  const rawKey = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (rawKey) {
    const jsonStr = rawKey.trim().startsWith('{')
      ? rawKey
      : Buffer.from(rawKey.trim(), 'base64').toString('utf8');
    admin.initializeApp({
      credential: admin.credential.cert(JSON.parse(jsonStr)),
      databaseURL: DATABASE_URL,
    });
  }
}

const db = admin.apps.length ? admin.database() : null;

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

function sanitizeMediaUrl(raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  if (val.startsWith('https://') || val.startsWith('http://')) return val;
  if (val.startsWith('./') || val.startsWith('/')) return val;
  return '';
}

function sanitizeId(raw, prefix = 'item') {
  const clean = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 40);
  return clean || `${prefix}_${Date.now().toString(36)}`;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const { initData, action, payload } = req.body || {};

  if (!initData || !botToken) {
    return res.status(400).json({ error: 'Missing initData or token' });
  }
  if (!db) {
    return res.status(500).json({ error: 'Database not initialized' });
  }

  const tgUser = verifyInitData(initData, botToken);
  if (!tgUser || String(tgUser.id) !== ADMIN_ID) {
    return res.status(403).json({ error: 'Admin access required' });
  }

  try {
    switch (action) {
      case 'addCategory': {
        const { page, name } = payload || {};
        const cleanName = String(name || '').trim().slice(0, 40);
        if (!page || !cleanName) return res.status(400).json({ error: 'Missing page or name' });

        const ref = db.ref(`catalog/categories/${page}`);
        const snap = await ref.once('value');
        const list = Array.isArray(snap.val()) ? snap.val() : Object.values(snap.val() || {});
        if (!list.includes(cleanName)) list.push(cleanName);
        await ref.set(list);
        return res.status(200).json({ success: true, categories: list });
      }

      case 'renameCategory': {
        const { page, oldName, newName } = payload || {};
        const cleanNew = String(newName || '').trim().slice(0, 40);
        if (!page || !oldName || !cleanNew) return res.status(400).json({ error: 'Invalid params' });

        const catRef = db.ref(`catalog/categories/${page}`);
        const snap = await catRef.once('value');
        const list = Array.isArray(snap.val()) ? snap.val() : Object.values(snap.val() || {});
        const updated = list.map((c) => (c === oldName ? cleanNew : c));

        const itemsSnap = await db.ref('catalog/items').once('value');
        const items = itemsSnap.val() || {};
        const updates = {
          [`catalog/categories/${page}`]: updated,
        };

        for (const [id, item] of Object.entries(items)) {
          if (item && item.page === page && item.category === oldName) {
            updates[`catalog/items/${id}/category`] = cleanNew;
          }
        }

        await db.ref().update(updates);
        return res.status(200).json({ success: true });
      }

      case 'deleteCategory': {
        const { page, name } = payload || {};
        if (!page || !name) return res.status(400).json({ error: 'Invalid params' });

        const catRef = db.ref(`catalog/categories/${page}`);
        const snap = await catRef.once('value');
        const list = Array.isArray(snap.val()) ? snap.val() : Object.values(snap.val() || {});
        const updated = list.filter((c) => c !== name);
        await catRef.set(updated);
        return res.status(200).json({ success: true });
      }

      case 'upsertService': {
        const svc = payload || {};
        const id = sanitizeId(svc.id, 'svc');
        if (!svc.id) return res.status(400).json({ error: 'Missing service id' });

        const record = {
          id,
          price: Math.max(1, Math.min(2500, Math.trunc(Number(svc.price || 1)))),
          beforeUrl: sanitizeMediaUrl(svc.beforeUrl),
          afterUrl: sanitizeMediaUrl(svc.afterUrl),
          updatedAt: Date.now(),
        };

        await db.ref(`catalog/services/${id}`).update(record);
        return res.status(200).json({ success: true, service: record });
      }

      case 'upsertItem': {
        const item = payload || {};
        const isNew = !item.id;
        const id = sanitizeId(item.id, 'item');
        const page = item.page === 'live' || item.page === 'custom' ? item.page : 'image';
        const now = Date.now();

        if (page === 'custom') {
          const serviceRecord = {
            id,
            price: Math.max(1, Math.min(2500, Math.trunc(Number(item.price || 1)))),
            beforeUrl: sanitizeMediaUrl(item.beforeUrl ?? item.previewUrl),
            afterUrl: sanitizeMediaUrl(item.afterUrl ?? item.vaultMessageLink),
            updatedAt: now,
          };
          await db.ref(`catalog/services/${id}`).update(serviceRecord);
          return res.status(200).json({ success: true, service: serviceRecord });
        }

        const previewVideoUrl = sanitizeMediaUrl(item.previewVideoUrl);
        const vaultFileId = String(item.vaultFileId || '').trim().slice(0, 200);

        const record = {
          id,
          title: String(item.title || '').trim().slice(0, 80),
          page,
          category: String(item.category || '').trim().slice(0, 40),
          price: Math.max(1, Math.min(2500, Math.trunc(Number(item.price || 1)))),
          badge: item.badge === 'LIVE' || page === 'live' ? 'LIVE' : 'IMAGE',
          previewUrl: sanitizeMediaUrl(item.previewUrl),
          previewVideoUrl,
          vaultMessageLink: sanitizeMediaUrl(item.vaultMessageLink),
          vaultFileId,
          vaultMediaType:
            item.vaultMediaType === 'document' || item.vaultMediaType === 'photo' || item.vaultMediaType === 'video'
              ? item.vaultMediaType
              : (page === 'live' || previewVideoUrl ? 'video' : 'photo'),
          updatedAt: now,
        };

        if (!record.title || !record.category) {
          return res.status(400).json({ error: 'Title and category required' });
        }

        if (isNew) {
          record.createdAt = now;
          record.purchasesTotal = 0;
        }

        await db.ref(`catalog/items/${id}`).update(record);
        return res.status(200).json({ success: true, item: record });
      }

      case 'deleteItem': {
        const { id } = payload || {};
        const cleanId = sanitizeId(id, '');
        if (!cleanId) return res.status(400).json({ error: 'Missing id' });
        await db.ref(`catalog/items/${cleanId}`).remove();
        return res.status(200).json({ success: true });
      }

      default:
        return res.status(400).json({ error: 'Unknown action' });
    }
  } catch (err) {
    console.error('admin-catalog error:', err);
    return res.status(500).json({ error: 'Database error' });
  }
}
