import { withDbRead } from './_db.js';
import { isValidDocId, signPosToken, verifyPassword } from './_auth.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method tidak diizinkan' });
  }
  try {
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    if (!isValidDocId(username) || !password) {
      return res.status(400).json({ message: 'Username dan password wajib diisi.' });
    }

    const result = await withDbRead((db) => {
      const user = db.users.find((u) => u.username === username);
      return { user, storeSettings: db.storeSettings };
    });

    const posUser = result.user;
    if (!posUser || !verifyPassword(password, posUser.passwordHash)) {
      return res.status(401).json({ message: 'Username atau password salah!' });
    }
    if (!posUser.active) {
      return res.status(403).json({ message: 'Akun ini sedang dinonaktifkan oleh Admin.' });
    }

    const posToken = signPosToken({
      username: posUser.username,
      displayName: posUser.displayName,
      role: posUser.role,
    });

    return res.json({
      username: posUser.username,
      displayName: posUser.displayName,
      role: posUser.role,
      posToken,
      storeSettings: result.storeSettings,
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ message: 'Gagal memproses login.' });
  }
}
