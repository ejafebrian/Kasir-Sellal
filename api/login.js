import { fsGet } from './_firebase.js';
import { isValidDocId, signPosToken, verifyPassword } from './_auth.js';
import { ensureInitialStoreSeeded } from './_seed.js';

const OWNER_EMAIL = 'ejafebriansyah3@gmail.com';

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

    if (req.firebaseUser.email === OWNER_EMAIL && req.firebaseUser.email_verified) {
      await ensureInitialStoreSeeded(req.idToken, req.firebaseUser);
    }

    const userSnap = await fsGet(req.idToken, `pos_users/${username}`);
    if (!userSnap.exists) {
      return res.status(401).json({ message: 'Username atau password salah!' });
    }

    const posUser = userSnap.data;
    if (!posUser.active) {
      return res.status(403).json({ message: 'Akun ini sedang dinonaktifkan oleh Admin.' });
    }

    if (!verifyPassword(password, posUser.passwordHash)) {
      return res.status(401).json({ message: 'Username atau password salah!' });
    }

    // If the Google cloud account itself is only Kasir in store_members, prevent escalating to Admin POS role
    if (req.firebaseUser.email !== OWNER_EMAIL) {
      const memberSnap = await fsGet(req.idToken, `store_members/${req.firebaseUser.uid}`);
      if (!memberSnap.exists || !memberSnap.data.active) {
        return res.status(403).json({ message: 'Akun Google Anda belum terdaftar di toko.' });
      }
      if (memberSnap.data.role === 'Kasir' && posUser.role === 'Admin') {
        return res.status(403).json({ message: 'Akun Google Kasir tidak dapat masuk sebagai Admin.' });
      }
    }

    const posToken = signPosToken({
      username: posUser.username,
      displayName: posUser.displayName,
      role: posUser.role,
      firebaseUid: req.firebaseUser.uid,
    });

    return res.json({
      username: posUser.username,
      displayName: posUser.displayName,
      role: posUser.role,
      posToken,
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(err.status || 500).json({
      message: err.message || 'Gagal memproses login.',
    });
  }
}
