import { withDbRead } from './_db.js';
import { getSessionSecret, isValidDocId, signPosToken, verifyPassword } from './_auth.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method tidak diizinkan' });
  }
  try {
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch { body = {}; }
    }
    const token = body?.['cf-turnstile-response'];
    const turnstileSecret = String(process.env.TURNSTILE_SECRET || process.env.TURNSTILE_SECRET_KEY || '').trim();
    const expectedAction = 'login';
    const expectedHostnames = new Set(
      (process.env.TURNSTILE_HOSTNAMES ?? '')
        .split(',')
        .map((hostname) => hostname.trim().toLowerCase())
        .filter(Boolean)
    );

    if (
      typeof token !== 'string' ||
      token.length === 0 ||
      token.length > 2048 ||
      !turnstileSecret ||
      expectedHostnames.size === 0
    ) {
      return res.status(403).json({
        message: 'Verifikasi keamanan Turnstile gagal atau belum dikonfigurasi.',
      });
    }

    const forwardedIp = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const clientIp = forwardedIp || req.ip || req.socket?.remoteAddress || '';
    const verifyParams = new URLSearchParams({
      secret: turnstileSecret,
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
      return res.status(403).json({
        message: 'Gagal memverifikasi keamanan Turnstile. Silakan coba lagi.',
      });
    }

    const verifiedHost = String(verifyResult?.hostname || '').trim().toLowerCase();
    if (
      !verifyResult?.success ||
      verifyResult?.action !== expectedAction ||
      !expectedHostnames.has(verifiedHost)
    ) {
      return res.status(403).json({
        message: 'Verifikasi keamanan tidak valid. Silakan muat ulang verifikasi dan coba lagi.',
      });
    }

    const username = String(body?.username || '').trim().toLowerCase();
    const password = String(body?.password || '');

    if (!isValidDocId(username) || !password) {
      return res.status(400).json({ message: 'Username dan password wajib diisi.' });
    }

    const result = await withDbRead((db) => {
      const user = db.users.find((u) => u.username === username);
      return {
        user,
        storeSettings: db.storeSettings,
      };
    });

    const posUser = result.user;
    if (!posUser || !verifyPassword(password, posUser.passwordHash)) {
      return res.status(401).json({ message: 'Username atau password salah!' });
    }
    if (!posUser.active) {
      return res.status(403).json({ message: 'Akun ini sedang dinonaktifkan oleh Admin.' });
    }

    const posToken = signPosToken(
      {
        username: posUser.username,
        displayName: posUser.displayName,
        role: posUser.role,
      },
      getSessionSecret()
    );

    return res.json({
      username: posUser.username,
      displayName: posUser.displayName,
      role: posUser.role,
      posToken,
      storeSettings: result.storeSettings,
    });
  } catch (err) {
    const safeMsg = String(err?.message || 'Unknown error').replace(/\/\/[^@\s]+@/g, '//***:***@');
    console.error('Login error:', safeMsg);
    return res.status(500).json({ message: 'Gagal memproses login. Silakan coba lagi.' });
  }
}
