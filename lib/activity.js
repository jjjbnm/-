function addActivity(profile, type, details = {}) {
  const username = String(profile?.username || details.username || '').replace(/^@/, '').trim().slice(0, 128);
  const entry = {
    type: String(type || 'activity').slice(0, 40),
    username,
    createdAt: new Date().toISOString(),
    ...details,
  };
  entry.username = String(entry.username || username).replace(/^@/, '').trim().slice(0, 128);
  if (entry.name != null) entry.name = String(entry.name).trim().slice(0, 160);
  if (entry.method != null) entry.method = String(entry.method).trim().slice(0, 40);
  if (entry.accountUsername != null) entry.accountUsername = String(entry.accountUsername).replace(/^@/, '').trim().slice(0, 128);
  profile.activityLog = [entry, ...(Array.isArray(profile.activityLog) ? profile.activityLog : [])].slice(0, 200);
  return entry;
}

module.exports = { addActivity };
