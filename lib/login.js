import {
  createSupabaseAnonClient,
  formatSettingsRowToApi,
  getSupabaseAdmin,
  toInternalAuthEmail,
} from './_supabase.js';
import {
  getTurnstileConfig,
  isValidDocId,
  normalizeUserRole,
  recordAuthEvent,
  verifyPassword,
} from './_auth.js';

async function verifyTurnstileIfEnabled(req, token) {
  const cfg = getTurnstileConfig(req);
  if (!cfg.enabled) return null;

  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) {
    return { status: 403, message: 'Verifikasi keamanan Turnstile gagal atau belum selesai.' };
  }

  const forwardedIp = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const clientIp = forwardedIp || req.ip || req.socket?.remoteAddress || '';
  const verifyParams = new URLSearchParams({
    secret: cfg.secret,
    response: token,
  });
  if (clientIp) verifyParams.set('remoteip', clientIp);

  let verifyResult;
  try {
    const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
      body: verifyParams,
    });
    if (!verifyRes.ok) throw new Error(`siteverify ${verifyRes.status}`);
    verifyResult = await verifyRes.json();
  } catch {
    return { status: 403, message: 'Gagal memverifikasi keamanan Turnstile. Silakan coba lagi.' };
  }

  const verifiedHost = String(verifyResult?.hostname || '').trim().toLowerCase();
  const errorCodes = Array.isArray(verifyResult?.['error-codes']) ? verifyResult['error-codes'] : [];

  if (!verifyResult?.success) {
    if (errorCodes.includes('invalid-input-secret')) {
      return { status: 403, message: 'Secret Key Turnstile (TURNSTILE_SECRET) tidak valid.' };
    }
    if (errorCodes.includes('timeout-or-duplicate')) {
      return { status: 403, message: 'Sesi verifikasi keamanan sudah dipakai/kedaluwarsa. Centang ulang.' };
    }
    return { status: 403, message: 'Verifikasi keamanan Turnstile gagal. Silakan coba lagi.' };
  }

  if (verifyResult?.action !== 'login') {
    return { status: 403, message: 'Aksi verifikasi keamanan tidak sesuai. Silakan muat ulang halaman.' };
  }

  if (!cfg.expectedHostnames.has(verifiedHost)) {
    return {
      status: 403,
      message: `Domain verifikasi (${verifiedHost || '-'}) belum diizinkan pada TURNSTILE_HOSTNAMES server.`,
    };
  }

  return null;
}

