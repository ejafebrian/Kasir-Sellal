import { fsGet, firebaseConfig } from './_firebase.js';
import { ensureInitialStoreSeeded, DEFAULT_STORE_SETTINGS } from './_seed.js';

const OWNER_EMAIL = 'ejafebriansyah3@gmail.com';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method tidak diizinkan' });
  }
  try {
    const user = req.firebaseUser;
    const isOwner = user.email === OWNER_EMAIL && user.email_verified === true;
    let memberRole = isOwner ? 'Admin' : null;

    if (!isOwner) {
      const memberSnap = await fsGet(req.idToken, `store_members/${user.uid}`);
      if (!memberSnap.exists || !memberSnap.data.active) {
        return res.status(403).json({
          code: 'NOT_STORE_MEMBER',
          message: 'Akun Google Anda belum terdaftar sebagai akses toko SELLAL.',
          uid: user.uid,
          email: user.email,
        });
      }
      memberRole = memberSnap.data.role;
    }

    let storeSettings = DEFAULT_STORE_SETTINGS;
    if (memberRole === 'Admin') {
      storeSettings = await ensureInitialStoreSeeded(req.idToken, user);
    } else {
      const snap = await fsGet(req.idToken, 'store_settings/main');
      if (snap.exists) storeSettings = snap.data;
    }

    return res.json({
      cloudUser: {
        uid: user.uid,
        email: user.email,
        cloudRole: memberRole,
      },
      storeSettings,
      projectId: firebaseConfig.projectId,
    });
  } catch (err) {
    console.error('Bootstrap error:', err);
    return res.status(err.status || 500).json({
      message: err.message || 'Gagal menghubungkan ke database cloud.',
    });
  }
}
