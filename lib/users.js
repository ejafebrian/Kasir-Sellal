import { withDbRead, withDbTransaction } from './_db.js';
import { hashPassword, isValidDocId, normalizeUserRole, revokeUserSessions } from './_auth.js';

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const users = await withDbRead((db) =>
        db.users.map((u) => ({
          username: u.username,
          displayName: u.displayName,
          role: normalizeUserRole(u.role),
          active: u.active,
          createdAt: u.createdAt,
          updatedAt: u.updatedAt,
        }))
      );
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
        return res.status(400).json({ message: 'Nama lengkap wajib diisi (maks 80 karakter).' });
      }
      if (password.length < 6) {
        return res.status(400).json({ message: 'Password minimal 6 karakter.' });
      }

      const created = await withDbTransaction((db) => {
        if (db.users.some((u) => u.username === username)) {
          const err = new Error('Username sudah digunakan.');
          err.status = 409;
          throw err;
        }
        const nowIso = new Date().toISOString();
        const user = {
          username,
          displayName,
          role,
          passwordHash: hashPassword(password),
          active: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        db.users.push(user);
        return { username, displayName, role, active: true };
      });

      return res.status(201).json({ message: 'Akun berhasil dibuat.', user: created });
    }

    if (req.method === 'PUT') {
      const username = String(req.body?.username || '').trim().toLowerCase();
      if (!isValidDocId(username)) {
        return res.status(400).json({ message: 'Username tidak valid.' });
      }

      const newPassword = req.body?.password ? String(req.body.password) : '';
      if (newPassword && newPassword.length < 6) {
        return res.status(400).json({ message: 'Password baru minimal 6 karakter.' });
      }

      await withDbTransaction((db) => {
        const user = db.users.find((u) => u.username === username);
        if (!user) {
          const err = new Error('Akun tidak ditemukan.');
          err.status = 404;
          throw err;
        }
        const nextActive = typeof req.body?.active === 'boolean' ? req.body.active : user.active;
        if (username === req.posUser.username && !nextActive) {
          const err = new Error('Tidak dapat menonaktifkan akun yang sedang login.');
          err.status = 400;
          throw err;
        }
        if (req.body?.displayName !== undefined) {
          const dn = String(req.body.displayName).trim().slice(0, 80);
          if (dn) user.displayName = dn;
        }
        if (req.body?.role !== undefined) {
          const nextRole = normalizeUserRole(req.body.role);
          if (username === req.posUser.username && nextRole !== 'Admin') {
            const err = new Error('Tidak dapat menurunkan hak akses akun yang sedang login.');
            err.status = 400;
            throw err;
          }
          user.role = nextRole;
        }
        user.active = nextActive;
        if (!nextActive) {
          revokeUserSessions(db, username);
        }
        if (newPassword) {
          user.passwordHash = hashPassword(newPassword);
          if (username !== req.posUser.username) {
            revokeUserSessions(db, username);
          }
        }
        user.updatedAt = new Date().toISOString();
      });

      return res.json({ message: 'Akun berhasil diperbarui.' });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal mengelola akun.' });
  }
}
