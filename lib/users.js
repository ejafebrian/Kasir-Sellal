import { hashPassword, isValidDocId } from './_auth.js';
import { deleteSessionsForUsername, mutateDb, readDb } from './_db.js';

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const db = await readDb();
      const users = db.users
        .map((u) => ({
          username: u.username,
          displayName: u.displayName,
          role: u.role,
          active: Boolean(u.active),
          createdAt: u.createdAt,
          updatedAt: u.updatedAt,
        }))
        .sort((a, b) => a.username.localeCompare(b.username));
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

      await mutateDb((db) => {
        if (db.users.some((u) => u.username === username)) {
          const err = new Error('Username sudah digunakan.');
          err.status = 409;
          throw err;
        }
        const nowIso = new Date().toISOString();
        db.users.push({
          username,
          displayName,
          role,
          passwordHash: hashPassword(password),
          active: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      });

      return res.status(201).json({
        message: 'Akun berhasil dibuat.',
        user: { username, displayName, role, active: true },
      });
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

      let shouldRevokeSessions = false;

      await mutateDb((db) => {
        const user = db.users.find((u) => u.username === username);
        if (!user) {
          const err = new Error('Akun tidak ditemukan.');
          err.status = 404;
          throw err;
        }

        const nextActive = typeof req.body?.active === 'boolean' ? req.body.active : Boolean(user.active);
        if (username === req.posUser.username && !nextActive) {
          const err = new Error('Tidak dapat menonaktifkan akun yang sedang login.');
          err.status = 400;
          throw err;
        }

        if (req.body?.displayName !== undefined) {
          const dn = String(req.body.displayName).trim().slice(0, 80);
          if (dn) user.displayName = dn;
        }

        if (req.body?.role === 'Admin' || req.body?.role === 'Kasir') {
          if (username === req.posUser.username && req.body.role !== 'Admin') {
            const err = new Error('Tidak dapat menurunkan hak akses akun yang sedang login.');
            err.status = 400;
            throw err;
          }
          if (user.role !== req.body.role) {
            shouldRevokeSessions = true;
          }
          user.role = req.body.role;
        }

        if (!nextActive) {
          shouldRevokeSessions = true;
        }
        if (newPassword) {
          user.passwordHash = hashPassword(newPassword);
          shouldRevokeSessions = true;
        }

        user.active = nextActive;
        user.updatedAt = new Date().toISOString();
      });

      if (shouldRevokeSessions && username !== req.posUser.username) {
        await deleteSessionsForUsername(username);
      }

      return res.json({ message: 'Akun berhasil diperbarui.' });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal mengelola akun.' });
  }
}
