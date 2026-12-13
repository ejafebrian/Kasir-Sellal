import { sanitizePublicStoreSettings, withDbRead, withDbTransaction } from './_db.js';
import {
  buildPosSessionCookie,
  createSessionRecord,
  getTurnstileConfig,
  hashPassword,
  isValidDocId,
  normalizeUserRole,
  recordAuthEvent,
  SESSION_TTL_MS,
  verifyPassword,
} from './_auth.js';

async function verifyTurnstileIfEnabled(req, token) {
  const cfg = getTurnstileConfig(req);
  if (!cfg.enabled) return null;

  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) {
    return { status: 403, message: 'Verifikasi keamanan Turnstile gagal atau belum selesai.' };
  }

  const forwardedIp = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const clientIp = forwardedIp || req.ip || req.socket?.remoteAddress || '';
  const verifyParams = new URLSearchParams({
    secret: cfg.secret,
    response: token,
  });
  if (clientIp) verifyParams.set('remoteip', clientIp);

  let verifyResult;
  try {
    const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
      body: verifyParams,
    });
    if (!verifyRes.ok) throw new Error(`siteverify ${verifyRes.status}`);
    verifyResult = await verifyRes.json();
  } catch {
    return { status: 403, message: 'Gagal memverifikasi keamanan Turnstile. Silakan coba lagi.' };
  }

  const verifiedHost = String(verifyResult?.hostname || '').trim().toLowerCase();
  const errorCodes = Array.isArray(verifyResult?.['error-codes']) ? verifyResult['error-codes'] : [];

  if (!verifyResult?.success) {
    if (errorCodes.includes('invalid-input-secret')) {
      return { status: 403, message: 'Secret Key Turnstile (TURNSTILE_SECRET) tidak valid.' };
    }
    if (errorCodes.includes('timeout-or-duplicate')) {
      return { status: 403, message: 'Sesi verifikasi keamanan sudah dipakai/kedaluwarsa. Centang ulang.' };
    }
    return { status: 403, message: 'Verifikasi keamanan Turnstile gagal. Silakan coba lagi.' };
  }

  if (verifyResult?.action !== 'login') {
    return { status: 403, message: 'Aksi verifikasi keamanan tidak sesuai. Silakan muat ulang halaman.' };
  }

  if (!cfg.expectedHostnames.has(verifiedHost)) {
    return {
      status: 403,
      message: `Domain verifikasi (${verifiedHost || '-'}) belum diizinkan pada TURNSTILE_HOSTNAMES server.`,
    };
  }

  return null;
}

export async function setupAdminHandler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method tidak diizinkan' });
  }
  try {
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch { body = {}; }
    }

    const username = String(body?.username || '').trim().toLowerCase();
    const displayName = String(body?.displayName || '').trim().slice(0, 80);
    const password = String(body?.password || '');

    if (!isValidDocId(username) || username.length < 2 || username.length > 40) {
      return res.status(400).json({ message: 'Username Admin harus 2–40 karakter (huruf, angka, _ atau -).' });
    }
    if (!displayName) {
      return res.status(400).json({ message: 'Nama lengkap Admin wajib diisi.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ message: 'Password Admin minimal 6 karakter.' });
    }

    const turnstileErr = await verifyTurnstileIfEnabled(req, body?.['cf-turnstile-response']);
    if (turnstileErr) {
      return res.status(turnstileErr.status).json({ message: turnstileErr.message });
    }

    const result = await withDbTransaction((db) => {
      if (db.users.some((u) => normalizeUserRole(u.role) === 'Admin')) {
        const err = new Error('Akun Admin sudah terdaftar. Silakan login menggunakan username dan password.');
        err.status = 409;
        throw err;
      }
      if (db.users.some((u) => u.username === username)) {
        const err = new Error('Username sudah dipakai.');
        err.status = 409;
        throw err;
      }

      const nowIso = new Date().toISOString();
      const adminUser = {
        username,
        displayName,
        role: 'Admin',
        passwordHash: hashPassword(password),
        active: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      db.users.push(adminUser);
      const posToken = createSessionRecord(db, adminUser.username);
      return {
        user: adminUser,
        posToken,
        expiresAt: Date.now() + SESSION_TTL_MS,
        storeSettings: sanitizePublicStoreSettings(db.storeSettings),
      };
    });

    recordAuthEvent('LOGIN_SUCCESS', {
      method: req.method,
      path: req.path,
      username: result.user.username,
      role: 'Admin',
      status: 201,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Set-Cookie', buildPosSessionCookie(result.posToken, req));
    return res.status(201).json({
      username: result.user.username,
      displayName: result.user.displayName,
      role: normalizeUserRole(result.user.role),
      posToken: result.posToken,
      expiresAt: result.expiresAt,
      storeSettings: result.storeSettings,
    });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal membuat akun Admin awal.' });
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method tidak diizinkan' });
  }
  try {
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch { body = {}; }
    }

    const turnstileErr = await verifyTurnstileIfEnabled(req, body?.['cf-turnstile-response']);
    if (turnstileErr) {
      return res.status(turnstileErr.status).json({ message: turnstileErr.message });
    }

    const username = String(body?.username || '').trim().toLowerCase();
    const password = String(body?.password || '');

    if (!isValidDocId(username) || !password) {
      return res.status(400).json({ message: 'Username dan password wajib diisi.' });
    }

    const userRow = await withDbRead((db) => db.users.find((u) => u.username === username));
    if (!userRow || !verifyPassword(password, userRow.passwordHash)) {
      recordAuthEvent('LOGIN_FAILED', {
        method: req.method,
        path: req.path,
        username,
        reason: userRow ? 'WRONG_PASSWORD' : 'USER_NOT_FOUND',
        status: 401,
      });
      return res.status(401).json({ message: 'Username atau password salah!' });
    }
    if (!userRow.active) {
      recordAuthEvent('LOGIN_FAILED', {
        method: req.method,
        path: req.path,
        username,
        reason: 'USER_INACTIVE',
        status: 403,
      });
      return res.status(403).json({ message: 'Akun ini sedang dinonaktifkan oleh Admin.' });
    }

    const sessionData = await withDbTransaction((db) => {
      const targetUser = db.users.find((u) => u.username === username);
      if (!targetUser || !targetUser.active) {
        const err = new Error('Akun tidak aktif atau tidak ditemukan.');
        err.status = 403;
        throw err;
      }
      const posToken = createSessionRecord(db, targetUser.username);
      return {
        username: targetUser.username,
        displayName: targetUser.displayName,
        role: normalizeUserRole(targetUser.role),
        posToken,
        expiresAt: Date.now() + SESSION_TTL_MS,
        storeSettings: sanitizePublicStoreSettings(db.storeSettings),
      };
    });

    recordAuthEvent('LOGIN_SUCCESS', {
      method: req.method,
      path: req.path,
      username: sessionData.username,
      role: sessionData.role,
      status: 200,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Set-Cookie', buildPosSessionCookie(sessionData.posToken, req));

    return res.json(sessionData);
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memproses login.' });
  }
}
