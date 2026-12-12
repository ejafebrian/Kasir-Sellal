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
