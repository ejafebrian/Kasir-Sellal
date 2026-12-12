import { SERVER_TIME, buildWrite, fsCommit, fsDelete, fsGet, fsList } from './_firebase.js';
import { hashPassword, isValidDocId } from './_auth.js';

export default async function handler(req, res) {
  try {
    const scope = req.query.scope || 'pos';

    if (scope === 'members') {
      if (req.method === 'GET') {
        const rows = await fsList(req.idToken, 'store_members');
        return res.json(rows.map((r) => r.data));
      }
      if (req.method === 'POST') {
        const uid = String(req.body?.uid || '').trim();
        const email = String(req.body?.email || '').trim().toLowerCase();
        const role = req.body?.role === 'Admin' ? 'Admin' : 'Kasir';
        if (!isValidDocId(uid) || !email.includes('@')) {
          return res.status(400).json({ message: 'UID dan Email Google valid wajib diisi.' });
        }
        const existing = await fsGet(req.idToken, `store_members/${uid}`);
        const write = buildWrite(
          `store_members/${uid}`,
          {
            uid,
            email: email.slice(0, 200),
            role,
            active: true,
            createdAt: existing.exists ? undefined : SERVER_TIME,
            updatedAt: SERVER_TIME,
          },
          existing.exists
            ? { preserveCreatedAtRaw: existing.rawFields.createdAt }
            : { currentDocument: { exists: false } }
        );
        await fsCommit(req.idToken, [write]);
        return res.json({ message: 'Akses akun Google berhasil disimpan.' });
      }
      if (req.method === 'DELETE') {
        const uid = String(req.query.uid || '').trim();
        if (!isValidDocId(uid)) {
          return res.status(400).json({ message: 'UID tidak valid.' });
        }
        await fsDelete(req.idToken, `store_members/${uid}`);
        return res.json({ message: 'Akses akun Google dihapus.' });
      }
      return res.status(405).json({ message: 'Method tidak diizinkan' });
    }

    if (req.method === 'GET') {
      const rows = await fsList(req.idToken, 'pos_users');
      const users = rows.map((r) => ({
        username: r.data.username,
        displayName: r.data.displayName,
        role: r.data.role,
        active: r.data.active,
        createdAt: r.data.createdAt,
        updatedAt: r.data.updatedAt,
      }));
      return res.json(users);
    }

    if (req.method === 'POST') {
      const username = String(req.body?.username || '').trim().toLowerCase();
      const displayName = String(req.body?.displayName || '').trim();
      const password = String(req.body?.password || '');
      const role = req.body?.role === 'Admin' ? 'Admin' : 'Kasir';

      if (!isValidDocId(username) || username.length < 2 || username.length > 40) {
        return res.status(400).json({ message: 'Username harus 2-40 karakter (huruf, angka, _ atau -).' });
      }
      if (!displayName || displayName.length > 80) {
        return res.status(400).json({ message: 'Nama tampilan wajib diisi (maks 80 karakter).' });
      }
      if (password.length < 6) {
        return res.status(400).json({ message: 'Password minimal 6 karakter.' });
      }

      const existing = await fsGet(req.idToken, `pos_users/${username}`);
      if (existing.exists) {
        return res.status(409).json({ message: 'Username sudah digunakan.' });
      }

      const write = buildWrite(
        `pos_users/${username}`,
        {
          username,
          displayName,
          role,
          passwordHash: hashPassword(password),
          active: true,
          createdAt: SERVER_TIME,
          updatedAt: SERVER_TIME,
        },
        { currentDocument: { exists: false } }
      );
      await fsCommit(req.idToken, [write]);
      return res.status(201).json({ message: 'Akun berhasil dibuat.', username, displayName, role, active: true });
    }

    if (req.method === 'PUT') {
      const username = String(req.body?.username || '').trim().toLowerCase();
      if (!isValidDocId(username)) {
        return res.status(400).json({ message: 'Username tidak valid.' });
      }
      const existing = await fsGet(req.idToken, `pos_users/${username}`);
      if (!existing.exists) {
        return res.status(404).json({ message: 'Akun tidak ditemukan.' });
      }

      const displayName = req.body?.displayName !== undefined
        ? String(req.body.displayName).trim().slice(0, 80)
        : existing.data.displayName;
      const role = req.body?.role === 'Admin' || req.body?.role === 'Kasir'
        ? req.body.role
        : existing.data.role;
      const active = typeof req.body?.active === 'boolean' ? req.body.active : existing.data.active;
      const newPassword = req.body?.password ? String(req.body.password) : '';

      if (username === req.posUser.username && !active) {
        return res.status(400).json({ message: 'Tidak dapat menonaktifkan akun yang sedang login.' });
      }
      if (newPassword && newPassword.length < 6) {
        return res.status(400).json({ message: 'Password baru minimal 6 karakter.' });
      }

      const passwordHash = newPassword ? hashPassword(newPassword) : existing.data.passwordHash;
      const write = buildWrite(
        `pos_users/${username}`,
        {
          username: existing.data.username,
          displayName: displayName || existing.data.displayName,
          role,
          passwordHash,
          active,
          updatedAt: SERVER_TIME,
        },
        {
          preserveCreatedAtRaw: existing.rawFields.createdAt,
          currentDocument: { updateTime: existing.updateTime },
        }
      );
      await fsCommit(req.idToken, [write]);
      return res.json({ message: 'Akun berhasil diperbarui.' });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    console.error('Users API error:', err);
    return res.status(err.status || 500).json({ message: err.message || 'Gagal mengelola akun.' });
  }
}
