import crypto from 'crypto';

const FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');
let activeSecret = process.env.SESSION_SECRET || '';

export function setRuntimeSessionSecret(secret) {
  if (!process.env.SESSION_SECRET && typeof secret === 'string' && secret.length >= 32) {
    activeSecret = secret;
  }
}

export function getSessionSecret() {
  return process.env.SESSION_SECRET || activeSecret || FALLBACK_SECRET;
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

export function signPosToken({ username, displayName, role }, secretOverride) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    username,
    displayName,
    role,
    iat: now,
    exp: now + 60 * 60 * 12,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', secretOverride || getSessionSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyPosToken(token, secretOverride) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return null;
  const expectedSig = crypto
    .createHmac('sha256', secretOverride || getSessionSecret())
    .update(encoded)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8'));
    if (!payload || !payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function isValidDocId(val) {
  return typeof val === 'string' && val.length >= 1 && val.length <= 128 && /^[a-zA-Z0-9_\-]+$/.test(val);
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

export function buildPosSessionCookie(token, req, maxAgeSeconds = 60 * 60 * 12) {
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

