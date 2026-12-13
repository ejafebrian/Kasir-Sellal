import crypto from 'crypto';

export const PERMANENT_COOKIE_MAX_AGE = 60 * 60 * 24 * 365 * 10; // 10 tahun (tidak ada auto-logout)

export function hashPassword(plainPassword) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plainPassword), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(plainPassword, storedHash) {
  if (!storedHash || typeof storedHash !== 'string' || !storedHash.includes(':')) {
    return false;
  }
  const [salt, originalHex] = storedHash.split(':');
  if (!salt || !originalHex) return false;
  const derived = crypto.scryptSync(String(plainPassword), salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

export function generateOpaqueToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

export function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf-8');
  const bufB = Buffer.from(String(b || ''), 'utf-8');
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isValidDocId(val) {
  return typeof val === 'string' && val.length >= 1 && val.length <= 128 && /^[a-zA-Z0-9_-]+$/.test(val);
}

export function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

export function isHttpsRequest(req) {
  if (req?.secure === true) return true;
  const proto = String(req?.headers?.['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https';
}

export function buildPosSessionCookie(token, req, maxAgeSeconds = PERMANENT_COOKIE_MAX_AGE) {
  const safeMaxAge = Math.max(0, Math.floor(Number(maxAgeSeconds) || 0));
  const parts = [
    `pos_session=${encodeURIComponent(token || '')}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${safeMaxAge}`,
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

export function createSessionRecord(db, username, rawToken = generateOpaqueToken(32)) {
  if (!Array.isArray(db.sessions)) db.sessions = [];
  const tokenHash = hashToken(rawToken);
  const nowIso = new Date().toISOString();
  db.sessions.unshift({
    tokenHash,
    username,
    createdAt: nowIso,
    lastSeenAt: nowIso,
  });
  // Pertahankan maksimal 20 sesi perangkat aktif per user agar file DB tetap ringkas
  const userSessions = db.sessions.filter((s) => s.username === username);
  if (userSessions.length > 20) {
    const keepHashes = new Set(userSessions.slice(0, 20).map((s) => s.tokenHash));
    db.sessions = db.sessions.filter((s) => s.username !== username || keepHashes.has(s.tokenHash));
  }
  return rawToken;
}

export function revokeSessionToken(db, rawToken) {
  if (!rawToken || !Array.isArray(db.sessions)) return false;
  const targetHash = hashToken(rawToken);
  const before = db.sessions.length;
  db.sessions = db.sessions.filter((s) => s.tokenHash !== targetHash);
  return db.sessions.length !== before;
}

export function revokeUserSessions(db, username) {
  if (!username || !Array.isArray(db.sessions)) return;
  db.sessions = db.sessions.filter((s) => s.username !== username);
}

export function findSessionUser(db, rawToken) {
  if (!rawToken || typeof rawToken !== 'string' || rawToken.length < 16 || rawToken.length > 512) {
    return null;
  }
  if (!Array.isArray(db.sessions) || !Array.isArray(db.users)) return null;
  const targetHash = hashToken(rawToken);
  const session = db.sessions.find((s) => s.tokenHash === targetHash);
  if (!session) return null;
  const user = db.users.find((u) => u.username === session.username);
  if (!user || !user.active) return null;
  return { user, session };
}

export function extractTurnstileHostname(raw) {
  const val = String(raw || '').split(',')[0].trim().toLowerCase();
  if (!val || /^0x[0-9a-f]+$/i.test(val)) return '';
  try {
    const withScheme = val.includes('://') ? val : `https://${val}`;
    const host = new URL(withScheme).hostname.toLowerCase();
    if (!host || !host.includes('.') || host === 'localhost' || host === '127.0.0.1') {
      return '';
    }
    return host;
  } catch {
    return '';
  }
}

export function getTurnstileConfig(req) {
  const secret = String(
    process.env.TURNSTILE_SECRET ||
      process.env.TURNSTILE_SECRET_KEY ||
      process.env.CLOUDFLARE_TURNSTILE_SECRET ||
      process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY ||
      ''
  ).trim();
  const siteKey = String(
    process.env.TURNSTILE_SITEKEY ||
      process.env.TURNSTILE_SITE_KEY ||
      process.env.CLOUDFLARE_TURNSTILE_SITEKEY ||
      process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ||
      process.env.VITE_TURNSTILE_SITEKEY ||
      process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
      ''
  ).trim();

  const expectedHostnames = new Set();
  const rawSources = [
    process.env.TURNSTILE_HOSTNAMES,
    process.env.NG_ALLOWED_HOSTS,
    process.env.APP_URL,
    process.env.VERCEL_URL,
    process.env.VERCEL_BRANCH_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
  ];
  for (const src of rawSources) {
    for (const part of String(src || '').split(',')) {
      const host = extractTurnstileHostname(part);
      if (host) {
        expectedHostnames.add(host);
        if (host.startsWith('ais-dev-')) {
          expectedHostnames.add(`ais-pre-${host.slice(8)}`);
        }
      }
    }
  }
  if (expectedHostnames.size === 0 && req) {
    const reqHost = extractTurnstileHostname(
      String(req.headers?.['x-forwarded-host'] || req.headers?.host || '').split(',')[0]
    );
    if (reqHost) expectedHostnames.add(reqHost);
  }

  return {
    enabled: Boolean(secret && siteKey && expectedHostnames.size > 0),
    secret,
    siteKey,
    expectedHostnames,
  };
}
