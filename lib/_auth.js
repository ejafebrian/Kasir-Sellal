import crypto from 'crypto';

export const SESSION_COOKIE_NAME = 'pos_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_TTL_SECONDS = Math.floor(SESSION_TTL_MS / 1000);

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

export function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isValidDocId(val) {
  return typeof val === 'string' && val.length >= 1 && val.length <= 128 && /^[a-zA-Z0-9_\-]+$/.test(val);
}

export function generateSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

export function hashSessionToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

export function parseCookies(req) {
  const header = String(req?.headers?.cookie || '');
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

export function extractSessionToken(req) {
  const authHeader = String(req?.headers?.authorization || '');
  if (authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer && /^[a-f0-9]{64}$/i.test(bearer)) {
      return { token: bearer, fromCookie: false };
    }
  }
  const cookies = parseCookies(req);
  const cookieToken = String(cookies[SESSION_COOKIE_NAME] || '').trim();
  if (cookieToken && /^[a-f0-9]{64}$/i.test(cookieToken)) {
    return { token: cookieToken, fromCookie: true };
  }
  return { token: '', fromCookie: false };
}

function isHttpsRequest(req) {
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return Boolean(req?.secure || proto === 'https');
}

export function buildSessionCookieHeader(req, token, maxAgeSeconds = SESSION_TTL_SECONDS) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (isHttpsRequest(req)) {
    attrs.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  return attrs.join('; ');
}

export function buildClearSessionCookieHeader(req) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
  ];
  if (isHttpsRequest(req)) {
    attrs.push('SameSite=None', 'Secure', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  return attrs.join('; ');
}

export function isCsrfValidForCookieRequest(req) {
  const method = String(req?.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }
  if (String(req.headers['x-requested-with'] || '') === 'XMLHttpRequest') {
    return true;
  }
  const origin = String(req.headers.origin || '').trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (!origin || !host) return false;
  try {
    const parsedOrigin = new URL(origin);
    return parsedOrigin.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

export function extractPublicHostname(raw) {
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
      const host = extractPublicHostname(part);
      if (host) {
        expectedHostnames.add(host);
        if (host.startsWith('ais-dev-')) {
          expectedHostnames.add(`ais-pre-${host.slice(8)}`);
        }
      }
    }
  }
  if (expectedHostnames.size === 0 && req) {
    const reqHost = extractPublicHostname(String(req.headers?.['x-forwarded-host'] || req.headers?.host || '').split(',')[0]);
    if (reqHost) {
      expectedHostnames.add(reqHost);
    }
  }

  const enabled = Boolean(secret && siteKey && expectedHostnames.size > 0);
  return { enabled, secret, siteKey, expectedHostnames };
}

export async function verifyTurnstileIfEnabled(req, token, expectedAction = 'login') {
  const cfg = getTurnstileConfig(req);
  if (!cfg.enabled) return;

  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) {
    const err = new Error('Verifikasi keamanan Turnstile gagal atau belum dikonfigurasi.');
    err.status = 403;
    throw err;
  }

  const forwardedIp = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const clientIp = forwardedIp || req.ip || req.socket?.remoteAddress || '';
  const verifyParams = new URLSearchParams({
    secret: cfg.secret,
    response: token,
  });
  if (clientIp) {
    verifyParams.set('remoteip', clientIp);
  }

  let verifyResult;
  try {
    const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
      body: verifyParams,
    });
    if (!verifyRes.ok) {
      throw new Error(`siteverify ${verifyRes.status}`);
    }
    verifyResult = await verifyRes.json();
  } catch {
    const err = new Error('Gagal memverifikasi keamanan Turnstile. Silakan coba lagi.');
    err.status = 403;
    throw err;
  }

  const verifiedHost = String(verifyResult?.hostname || '').trim().toLowerCase();
  const errorCodes = Array.isArray(verifyResult?.['error-codes']) ? verifyResult['error-codes'] : [];

  if (!verifyResult?.success) {
    console.warn('Turnstile rejected:', { errorCodes, hostname: verifiedHost, action: verifyResult?.action });
    if (errorCodes.includes('invalid-input-secret')) {
      const err = new Error('Secret Key Turnstile (TURNSTILE_SECRET) tidak valid. Periksa pengaturan server.');
      err.status = 403;
      throw err;
    }
    if (errorCodes.includes('timeout-or-duplicate')) {
      const err = new Error('Sesi verifikasi keamanan kedaluwarsa atau sudah dipakai. Silakan centang ulang.');
      err.status = 403;
      throw err;
    }
    const err = new Error('Verifikasi keamanan Turnstile gagal. Silakan coba lagi.');
    err.status = 403;
    throw err;
  }

  if (verifyResult?.action !== expectedAction) {
    console.warn('Turnstile action mismatch:', { action: verifyResult?.action, expectedAction });
    const err = new Error('Aksi verifikasi keamanan tidak sesuai. Silakan muat ulang halaman.');
    err.status = 403;
    throw err;
  }

  if (!cfg.expectedHostnames.has(verifiedHost)) {
    console.warn('Turnstile hostname mismatch:', { verifiedHost });
    const err = new Error(`Domain verifikasi (${verifiedHost || '-'}) belum diizinkan pada TURNSTILE_HOSTNAMES server.`);
    err.status = 403;
    throw err;
  }
}
