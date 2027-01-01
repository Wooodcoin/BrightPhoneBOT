import admin from 'firebase-admin';
import crypto from 'crypto';

const ADMIN_ID = '6043278492';
const DATABASE_URL = 'https://brightphonebot-default-rtdb.europe-west1.firebasedatabase.app';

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

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const { initData, action, payload } = req.body || {};

  if (!initData || !botToken) {
    return res.status(400).json({ error: 'Missing initData or token' });
  }

  const tgUser = verifyInitData(initData, botToken);
  if (!tgUser || String(tgUser.id) !== ADMIN_ID) {
    return res.status(403).json({ error: 'Admin access required' });
  }

  try {
    switch (action) {
      case 'addCategory': {
        const { page, name } = payload || {};
        if (!page || !name) return res.status(400).json({ error: 'Missing page or name' });
        const ref = db.ref(`catalog/categories/${page}`);
        const snap = await ref.once('value');
        const list = Array.isArray(snap.val()) ? snap.val() : Object.values(snap.val() || {});
        if (!list.includes(name)) list.push(name);
        await ref.set(list);
        return res.status(200).json({ success: true, categories: list });
      }

      case 'renameCategory': {
        const { page, oldName, newName } = payload || {};
        if (!page || !oldName || !newName) return res.status(400).json({ error: 'Invalid params' });

        const catRef = db.ref(`catalog/categories/${page}`);
        const snap = await catRef.once('value');
        const list = Array.isArray(snap.val()) ? snap.val() : Object.values(snap.val() || {});
        const updated = list.map(c => (c === oldName ? newName : c));
        await catRef.set(updated);

        const itemsSnap = await db.ref('catalog/items').once('value');
        const items = itemsSnap.val() || {};
        for (const [id, item] of Object.entries(items)) {
          if (item.page === page && item.category === oldName) {
            await db.ref(`catalog/items/${id}/category`).set(newName);
          }
        }
        return res.status(200).json({ success: true });
      }

      case 'deleteCategory': {
        const { page, name } = payload || {};
        if (!page || !name) return res.status(400).json({ error: 'Invalid params' });

        const catRef = db.ref(`catalog/categories/${page}`);
        const snap = await catRef.once('value');
        const list = Array.isArray(snap.val()) ? snap.val() : Object.values(snap.val() || {});
        const updated = list.filter(c => c !== name);
        await catRef.set(updated);
        return res.status(200).json({ success: true });
      }

      case 'upsertService': {
        const svc = payload || {};
        const id = String(svc.id || '').trim();
        if (!id) return res.status(400).json({ error: 'Missing service id' });

        const record = {
          id,
          price: Math.max(1, Number(svc.price || 1)),
          beforeUrl: String(svc.beforeUrl || '').trim(),
          afterUrl: String(svc.afterUrl || '').trim(),
          updatedAt: Date.now(),
        };

        await db.ref(`catalog/services/${id}`).update(record);
        return res.status(200).json({ success: true, service: record });
      }

      case 'upsertItem': {
        const item = payload || {};
        const id = item.id || `item_${Date.now()}`;
        const page = item.page || 'image';

        // Якщо редагують послугу з розділу "Замовлення" — зберігаємо її окремо в catalog/services
        if (page === 'custom') {
          const serviceRecord = {
            id,
            price: Math.max(1, Number(item.price || 1)),
            beforeUrl: String(item.beforeUrl ?? item.previewUrl ?? '').trim(),
            afterUrl: String(item.afterUrl ?? item.vaultMessageLink ?? '').trim(),
            updatedAt: Date.now(),
          };
          await db.ref(`catalog/services/${id}`).update(serviceRecord);
          return res.status(200).json({ success: true, service: serviceRecord });
        }

        const previewVideoUrl = String(item.previewVideoUrl || '').trim();
        const vaultFileId = String(item.vaultFileId || '').trim();

        const record = {
          id,
          title: String(item.title || '').trim(),
          page,
          category: String(item.category || '').trim(),
          price: Math.max(1, Number(item.price || 1)),
          badge: item.badge || (page === 'live' ? 'LIVE' : 'IMAGE'),
          previewUrl: String(item.previewUrl || '').trim(),
          previewVideoUrl,
          vaultMessageLink: String(item.vaultMessageLink || '').trim(),
          vaultFileId,
          vaultMediaType: item.vaultMediaType || (page === 'live' || previewVideoUrl ? 'video' : 'photo'),
          updatedAt: Date.now(),
        };

        if (!record.title || !record.category) {
          return res.status(400).json({ error: 'Title and category required' });
        }

        await db.ref(`catalog/items/${id}`).update(record);
        return res.status(200).json({ success: true, item: record });
      }

      case 'deleteItem': {
        const { id } = payload || {};
        if (!id) return res.status(400).json({ error: 'Missing id' });
        await db.ref(`catalog/items/${id}`).remove();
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
