import crypto from 'crypto';

export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 hari (sliding refresh)
export const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
export const SESSION_RENEW_THRESHOLD_MS = 60 * 60 * 1000; // Perbarui token bila usia > 1 jam
export const SESSION_CLOCK_SKEW_MS = 5 * 60 * 1000; // Toleransi clock skew 5 menit

const AUTH_DEBUG_BUFFER_MAX = 100;
const authEventBuffer = [];

export function isAuthDebugEnabled() {
  return process.env.POS_AUTH_DEBUG === '1';
}

export function recordAuthEvent(event, meta = {}) {
  const safeEntry = {
    ts: new Date().toISOString(),
    event: String(event || 'UNKNOWN'),
  };
  const allowedKeys = ['method', 'path', 'username', 'role', 'reason', 'status', 'via', 'renewed'];
  for (const key of allowedKeys) {
    if (meta[key] !== undefined && meta[key] !== null && meta[key] !== '') {
      safeEntry[key] = meta[key];
    }
  }
  authEventBuffer.push(safeEntry);
  if (authEventBuffer.length > AUTH_DEBUG_BUFFER_MAX) {
    authEventBuffer.splice(0, authEventBuffer.length - AUTH_DEBUG_BUFFER_MAX);
  }
  if (isAuthDebugEnabled()) {
    console.info(`[POS_AUTH] ${JSON.stringify(safeEntry)}`);
  }
  return safeEntry;
}

export function getRecentAuthEvents() {
  return authEventBuffer.slice();
}

export function clearRecentAuthEvents() {
  authEventBuffer.length = 0;
}

export function normalizeUserRole(role) {
  const clean = String(role || '').trim().toLowerCase();
  if (clean === 'admin' || clean === 'administrator') return 'Admin';
  return 'Kasir';
}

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
  if (proto === 'https') return true;
  const ssl = String(req?.headers?.['x-forwarded-ssl'] || '').trim().toLowerCase();
  if (ssl === 'on') return true;
  const forwarded = String(req?.headers?.forwarded || '').toLowerCase();
  if (forwarded.includes('proto=https')) return true;
  const origin = String(req?.headers?.origin || req?.headers?.referer || '').trim().toLowerCase();
  if (origin.startsWith('https://')) return true;
  return false;
}

