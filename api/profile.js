// Shared TikTok profile storage for Vercel KV/Redis REST.
// Required environment variables: KV_REST_API_URL and KV_REST_API_TOKEN.
function coinNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const normalized = String(value ?? '').replace(/[,_\s]/g, '');
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}
function normalizedWallet(profile) {
  const wallet = profile && profile.wallet && typeof profile.wallet === 'object' ? profile.wallet : {};
  const rawBalance = wallet.balance ?? wallet.coins ?? profile?.walletBalance ?? profile?.coins ?? profile?.balance ?? 0;
  return { balance: Math.max(0, Math.floor(coinNumber(rawBalance))), transactions: Array.isArray(wallet.transactions) ? wallet.transactions.slice(0, 50) : [] };
}
const GEO_TIMEOUT_MS = 5000;
const VPN_PROVIDER_PATTERN = /proton\s*vpn|protonvpn|nordvpn|expressvpn|surfshark|cyberghost|private internet access|pia vpn|mullvad|ipvanish|windscribe|hide\.me|hotspot shield|tunnelbear|hola vpn|hidemyass|purevpn|privatevpn|tor exit|openvpn|wireguard|vpn|proxy|anonymous|datacenter|hosting/i;

async function accessCheck(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const vercelCountry = String(req.headers['x-vercel-ip-country'] || '').toUpperCase();
    if (vercelCountry === 'IL') return res.status(200).json({ allowed: true, countryCode: 'IL', vpnDetected: false });
    if (vercelCountry && vercelCountry !== 'IL') return res.status(403).json({ allowed: false, error: 'region_not_allowed', countryCode: vercelCountry });

    const forwarded = req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || '';
    const clientIp = String(forwarded).split(',')[0].trim() || String(req.socket?.remoteAddress || '').trim();
    if (!clientIp) return res.status(503).json({ allowed: false, error: 'client_ip_unknown' });

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), GEO_TIMEOUT_MS);
    try {
      const response = await fetch(`https://ipwho.is/${encodeURIComponent(clientIp)}`, {
        headers: { Accept: 'application/json', 'User-Agent': 'retzef-support-access-check/1.0' },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`geo_provider_${response.status}`);
      const geo = await response.json();
      if (geo.success === false) throw new Error('geo_provider_failed');
      const security = geo.security || {};
      const connection = geo.connection || {};
      const networkText = [geo.isp, geo.org, geo.organization, connection.isp, connection.org, connection.organization, geo.asn].filter(Boolean).join(' ');
      const countryCode = String(geo.country_code || '').toUpperCase();
      if (!countryCode) return res.status(503).json({ allowed: false, error: 'country_unknown' });
      if (countryCode !== 'IL') return res.status(403).json({ allowed: false, error: 'region_not_allowed', countryCode });
      const vpnDetected = Boolean(security.vpn || security.proxy || security.tor || security.hosting || security.datacenter || VPN_PROVIDER_PATTERN.test(networkText));
      if (vpnDetected) return res.status(403).json({ allowed: false, error: 'vpn_detected', countryCode: 'IL', vpnDetected: true });
      return res.status(200).json({ allowed: true, countryCode: 'IL', vpnDetected: false });
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    console.error('region access check failed:', error.message);
    return res.status(503).json({ allowed: false, error: 'region_check_failed' });
  }
}

function getCookie(req, name) {
  const raw = req.headers.cookie || '';
  const match = raw.split(';').map(v => v.trim()).find(v => v.startsWith(name + '='));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : '';
}

async function kv(command, ...args) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('profile_storage_not_configured');
  const response = await fetch(`${url}/${command}/${args.map(encodeURIComponent).join('/')}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error || 'storage_error');
  return data.result;
}

function isMaintenancePrivileged(profile, authenticatedUsername = '') {
  const username = String(profile?.username || authenticatedUsername || '').replace(/^@/, '').toLowerCase();
  const role = String(profile?.role || '').toLowerCase();
  return username === 'ban.original'
    || username === 'retzef_support'
    || username === 'shirel'
    || ['owner', 'admin', 'support', 'manager'].includes(role)
    || String(profile?.accountAccess?.scope || '').toLowerCase() === 'owner';
}

function maintenanceState(raw) {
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

async function siteState(req, res) {
  try {
    const key = 'retzef:site:maintenance';
    if (req.method === 'GET') {
      const raw = await kv('get', key);
      return res.status(200).json({ maintenance: maintenanceState(raw) });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
    const username = getCookie(req, 'retzef_profile_id').toLowerCase();
    const rawProfile = username ? await kv('get', `retzef:profile:${username}`) : null;
    const current = typeof rawProfile === 'string' ? JSON.parse(rawProfile) : rawProfile;
    if (!current || !isMaintenancePrivileged(current, username)) return res.status(403).json({ error: 'maintenance_owner_or_manager_only' });
    const input = typeof req.body === 'object' && req.body ? req.body : (() => { try { return JSON.parse(req.body || '{}'); } catch (_) { return {}; } })();
    const closed = input.closed === true;
    const reason = String(input.reason || '').trim().slice(0, 500) || 'האתר סגור לתיקונים נחזור בקרוב';
    const maintenance = { closed, reason, updatedAt: new Date().toISOString(), updatedBy: String(current.username || username).slice(0, 128) };
    await kv('set', key, JSON.stringify(maintenance));
    return res.status(200).json({ maintenance });
  } catch (error) {
    console.error('site state API:', error.message);
    return res.status(503).json({ error: error.message === 'profile_storage_not_configured' ? 'storage_not_configured' : 'storage_error' });
  }
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (String(req.query?.accessCheck || '') === '1') return accessCheck(req, res);
  if (String(req.query?.siteState || '') === '1') return siteState(req, res);
  const username = getCookie(req, 'retzef_profile_id');
  if (!username) return res.status(401).json({ error: 'not_authenticated' });
  const canonicalUsername = username.toLowerCase();
  try {
    let profileRaw = await kv('get', `retzef:profile:${canonicalUsername.toLowerCase()}`);
    const profile = typeof profileRaw === 'string' ? JSON.parse(profileRaw) : profileRaw;
    if (!profile) return res.status(404).json({ error: 'profile_not_found' });
    profile.username = canonicalUsername;
    if (profile.banned === true) { res.setHeader('Set-Cookie', 'retzef_profile_id=; Path=/; Max-Age=0; SameSite=Lax; Secure'); return res.status(403).json({ error: 'account_banned', reason: profile.banReason || 'החשבון נחסם' }); }
    profile.wallet = normalizedWallet(profile);
    profile.lastSeen = Date.now();
    await kv('set', `retzef:profile:${canonicalUsername.toLowerCase()}`, JSON.stringify(profile));
    // Refresh the persistent session cookie on every successful page load.
    res.setHeader('Set-Cookie', `retzef_profile_id=${encodeURIComponent(canonicalUsername.toLowerCase())}; Path=/; Max-Age=31536000; Secure; SameSite=Lax`);
    return res.status(200).json({ profile });
  } catch (error) {
    console.error('profile API error:', error.message);
    return res.status(503).json({ error: error.message === 'profile_storage_not_configured' ? 'profile_storage_not_configured' : 'storage_error' });
  }
};
