const PAYPAL_API_BASE = process.env.PAYPAL_API_BASE || 'https://api-m.sandbox.paypal.com';
const PROFILE_PREFIX = 'retzef:profile:';
const COIN_PACKAGES = Object.freeze({
  'מטבע אחד': { coins: 1, price: 0.05 },
  '10 מטבעות': { coins: 10, price: 0.50 },
  '100 מטבעות': { coins: 100, price: 5.00 },
  '1,000 מטבעות': { coins: 1000, price: 50.00 },
});

function cookie(req, name) {
  const raw = req.headers.cookie || '';
  const hit = raw.split(';').map(x => x.trim()).find(x => x.startsWith(`${name}=`));
  if (!hit) return '';
  try { return decodeURIComponent(hit.slice(name.length + 1)).trim().toLowerCase(); } catch (_) { return ''; }
}

function redisConfig() {
  return {
    url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
  };
}

async function redis(command, ...args) {
  const { url, token } = redisConfig();
  if (!url || !token) throw new Error('storage_not_configured');
  const response = await fetch(`${url}/${command}/${args.map(encodeURIComponent).join('/')}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error || 'storage_error');
  return data.result;
}

async function getAccessToken() {
  const auth = Buffer.from(
    `${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`
  ).toString('base64');
  const res = await fetch(`${PAYPAL_API_BASE}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  const data = await res.json();
  if (!data.access_token) throw new Error('Failed to get PayPal access token');
  return data.access_token;
}

function capturedAmount(data) {
  const capture = data?.purchase_units?.[0]?.payments?.captures?.[0];
  return Number(capture?.amount?.value);
}

function purchasedItem(data) {
  const description = String(data?.purchase_units?.[0]?.description || '').trim();
  const prefix = 'רצף — ';
  return description.startsWith(prefix) ? description.slice(prefix.length).trim() : description;
}

async function creditCoinsAfterCapture(req, captureData, orderID) {
  const username = cookie(req, 'retzef_profile_id');
  if (!username) return { credited: false, reason: 'login_required' };

  const item = purchasedItem(captureData);
  const product = COIN_PACKAGES[item];
  if (!product || Math.abs(capturedAmount(captureData) - product.price) > 0.001) {
    return { credited: false, reason: 'not_a_coin_package' };
  }

  const raw = await redis('get', `${PROFILE_PREFIX}${username}`);
  const profile = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
  if (!profile) return { credited: false, reason: 'profile_not_found' };

  const wallet = profile.wallet && typeof profile.wallet === 'object' ? profile.wallet : {};
  const balance = Math.max(0, Math.floor(Number(wallet.balance ?? wallet.coins ?? profile.coins ?? 0) || 0));
  const transactions = Array.isArray(wallet.transactions) ? wallet.transactions.slice(0, 50) : [];
  const existing = transactions.find(tx => String(tx.providerOrderId || '') === orderID && tx.type === 'purchase_credit');
  if (existing) return { credited: false, alreadyCredited: true, coins: Number(existing.amount) || product.coins, balance };

  const claimKey = `retzef:paypal:coin-credit:${orderID}`;
  const claimed = await redis('set', claimKey, username, 'NX', 'EX', '31536000');
  if (!claimed) return { credited: false, alreadyCredited: true, coins: product.coins, balance };

  const now = new Date().toISOString();
  const nextWallet = {
    balance: balance + product.coins,
    transactions: [{
      type: 'purchase_credit',
      amount: product.coins,
      reason: item,
      providerOrderId: orderID,
      createdAt: now,
    }, ...transactions].slice(0, 50),
  };
  profile.wallet = nextWallet;
  await redis('set', `${PROFILE_PREFIX}${username}`, JSON.stringify(profile));
  return { credited: true, coins: product.coins, balance: nextWallet.balance };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const { orderID } = req.body || {};
    if (!orderID) return res.status(400).json({ error: 'Missing orderID' });
    const accessToken = await getAccessToken();
    const captureRes = await fetch(`${PAYPAL_API_BASE}/v2/checkout/orders/${orderID}/capture`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    });
    const captureData = await captureRes.json();
    if (!captureRes.ok) return res.status(captureRes.status).json({ error: 'PayPal capture failed', status: captureData.status, details: captureData });

    let walletCredit = { credited: false, reason: 'capture_not_completed' };
    if (captureData.status === 'COMPLETED') walletCredit = await creditCoinsAfterCapture(req, captureData, String(orderID));
    return res.status(200).json({ status: captureData.status, id: captureData.id, walletCredit });
  } catch (err) {
    console.error('capture-order error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
};
