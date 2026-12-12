import { withDbRead } from './_db.js';
import { buildPosSessionCookie, getSessionSecret, isValidDocId, signPosToken, verifyPassword } from './_auth.js';

function extractHostname(raw) {
  const val = String(raw || '').trim().toLowerCase();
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

function buildExpectedHostnames(req) {
  const set = new Set();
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
      const host = extractHostname(part);
      if (host) {
        set.add(host);
        if (host.startsWith('ais-dev-')) {
          set.add(`ais-pre-${host.slice(8)}`);
        }
      }
    }
  }
  if (set.size === 0 && req) {
    const reqHost = extractHostname(String(req.headers?.['x-forwarded-host'] || req.headers?.host || '').split(',')[0]);
    if (reqHost) {
      set.add(reqHost);
    }
  }
  return set;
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
    const token = body?.['cf-turnstile-response'];
    const turnstileSecret = String(
      process.env.TURNSTILE_SECRET ||
      process.env.TURNSTILE_SECRET_KEY ||
      process.env.CLOUDFLARE_TURNSTILE_SECRET ||
      process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY ||
      ''
    ).trim();
    const turnstileSiteKey = String(
      process.env.TURNSTILE_SITEKEY ||
      process.env.TURNSTILE_SITE_KEY ||
      process.env.CLOUDFLARE_TURNSTILE_SITEKEY ||
      process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ||
      process.env.VITE_TURNSTILE_SITEKEY ||
      process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ||
      ''
    ).trim();
    const expectedAction = 'login';
    const expectedHostnames = buildExpectedHostnames(req);
    const turnstileEnabled = Boolean(turnstileSecret && turnstileSiteKey && expectedHostnames.size > 0);

    if (turnstileEnabled) {
      if (typeof token !== 'string' || token.length === 0 || token.length > 2048) {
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
      const errorCodes = Array.isArray(verifyResult?.['error-codes']) ? verifyResult['error-codes'] : [];

      if (!verifyResult?.success) {
        console.warn('Turnstile rejected:', { errorCodes, hostname: verifiedHost, action: verifyResult?.action });
        if (errorCodes.includes('invalid-input-secret')) {
          return res.status(403).json({
            message: 'Secret Key Turnstile (TURNSTILE_SECRET) tidak valid. Periksa pengaturan server.',
          });
        }
        if (errorCodes.includes('timeout-or-duplicate')) {
          return res.status(403).json({
            message: 'Sesi verifikasi keamanan kedaluwarsa atau sudah dipakai. Silakan centang ulang.',
          });
        }
        return res.status(403).json({
          message: 'Verifikasi keamanan Turnstile gagal. Silakan coba lagi.',
        });
      }

      if (verifyResult?.action !== expectedAction) {
        console.warn('Turnstile action mismatch:', { action: verifyResult?.action, expectedAction });
        return res.status(403).json({
          message: 'Aksi verifikasi keamanan tidak sesuai. Silakan muat ulang halaman.',
        });
      }

      if (!expectedHostnames.has(verifiedHost)) {
        console.warn('Turnstile hostname mismatch:', { verifiedHost });
        return res.status(403).json({
          message: `Domain verifikasi (${verifiedHost || '-'}) belum diizinkan pada TURNSTILE_HOSTNAMES server.`,
        });
      }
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

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Set-Cookie', buildPosSessionCookie(posToken, req));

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
