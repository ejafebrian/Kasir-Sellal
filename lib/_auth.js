import crypto from 'crypto';
import { getSupabaseAdmin } from './_supabase.js';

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

export function extractAccessToken(req) {
  const authHeader = String(req.headers?.authorization || '').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return { token, via: 'bearer' };
  }
  if (
    req.method === 'GET' &&
    req.path?.startsWith('/api/qris/stream/') &&
    typeof req.query?.token === 'string' &&
    req.query.token.trim()
  ) {
    return { token: req.query.token.trim(), via: 'query' };
  }
  return { token: '', via: 'none' };
}

export async function verifySupabaseSessionRequest(req) {
  const { token, via } = extractAccessToken(req);
  recordAuthEvent('SESSION_VALIDATION_STARTED', {
    method: req.method,
    path: req.path,
    via,
  });

  if (!token || token.length < 20 || token.length > 4096) {
    recordAuthEvent('SESSION_VALIDATION_FAILED', {
      method: req.method,
      path: req.path,
      reason: token ? 'INVALID_FORMAT' : 'MISSING_TOKEN',
    });
    return { ok: false, status: 401, reason: token ? 'INVALID_FORMAT' : 'MISSING_TOKEN' };
  }

  let admin;
  try {
    admin = getSupabaseAdmin();
  } catch (err) {
    return {
      ok: false,
      status: 503,
      reason: 'SUPABASE_NOT_CONFIGURED',
      message: err?.message || 'Konfigurasi Supabase belum tersedia.',
    };
  }

  let authUser = null;
  try {
    const { data, error } = await admin.auth.getUser(token);
    if (error) {
      const msg = String(error.message || '').toLowerCase();
      const status = Number(error.status) || 401;
      if (status >= 500 || msg.includes('fetch') || msg.includes('network') || msg.includes('timeout')) {
        return {
          ok: false,
          status: 503,
          reason: 'SUPABASE_UNAVAILABLE',
          message: 'Layanan autentikasi Supabase sementara tidak terjangkau.',
        };
      }
      const reason = msg.includes('expired') ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN';
      recordAuthEvent('SESSION_VALIDATION_FAILED', {
        method: req.method,
        path: req.path,
        reason,
      });
      return { ok: false, status: 401, reason };
    }
    authUser = data?.user || null;
  } catch {
    return {
      ok: false,
      status: 503,
      reason: 'SUPABASE_UNAVAILABLE',
      message: 'Gagal menghubungi server autentikasi Supabase.',
    };
  }

  if (!authUser?.id) {
    return { ok: false, status: 401, reason: 'USER_NOT_FOUND' };
  }

  const { data: profile, error: profErr } = await admin
    .from('profiles')
    .select('id, username, display_name, role, active, auth_email')
    .eq('id', authUser.id)
    .maybeSingle();

  if (profErr) {
    return {
      ok: false,
      status: 503,
      reason: 'DATABASE_UNAVAILABLE',
      message: 'Database Supabase sementara tidak dapat diakses.',
    };
  }

  if (!profile) {
    recordAuthEvent('SESSION_VALIDATION_FAILED', {
      method: req.method,
      path: req.path,
      reason: 'USER_NOT_FOUND',
    });
    return { ok: false, status: 401, reason: 'USER_NOT_FOUND' };
  }

  if (!profile.active) {
    recordAuthEvent('SESSION_VALIDATION_FAILED', {
      method: req.method,
      path: req.path,
      username: profile.username,
      reason: 'USER_INACTIVE',
    });
    return { ok: false, status: 401, reason: 'USER_INACTIVE' };
  }

  const normalizedRole = normalizeUserRole(profile.role);
  recordAuthEvent('SESSION_VALIDATION_SUCCESS', {
    method: req.method,
    path: req.path,
    username: profile.username,
    role: normalizedRole,
    via,
  });

  return {
    ok: true,
    accessToken: token,
    user: {
      id: profile.id,
      username: profile.username,
      displayName: profile.display_name,
      role: normalizedRole,
      authEmail: profile.auth_email,
    },
  };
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
