import {
  buildSessionCookieHeader,
  hashPassword,
  isValidDocId,
  timingSafeStringEqual,
  verifyPassword,
  verifyTurnstileIfEnabled,
} from './_auth.js';
import {
  createUserSession,
  hasConfiguredAdmin,
  mutateDb,
  readDb,
} from './_db.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method tidak diizinkan' });
  }
  try {
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch { body = {}; }
    }

    await verifyTurnstileIfEnabled(req, body?.['cf-turnstile-response'], 'login');

    const username = String(body?.username || '').trim().toLowerCase();
    const password = String(body?.password || '');

    if (!isValidDocId(username) || !password) {
      return res.status(400).json({ message: 'Username dan password wajib diisi.' });
    }

    const envAdminPass = String(process.env.POS_ADMIN_PASSWORD || '').trim();
    let posUser = null;

    if (username === 'admin' && envAdminPass) {
      if (!timingSafeStringEqual(password, envAdminPass)) {
        return res.status(401).json({ message: 'Username atau password salah!' });
      }
      posUser = await mutateDb((db) => {
        const nowIso = new Date().toISOString();
        let existing = db.users.find((u) => u.username === 'admin');
        if (!existing) {
          existing = {
            username: 'admin',
            displayName: 'Administrator',
            role: 'Admin',
            passwordHash: hashPassword(envAdminPass),
            active: true,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          db.users.push(existing);
        } else {
          existing.role = 'Admin';
          existing.active = true;
          existing.passwordHash = hashPassword(envAdminPass);
          existing.updatedAt = nowIso;
        }
        return {
          username: existing.username,
          displayName: existing.displayName,
          role: existing.role,
          active: true,
        };
      });
    } else {
      const db = await readDb();
      const found = db.users.find((u) => u.username === username);
      if (!found || !verifyPassword(password, found.passwordHash)) {
        return res.status(401).json({ message: 'Username atau password salah!' });
      }
      if (found.active === false) {
        return res.status(403).json({ message: 'Akun ini sedang dinonaktifkan oleh Admin.' });
      }
      posUser = {
        username: found.username,
        displayName: found.displayName,
        role: found.role,
        active: true,
      };
    }

    const { token } = await createUserSession(posUser);
    const db = await readDb();

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Set-Cookie', buildSessionCookieHeader(req, token));
    return res.json({
      username: posUser.username,
      displayName: posUser.displayName,
      role: posUser.role,
      token,
      storeSettings: db.storeSettings,
    });
  } catch (err) {
    console.error('Login error:', err?.message || err);
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memproses login. Silakan coba lagi.' });
  }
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

    await verifyTurnstileIfEnabled(req, body?.['cf-turnstile-response'], 'login');

    const username = String(body?.username || 'admin').trim().toLowerCase();
    const displayName = String(body?.displayName || 'Administrator').trim();
    const password = String(body?.password || '');

    if (!isValidDocId(username) || username.length < 2 || username.length > 40) {
      return res.status(400).json({ message: 'Username harus 2-40 karakter (huruf, angka, _ atau -).' });
    }
    if (!displayName || displayName.length > 80) {
      return res.status(400).json({ message: 'Nama lengkap wajib diisi (maks 80 karakter).' });
    }
    if (password.length < 6) {
      return res.status(400).json({ message: 'Password minimal 6 karakter.' });
    }

    const created = await mutateDb((db) => {
      if (hasConfiguredAdmin(db)) {
        const err = new Error('Akun Admin sudah terdaftar. Silakan login seperti biasa.');
        err.status = 403;
        throw err;
      }
      if (db.users.some((u) => u.username === username)) {
        const err = new Error('Username sudah digunakan.');
        err.status = 409;
        throw err;
      }
      const nowIso = new Date().toISOString();
      const user = {
        username,
        displayName,
        role: 'Admin',
        passwordHash: hashPassword(password),
        active: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      db.users.push(user);
      return {
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        storeSettings: db.storeSettings,
      };
    });

    const { token } = await createUserSession(created);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Set-Cookie', buildSessionCookieHeader(req, token));
    return res.status(201).json({
      username: created.username,
      displayName: created.displayName,
      role: created.role,
      token,
      storeSettings: created.storeSettings,
    });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal membuat akun Admin awal.' });
  }
}
