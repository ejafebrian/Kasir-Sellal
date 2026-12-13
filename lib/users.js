import { createSupabaseUserClient, getSupabaseAdmin, toInternalAuthEmail } from './_supabase.js';
import { isValidDocId, normalizeUserRole } from './_auth.js';

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const userClient = createSupabaseUserClient(req.posAccessToken);
      const { data, error } = await userClient
        .from('profiles')
        .select('username, display_name, role, active, created_at, updated_at')
        .order('created_at', { ascending: true });
      if (error) {
        return res.status(500).json({ message: 'Gagal memuat daftar akun.' });
      }
      return res.json(
        (data || []).map((u) => ({
          username: u.username,
          displayName: u.display_name,
          role: normalizeUserRole(u.role),
          active: u.active !== false,
          createdAt: u.created_at,
          updatedAt: u.updated_at,
        }))
      );
    }

    const admin = getSupabaseAdmin();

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

      const { data: existing } = await admin
        .from('profiles')
        .select('id')
        .eq('username', username)
        .maybeSingle();
      if (existing) {
        return res.status(409).json({ message: 'Username sudah digunakan.' });
      }

      const authEmail = toInternalAuthEmail(username);
      const { data: createdAuth, error: authErr } = await admin.auth.admin.createUser({
        email: authEmail,
        password,
        email_confirm: true,
        user_metadata: { username, display_name: displayName, role },
      });
      if (authErr || !createdAuth?.user) {
        return res.status(400).json({ message: authErr?.message || 'Gagal membuat akun di Supabase Auth.' });
      }

      const nowIso = new Date().toISOString();
      const { error: profErr } = await admin.from('profiles').insert({
        id: createdAuth.user.id,
        username,
        display_name: displayName,
        role,
        active: true,
        auth_email: authEmail,
        created_at: nowIso,
        updated_at: nowIso,
      });
      if (profErr) {
        await admin.auth.admin.deleteUser(createdAuth.user.id).catch(() => {});
        return res.status(409).json({ message: 'Username sudah digunakan.' });
      }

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

      const { data: user, error: findErr } = await admin
        .from('profiles')
        .select('*')
        .eq('username', username)
        .maybeSingle();
      if (findErr) {
        return res.status(500).json({ message: 'Gagal membaca data akun.' });
      }
      if (!user) {
        return res.status(404).json({ message: 'Akun tidak ditemukan.' });
      }

      const nextActive = typeof req.body?.active === 'boolean' ? req.body.active : user.active;
      if (username === req.posUser.username && !nextActive) {
        return res.status(400).json({ message: 'Tidak dapat menonaktifkan akun yang sedang login.' });
      }

      const nextDisplayName =
        req.body?.displayName !== undefined
          ? String(req.body.displayName).trim().slice(0, 80) || user.display_name
          : user.display_name;

      let nextRole = normalizeUserRole(user.role);
      if (req.body?.role !== undefined) {
        nextRole = normalizeUserRole(req.body.role);
        if (username === req.posUser.username && nextRole !== 'Admin') {
          return res.status(400).json({ message: 'Tidak dapat menurunkan hak akses akun yang sedang login.' });
        }
      }

      const authUpdate = {
        user_metadata: { username, display_name: nextDisplayName, role: nextRole },
        ban_duration: nextActive ? 'none' : '876000h',
      };
      if (newPassword) {
        authUpdate.password = newPassword;
      }

      const { error: authUpdErr } = await admin.auth.admin.updateUserById(user.id, authUpdate);
      if (authUpdErr) {
        return res.status(500).json({ message: 'Gagal memperbarui kredensial akun.' });
      }

      if (newPassword) {
        await admin.from('pos_legacy_credentials').delete().eq('profile_id', user.id);
      }

      const { error: profUpdErr } = await admin
        .from('profiles')
        .update({
          display_name: nextDisplayName,
          role: nextRole,
          active: nextActive,
          updated_at: new Date().toISOString(),
        })
        .eq('id', user.id);
      if (profUpdErr) {
        return res.status(500).json({ message: 'Gagal memperbarui profil akun.' });
      }

      return res.json({ message: 'Akun berhasil diperbarui.' });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    const status = err?.status || 500;
    return res.status(status).json({ message: status < 500 && err?.message ? err.message : 'Gagal mengelola akun.' });
  }
}
