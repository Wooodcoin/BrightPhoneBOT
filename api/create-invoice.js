import crypto from 'crypto';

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
  const { initData, itemId, title, price, kind } = req.body || {};
  if (!initData || !botToken || !itemId) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  const tgUser = verifyInitData(initData, botToken);
  if (!tgUser?.id) {
    return res.status(401).json({ error: 'Invalid initData' });
  }

  const isCustomService = kind === 'service' || String(itemId).startsWith('svc_');
  const stars = Math.max(1, Math.trunc(Number(price || 1)));
  const orderId = `${isCustomService ? 'ord' : 'wp'}_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;

  const payloadObj = {
    kind: isCustomService ? 'service' : 'wallpaper',
    itemId: String(itemId).slice(0, 40),
    orderId,
    userId: tgUser.id,
  };
  const payload = JSON.stringify(payloadObj);

  if (Buffer.byteLength(payload, 'utf8') > 128) {
    return res.status(400).json({ error: 'Invoice payload too long' });
  }

  const description = isCustomService
    ? 'Custom photo or wallpaper service from BrightPhone'
    : 'Digital wallpaper from BrightPhone';

  const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/createInvoiceLink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: String(title || (isCustomService ? 'BrightPhone Service' : 'BrightPhone Wallpaper')).slice(0, 32),
      description,
      payload,
      currency: 'XTR',
      prices: [{ label: 'Stars', amount: stars }],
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
  });
}