export function buildPosSessionCookie(token, req, maxAgeSeconds = SESSION_TTL_SECONDS) {
  const safeMaxAge = Math.max(0, Math.floor(Number(maxAgeSeconds) || 0));
  const expiresStr =
    safeMaxAge === 0
      ? 'Thu, 01 Jan 1970 00:00:00 GMT'
      : new Date(Date.now() + safeMaxAge * 1000).toUTCString();
  const parts = [
    `pos_session=${encodeURIComponent(token || '')}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${safeMaxAge}`,
    `Expires=${expiresStr}`,
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

let volatileSessionPepper = '';
function getRuntimeSessionPepper(db = null) {
  const envSecret = String(process.env.POS_SESSION_SECRET || '').trim();
  if (envSecret) return envSecret;
  const dbSecret = String(db?.meta?.sessionSecret || '').trim();
  if (dbSecret) return dbSecret;
  if (!volatileSessionPepper) {
    volatileSessionPepper = crypto.randomBytes(32).toString('hex');
  }
  return volatileSessionPepper;
}

function deriveUserSessionSigningKey(user, db = null) {
  const serverPepper = getRuntimeSessionPepper(db);
  return crypto
    .createHash('sha256')
    .update(`${user.username}|${user.passwordHash}|${serverPepper}`)
    .digest();
}

export function createSignedSessionToken(user, db = null) {
  const now = Date.now();
  const payload = {
    v: 2,
    u: user.username,
    r: normalizeUserRole(user.role),
    sid: crypto.randomBytes(12).toString('base64url'),
    iat: now,
    exp: now + SESSION_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sigB64 = crypto
    .createHmac('sha256', deriveUserSessionSigningKey(user, db))
    .update(payloadB64)
    .digest('base64url');
  return `v2.${payloadB64}.${sigB64}`;
}

export function createSessionRecord(db, username, explicitRawToken = null) {
  if (!Array.isArray(db.sessions)) db.sessions = [];
  const user = Array.isArray(db.users) ? db.users.find((u) => u.username === username) : null;
  const rawToken =
    explicitRawToken || (user ? createSignedSessionToken(user, db) : generateOpaqueToken(32));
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
  if (!rawToken) return false;
  const targetHash = hashToken(rawToken);
  if (!Array.isArray(db.revokedTokens)) db.revokedTokens = [];
  if (!db.revokedTokens.includes(targetHash)) {
    db.revokedTokens.unshift(targetHash);
    if (db.revokedTokens.length > 500) {
      db.revokedTokens = db.revokedTokens.slice(0, 500);
    }
  }
  if (!Array.isArray(db.sessions)) return true;
  const before = db.sessions.length;
  db.sessions = db.sessions.filter((s) => s.tokenHash !== targetHash);
  return db.sessions.length !== before || true;
}

export function revokeUserSessions(db, username) {
  if (!username || !Array.isArray(db.sessions)) return;
  const userTokens = db.sessions.filter((s) => s.username === username).map((s) => s.tokenHash);
  if (userTokens.length > 0) {
    if (!Array.isArray(db.revokedTokens)) db.revokedTokens = [];
    for (const h of userTokens) {
      if (!db.revokedTokens.includes(h)) db.revokedTokens.unshift(h);
    }
    if (db.revokedTokens.length > 500) {
      db.revokedTokens = db.revokedTokens.slice(0, 500);
    }
  }
  db.sessions = db.sessions.filter((s) => s.username !== username);
}

export function inspectSessionToken(db, rawToken) {
  if (!rawToken || typeof rawToken !== 'string') {
    return { ok: false, reason: 'MISSING_TOKEN' };
  }
  if (rawToken.length < 16 || rawToken.length > 1024) {
    return { ok: false, reason: 'INVALID_FORMAT' };
  }
  if (!Array.isArray(db?.users)) {
    return { ok: false, reason: 'USER_NOT_FOUND' };
  }
  const targetHash = hashToken(rawToken);
  if (Array.isArray(db.revokedTokens) && db.revokedTokens.includes(targetHash)) {
    return { ok: false, reason: 'REVOKED_TOKEN' };
  }

  // 1. Verifikasi token bertanda tangan (v2) dengan batas kedaluwarsa & sliding refresh
  if (rawToken.startsWith('v2.')) {
    const parts = rawToken.split('.');
    if (parts.length !== 3) return { ok: false, reason: 'INVALID_FORMAT' };
    const [, payloadB64, sigB64] = parts;
    if (!payloadB64 || !sigB64) return { ok: false, reason: 'INVALID_FORMAT' };
    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
      if (!parsed || parsed.v !== 2 || typeof parsed.u !== 'string') {
        return { ok: false, reason: 'INVALID_PAYLOAD' };
      }
      const user = db.users.find((u) => u.username === parsed.u);
      if (!user) return { ok: false, reason: 'USER_NOT_FOUND' };
      if (!user.active) return { ok: false, reason: 'USER_INACTIVE' };

      const expectedSig = crypto
        .createHmac('sha256', deriveUserSessionSigningKey(user, db))
        .update(payloadB64)
        .digest('base64url');
      const recordedSession = Array.isArray(db.sessions)
        ? db.sessions.find((s) => s.tokenHash === targetHash && s.username === user.username)
        : null;
      if (!timingSafeEqualStr(sigB64, expectedSig) && !recordedSession) {
        return { ok: false, reason: 'SIGNATURE_MISMATCH' };
      }

      const now = Date.now();
      const iat = Number(parsed.iat) || 0;
      const exp = Number(parsed.exp) || (iat > 0 ? iat + SESSION_TTL_MS : 0);
      if (!exp || now >= exp) {
        return { ok: false, reason: 'TOKEN_EXPIRED' };
      }

      const ageMs = iat > 0 ? Math.max(0, now - iat) : SESSION_RENEW_THRESHOLD_MS;
      const shouldRefresh = !parsed.exp || !timingSafeEqualStr(sigB64, expectedSig) || ageMs >= SESSION_RENEW_THRESHOLD_MS;
      return {
        ok: true,
        user: { ...user, role: normalizeUserRole(user.role) },
        session: { tokenHash: targetHash, username: user.username, iat, exp, shouldRefresh },
      };
    } catch {
      return { ok: false, reason: 'INVALID_PAYLOAD' };
    }
  }

  // 2. Kompatibilitas token JWT/HMAC legacy (3 bagian dipisah titik) bila ditandatangani dengan db.meta.sessionSecret
  const dotParts = rawToken.split('.');
  if (dotParts.length === 3 && db?.meta?.sessionSecret) {
    try {
      const [hB64, pB64, sB64] = dotParts;
      const expectedSig = crypto
        .createHmac('sha256', String(db.meta.sessionSecret))
        .update(`${hB64}.${pB64}`)
        .digest('base64url');
      if (timingSafeEqualStr(sB64, expectedSig)) {
        const parsed = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf-8'));
        const uname = parsed?.username || parsed?.u || parsed?.sub;
        if (typeof uname === 'string' && uname) {
          const user = db.users.find((u) => u.username === uname);
          if (!user) return { ok: false, reason: 'USER_NOT_FOUND' };
          if (!user.active) return { ok: false, reason: 'USER_INACTIVE' };
          if (parsed?.exp && Date.now() >= Number(parsed.exp) * (Number(parsed.exp) < 1e12 ? 1000 : 1)) {
            return { ok: false, reason: 'TOKEN_EXPIRED' };
          }
          return {
            ok: true,
            user: { ...user, role: normalizeUserRole(user.role) },
            session: { tokenHash: targetHash, username: user.username, exp: Date.now() + SESSION_TTL_MS, shouldRefresh: true },
          };
        }
      }
    } catch {
      // Lanjut cek opaque token
    }
  }

  // 3. Fallback token opaque lama di db.sessions (diberi batas 7 hari sejak createdAt)
  if (!Array.isArray(db.sessions)) return { ok: false, reason: 'OPAQUE_NOT_FOUND' };
  const session = db.sessions.find((s) => s.tokenHash === targetHash);
  if (!session) return { ok: false, reason: 'OPAQUE_NOT_FOUND' };
  const createdMs = Date.parse(session.lastSeenAt || session.createdAt || '');
  if (!Number.isFinite(createdMs) || Date.now() >= createdMs + SESSION_TTL_MS) {
    return { ok: false, reason: 'OPAQUE_EXPIRED' };
  }
  const user = db.users.find((u) => u.username === session.username);
  if (!user) return { ok: false, reason: 'USER_NOT_FOUND' };
  if (!user.active) return { ok: false, reason: 'USER_INACTIVE' };
  return {
    ok: true,
    user: { ...user, role: normalizeUserRole(user.role) },
    session: { ...session, exp: createdMs + SESSION_TTL_MS, shouldRefresh: true },
  };
}

export function findSessionUser(db, rawToken) {
  const inspected = inspectSessionToken(db, rawToken);
  return inspected.ok ? { user: inspected.user, session: inspected.session } : null;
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
