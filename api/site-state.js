const PREFIX = 'retzef:site:';

function cookie(req, name) {
  const raw = req.headers.cookie || '';
  const hit = raw.split(';').map(x => x.trim()).find(x => x.startsWith(name + '='));
  return hit ? decodeURIComponent(hit.slice(name.length + 1)) : '';
}

function body(req) {
  if (!req.body) return {};
  if (typeof req.body === 'object') return req.body;
  try { return JSON.parse(req.body); } catch (_) { return {}; }
}

function cfg() {
  return {
    url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN
  };
}

async function redis(command, ...args) {
  const { url, token } = cfg();
  if (!url || !token) throw new Error('storage_not_configured');
  const response = await fetch(`${url}/${command}/${args.map(encodeURIComponent).join('/')}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error || 'storage_error');
  return data.result;
}

async function profile(username) {
  if (!username) return null;
  const raw = await redis('get', `retzef:profile:${username.toLowerCase()}`);
  return raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
}

function isPrivileged(p) {
  const username = String(p?.username || '').replace(/^@/, '').toLowerCase();
  const role = String(p?.role || '').toLowerCase();
  return username === 'ban.original'
    || username === 'retzef_support'
    || username === 'shirel'
    || ['owner', 'admin', 'support', 'manager'].includes(role)
    || String(p?.accountAccess?.scope || '').toLowerCase() === 'owner';
}

function normalizeState(raw) {
  let state = raw;
  if (typeof state === 'string') {
    try { state = JSON.parse(state); } catch (_) { state = null; }
  }
  return {
    closed: state?.closed === true,
    reason: String(state?.reason || 'האתר סגור לתיקונים נחזור בקרוב').slice(0, 500),
    updatedAt: String(state?.updatedAt || ''),
    updatedBy: String(state?.updatedBy || '')
  };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    if (req.method === 'GET') {
      const raw = await redis('get', `${PREFIX}maintenance`);
      return res.status(200).json({ maintenance: normalizeState(raw) });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
    const username = cookie(req, 'retzef_profile_id').toLowerCase();
    const current = await profile(username);
    if (!current || !isPrivileged(current)) return res.status(403).json({ error: 'maintenance_owner_or_manager_only' });

    const input = body(req);
    const closed = input.closed === true;
    const reason = String(input.reason || '').trim().slice(0, 500) || 'האתר סגור לתיקונים נחזור בקרוב';
    const maintenance = {
      closed,
      reason,
      updatedAt: new Date().toISOString(),
      updatedBy: String(current.username || username).slice(0, 128)
    };
    await redis('set', `${PREFIX}maintenance`, JSON.stringify(maintenance));
    return res.status(200).json({ maintenance });
  } catch (error) {
    console.error('site state API:', error.message);
    return res.status(503).json({ error: error.message === 'storage_not_configured' ? error.message : 'storage_error' });
  }
};