async function fetchStoreSettingsForLogin(admin) {
  const [{ data: row }, { data: sec }] = await Promise.all([
    admin.from('store_settings').select('*').eq('id', 1).maybeSingle(),
    admin.from('pos_store_secrets').select('dana_webhook_secret_hash').eq('id', 1).maybeSingle(),
  ]);
  return formatSettingsRowToApi(row, Boolean(sec?.dana_webhook_secret_hash));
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

    const username = String(body?.username || '').trim().toLowerCase();
    const displayName = String(body?.displayName || '').trim().slice(0, 80);
    const password = String(body?.password || '');

    if (!isValidDocId(username) || username.length < 2 || username.length > 40) {
      return res.status(400).json({ message: 'Username Admin harus 2–40 karakter (huruf, angka, _ atau -).' });
    }
    if (!displayName) {
      return res.status(400).json({ message: 'Nama lengkap Admin wajib diisi.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ message: 'Password Admin minimal 6 karakter.' });
    }

    const turnstileErr = await verifyTurnstileIfEnabled(req, body?.['cf-turnstile-response']);
    if (turnstileErr) {
      return res.status(turnstileErr.status).json({ message: turnstileErr.message });
    }

    const admin = getSupabaseAdmin();

    // Pastikan belum ada Admin di database Supabase
    const { data: existingAdmins, error: checkErr } = await admin
      .from('profiles')
      .select('id')
      .eq('role', 'Admin')
      .limit(1);
    if (checkErr) {
      return res.status(503).json({ message: 'Database Supabase tidak dapat diakses sementara.' });
    }
    if (Array.isArray(existingAdmins) && existingAdmins.length > 0) {
      return res.status(409).json({
        message: 'Akun Admin sudah terdaftar. Silakan login menggunakan username dan password.',
      });
    }

    const { data: existingUsername } = await admin
      .from('profiles')
      .select('id')
      .eq('username', username)
      .maybeSingle();
    if (existingUsername) {
      return res.status(409).json({ message: 'Username sudah dipakai.' });
    }

    const authEmail = toInternalAuthEmail(username);
    const { data: createdAuth, error: authErr } = await admin.auth.admin.createUser({
      email: authEmail,
      password,
      email_confirm: true,
      user_metadata: { username, display_name: displayName, role: 'Admin' },
    });
    if (authErr || !createdAuth?.user) {
      return res.status(400).json({ message: authErr?.message || 'Gagal membuat identitas Admin di Supabase Auth.' });
    }

    const nowIso = new Date().toISOString();
    const { error: profErr } = await admin.from('profiles').insert({
      id: createdAuth.user.id,
      username,
      display_name: displayName,
      role: 'Admin',
      active: true,
      auth_email: authEmail,
      created_at: nowIso,
      updated_at: nowIso,
    });
    if (profErr) {
      await admin.auth.admin.deleteUser(createdAuth.user.id).catch(() => {});
      return res.status(409).json({ message: 'Username atau akun Admin sudah terdaftar.' });
    }

    const anonClient = createSupabaseAnonClient();
    const { data: signInData, error: signInErr } = await anonClient.auth.signInWithPassword({
      email: authEmail,
      password,
    });
    if (signInErr || !signInData?.session) {
      return res.status(500).json({ message: 'Akun Admin terbuat, namun gagal memulai sesi Supabase.' });
    }

    const storeSettings = await fetchStoreSettingsForLogin(admin);
    recordAuthEvent('LOGIN_SUCCESS', {
      method: req.method,
      path: req.path,
      username,
      role: 'Admin',
      status: 201,
    });

    res.setHeader('Cache-Control', 'no-store');
    return res.status(201).json({
      id: createdAuth.user.id,
      username,
      displayName,
      role: 'Admin',
      session: {
        access_token: signInData.session.access_token,
        refresh_token: signInData.session.refresh_token,
        expires_at: signInData.session.expires_at,
      },
      storeSettings,
    });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal membuat akun Admin awal.' });
  }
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

    const turnstileErr = await verifyTurnstileIfEnabled(req, body?.['cf-turnstile-response']);
    if (turnstileErr) {
      return res.status(turnstileErr.status).json({ message: turnstileErr.message });
    }

    const username = String(body?.username || '').trim().toLowerCase();
    const password = String(body?.password || '');

    if (!isValidDocId(username) || !password) {
      return res.status(400).json({ message: 'Username dan password wajib diisi.' });
    }

    const admin = getSupabaseAdmin();
    const { data: profile, error: profErr } = await admin
      .from('profiles')
      .select('id, username, display_name, role, active, auth_email')
      .eq('username', username)
      .maybeSingle();

    if (profErr) {
      return res.status(503).json({ message: 'Database Supabase tidak dapat diakses sementara.' });
    }
    if (!profile) {
      recordAuthEvent('LOGIN_FAILED', {
        method: req.method,
        path: req.path,
        username,
        reason: 'USER_NOT_FOUND',
        status: 401,
      });
      return res.status(401).json({ message: 'Username atau password salah!' });
    }
    if (!profile.active) {
      recordAuthEvent('LOGIN_FAILED', {
        method: req.method,
        path: req.path,
        username,
        reason: 'USER_INACTIVE',
        status: 403,
      });
      return res.status(403).json({ message: 'Akun ini sedang dinonaktifkan oleh Admin.' });
    }

    const authEmail = profile.auth_email || toInternalAuthEmail(profile.username);
    const anonClient = createSupabaseAnonClient();
    let { data: signInData, error: signInErr } = await anonClient.auth.signInWithPassword({
      email: authEmail,
      password,
    });

    // Migrasi transparan password hash lama (scrypt) ke Supabase Auth pada login pertama
    if ((signInErr || !signInData?.session)) {
      const { data: legacy } = await admin
        .from('pos_legacy_credentials')
        .select('scrypt_hash')
        .eq('profile_id', profile.id)
        .maybeSingle();

      if (legacy?.scrypt_hash && verifyPassword(password, legacy.scrypt_hash)) {
        const { error: updatePassErr } = await admin.auth.admin.updateUserById(profile.id, { password });
        if (!updatePassErr) {
          await admin.from('pos_legacy_credentials').delete().eq('profile_id', profile.id);
          const retry = await anonClient.auth.signInWithPassword({ email: authEmail, password });
          signInData = retry.data;
          signInErr = retry.error;
        }
      }
    } else {
      // Bersihkan sisa legacy hash jika login langsung berhasil
      await admin.from('pos_legacy_credentials').delete().eq('profile_id', profile.id);
    }

    if (signInErr || !signInData?.session) {
      recordAuthEvent('LOGIN_FAILED', {
        method: req.method,
        path: req.path,
        username,
        reason: 'WRONG_PASSWORD',
        status: 401,
      });
      return res.status(401).json({ message: 'Username atau password salah!' });
    }

    const role = normalizeUserRole(profile.role);
    const storeSettings = await fetchStoreSettingsForLogin(admin);

    recordAuthEvent('LOGIN_SUCCESS', {
      method: req.method,
      path: req.path,
      username: profile.username,
      role,
      status: 200,
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      id: profile.id,
      username: profile.username,
      displayName: profile.display_name,
      role,
      session: {
        access_token: signInData.session.access_token,
        refresh_token: signInData.session.refresh_token,
        expires_at: signInData.session.expires_at,
      },
      storeSettings,
    });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memproses login.' });
  }
}
