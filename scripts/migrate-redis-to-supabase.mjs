import crypto from 'crypto';
import fs from 'fs';
import { getMediaAsset, isRemoteDbConfigured, withDbRead } from '../lib/_db.js';
import {
  checkSupabaseSchemaReady,
  getSupabaseAdmin,
  isSupabaseConfigured,
  toInternalAuthEmail,
} from '../lib/_supabase.js';
import { normalizeUserRole } from '../lib/_auth.js';

function getJakartaDateKey(isoStr) {
  const d = isoStr ? new Date(isoStr) : new Date();
  if (Number.isNaN(d.getTime())) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  }
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

export async function runRedisToSupabaseMigration({ backupPath = '/tmp/redis-backup-sellal.json' } = {}) {
  if (!isSupabaseConfigured()) {
    throw new Error('SUPABASE_URL, SUPABASE_ANON_KEY, atau SUPABASE_SERVICE_ROLE_KEY belum diatur.');
  }

  const schemaStatus = await checkSupabaseSchemaReady();
  if (!schemaStatus.ready) {
    throw new Error(`Skema Supabase belum siap (${schemaStatus.reason}): ${schemaStatus.message || 'Jalankan supabase/schema.sql terlebih dahulu.'}`);
  }

  if (!isRemoteDbConfigured() && !fs.existsSync(backupPath)) {
    throw new Error('Redis tidak terkonfigurasi dan file backup tidak ditemukan.');
  }

  // 1. Ambil snapshot & pastikan backup tersimpan sebelum menulis ke Supabase
  let snapshot;
  let mediaAssets = {};

  if (isRemoteDbConfigured()) {
    snapshot = await withDbRead((db) => structuredClone(db));
    const mediaIds = new Set();
    if (snapshot.storeSettings?.logoAssetId) mediaIds.add(snapshot.storeSettings.logoAssetId);
    for (const p of snapshot.products || []) {
      if (p.imageAssetId) mediaIds.add(p.imageAssetId);
    }
    for (const id of mediaIds) {
      const asset = await getMediaAsset(id);
      if (asset) mediaAssets[id] = asset;
    }
    fs.writeFileSync(
      backupPath,
      JSON.stringify({ backedUpAt: new Date().toISOString(), source: 'redis:sellal:db:v2', db: snapshot, mediaAssets }, null, 2),
      { mode: 0o600 }
    );
  } else {
    const parsedBackup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    snapshot = parsedBackup.db;
    mediaAssets = parsedBackup.mediaAssets || {};
  }

  const admin = getSupabaseAdmin();

  // 2. Sinkronkan Auth users + public.profiles + legacy scrypt hash (tanpa mereset password user lama)
  const { data: existingAuthData, error: listAuthErr } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
  if (listAuthErr) throw listAuthErr;
  const authByEmail = new Map((existingAuthData?.users || []).map((u) => [String(u.email || '').toLowerCase(), u]));

  const profileIdByUsername = new Map();
  for (const u of snapshot.users || []) {
    const username = String(u.username || '').trim().toLowerCase();
    if (!username) continue;
    const role = normalizeUserRole(u.role);
    const displayName = String(u.displayName || username).trim();
    const authEmail = toInternalAuthEmail(username);

    let authUser = authByEmail.get(authEmail);
    if (!authUser) {
      const tempRandomPassword = crypto.randomBytes(32).toString('base64url');
      const { data: createdAuth, error: createAuthErr } = await admin.auth.admin.createUser({
        email: authEmail,
        password: tempRandomPassword,
        email_confirm: true,
        user_metadata: { username, display_name: displayName, role },
      });
      if (createAuthErr) throw createAuthErr;
      authUser = createdAuth.user;
      authByEmail.set(authEmail, authUser);
    }

    const { error: profErr } = await admin.from('profiles').upsert({
      id: authUser.id,
      username,
      display_name: displayName,
      role,
      active: u.active !== false,
      auth_email: authEmail,
      created_at: u.createdAt || new Date().toISOString(),
      updated_at: u.updatedAt || new Date().toISOString(),
    }, { onConflict: 'id' });
    if (profErr) throw profErr;

    if (u.passwordHash) {
      const { error: legErr } = await admin.from('pos_legacy_credentials').upsert({
        profile_id: authUser.id,
        scrypt_hash: u.passwordHash,
      }, { onConflict: 'profile_id' });
      if (legErr) throw legErr;
    }

    profileIdByUsername.set(username, authUser.id);
  }

  // 3. Migrasikan media_assets
  for (const asset of Object.values(mediaAssets)) {
    const creatorId = asset.createdBy ? profileIdByUsername.get(String(asset.createdBy).toLowerCase()) || null : null;
    const { error: mErr } = await admin.from('media_assets').upsert({
      asset_id: asset.assetId,
      kind: asset.kind === 'logo' ? 'logo' : 'product',
      mime_type: asset.mimeType,
      data_url: asset.dataUrl,
      size_bytes: Number(asset.sizeBytes) || Buffer.byteLength(asset.dataUrl || ''),
      created_by: creatorId,
    }, { onConflict: 'asset_id' });
    if (mErr) throw mErr;
  }

  // 4. Migrasikan store_settings & pos_store_secrets
  const st = snapshot.storeSettings || {};
  const { error: stErr } = await admin.from('store_settings').upsert({
    id: 1,
    store_name: st.storeName || 'SELLAL',
    slogan: st.slogan || 'Fried Chicken & Ayam Geprek',
    owner_name: st.ownerName || 'Owner SELLAL',
    address: st.address || '',
    phone: st.phone || '',
    social_media: st.socialMedia || '',
    logo_asset_id: st.logoAssetId || '',
    paper_width: st.paperWidth === '80mm' ? '80mm' : '58mm',
    show_logo: st.showLogo !== false,
    show_address: st.showAddress !== false,
    show_phone: st.showPhone !== false,
    receipt_footer: st.receiptFooter || '',
    thank_you_message: st.thankYouMessage || '',
    additional_info: st.additionalInfo || '',
    static_qris_code: st.staticQrisCode || '',
    qris_sandbox_mode: st.qrisSandboxMode !== false,
    updated_by: st.updatedBy || 'migration',
    updated_at: st.updatedAt || new Date().toISOString(),
  }, { onConflict: 'id' });
  if (stErr) throw stErr;

  const { error: secErr } = await admin.from('pos_store_secrets').upsert({
    id: 1,
    dana_webhook_secret_hash: st.danaWebhookSecretHash || '',
    updated_at: new Date().toISOString(),
  }, { onConflict: 'id' });
  if (secErr) throw secErr;

  // 5. Migrasikan categories & products
  const categoryNames = [...new Set((snapshot.products || []).map((p) => String(p.kategori || 'Fried Chicken').trim()).filter(Boolean))];
  for (const name of categoryNames) {
    const { error: cErr } = await admin.from('categories').upsert({ name }, { onConflict: 'name' });
    if (cErr) throw cErr;
  }
  const { data: catRows, error: catListErr } = await admin.from('categories').select('id, name');
  if (catListErr) throw catListErr;
  const catIdByName = new Map((catRows || []).map((c) => [c.name, c.id]));

  const productIds = new Set();
  for (const p of snapshot.products || []) {
    productIds.add(p.id);
    const { error: pErr } = await admin.from('products').upsert({
      id: p.id,
      nama: p.nama,
      category_id: catIdByName.get(p.kategori) || null,
      kategori: p.kategori || 'Fried Chicken',
      deskripsi: p.deskripsi || '',
      harga: Math.round(Number(p.harga) || 0),
      stok: Math.max(0, Math.round(Number(p.stok) || 0)),
      min_stok: Math.max(0, Math.round(Number(p.minStok ?? 5))),
      image_asset_id: p.imageAssetId || '',
      aktif: p.aktif !== false,
      created_at: p.createdAt || new Date().toISOString(),
      updated_at: p.updatedAt || new Date().toISOString(),
    }, { onConflict: 'id' });
    if (pErr) throw pErr;
  }

  // 6. Migrasikan transactions & transaction_items
  const txIds = new Set();
  for (const t of snapshot.transactions || []) {
    txIds.add(t.id);
    const kasirName = String(t.kasir || '').trim().toLowerCase();
    const cashierId = profileIdByUsername.get(kasirName) || null;
    const dateKey = /^\d{4}-\d{2}-\d{2}$/.test(String(t.dateKey || '')) ? t.dateKey : getJakartaDateKey(t.createdAtIso);

    const { error: tErr } = await admin.from('transactions').upsert({
      id: t.id,
      tx_number: t.txNumber || t.id,
      client_tx_id: t.clientTxId || t.id.replace(/^tx_/, ''),
      cashier_id: cashierId,
      kasir: t.kasir || 'kasir',
      pelanggan: t.pelanggan || '-',
      subtotal: Math.round(Number(t.subtotal) || 0),
      diskon: Math.round(Number(t.diskon) || 0),
      total: Math.round(Number(t.total) || 0),
      bayar: Math.round(Number(t.bayar) || 0),
      kembalian: Math.round(Number(t.kembalian) || 0),
      metode: t.metode || 'Tunai',
      payment_proof: t.paymentProof || null,
      total_item: Math.max(1, Math.round(Number(t.totalItem) || 1)),
      date_key: dateKey,
      created_at_iso: t.createdAtIso || new Date().toISOString(),
    }, { onConflict: 'id' });
    if (tErr) throw tErr;

    const { error: delItemsErr } = await admin.from('transaction_items').delete().eq('transaction_id', t.id);
    if (delItemsErr) throw delItemsErr;

    const itemsRows = (t.items || []).map((it) => ({
      transaction_id: t.id,
      product_id: it.id && productIds.has(it.id) ? it.id : null,
      nama: it.nama || 'Item',
      kategori: it.kategori || '',
      harga: Math.round(Number(it.harga) || 0),
      qty: Math.max(1, Math.round(Number(it.qty) || 1)),
      subtotal: Math.round(Number(it.subtotal) || 0),
    }));
    if (itemsRows.length > 0) {
      const { error: tiErr } = await admin.from('transaction_items').insert(itemsRows);
      if (tiErr) throw tiErr;
    }
  }

  // 7. Migrasikan stock_logs
  for (const log of snapshot.stockLogs || []) {
    const actorName = String(log.actorUsername || '').trim().toLowerCase();
    const { error: lErr } = await admin.from('stock_logs').upsert({
      id: log.id,
      product_id: log.productId && productIds.has(log.productId) ? log.productId : null,
      product_name: log.productName || '',
      type: log.type || 'adjustment',
      delta: Math.round(Number(log.delta) || 0),
      stock_before: Math.max(0, Math.round(Number(log.stockBefore) || 0)),
      stock_after: Math.max(0, Math.round(Number(log.stockAfter) || 0)),
      note: log.note || '',
      actor_id: profileIdByUsername.get(actorName) || null,
      actor_username: log.actorUsername || 'system',
      transaction_id: log.transactionId && txIds.has(log.transactionId) ? log.transactionId : null,
      created_at_iso: log.createdAtIso || new Date().toISOString(),
    }, { onConflict: 'id' });
    if (lErr) throw lErr;
  }

  // 8. Migrasikan qris_intents & dana_notifications
  const intentIds = new Set();
  for (const q of snapshot.qrisIntents || []) {
    intentIds.add(q.id);
    const { error: qErr } = await admin.from('qris_intents').upsert({
      id: q.id,
      client_tx_id: q.clientTxId,
      cashier_id: profileIdByUsername.get(String(q.kasir || '').toLowerCase()) || null,
      kasir: q.kasir || '',
      pelanggan: q.pelanggan || '-',
      items: q.items || [],
      subtotal: Math.round(Number(q.subtotal) || 0),
      diskon: Math.round(Number(q.diskon) || 0),
      amount: Math.max(1, Math.round(Number(q.amount) || 1)),
      dynamic_qris: q.dynamicQris || '',
      crc: q.crc || '',
      merchant_name: q.merchantName || '',
      merchant_city: q.merchantCity || '',
      is_sandbox_template: Boolean(q.isSandboxTemplate),
      status: q.status || 'pending',
      created_at_iso: q.createdAtIso || new Date().toISOString(),
      updated_at_iso: q.updatedAtIso || new Date().toISOString(),
      paid_at_iso: q.paidAtIso || null,
      transaction_id: q.transactionId && txIds.has(q.transactionId) ? q.transactionId : null,
      tx_number: q.txNumber || null,
      dana_notification: q.danaNotification || null,
    }, { onConflict: 'id' });
    if (qErr) throw qErr;
  }

  for (const dn of snapshot.danaNotifications || []) {
    const { error: dnErr } = await admin.from('dana_notifications').upsert({
      id: dn.id,
      source: dn.source || 'dana-webhook',
      package_name: dn.packageName || '',
      amount: Math.max(0, Math.round(Number(dn.amount) || 0)),
      sender: dn.sender || '',
      summary_text: dn.summaryText || '',
      status: dn.status || 'unmatched',
      reason: dn.reason || '',
      intent_id: dn.intentId && intentIds.has(dn.intentId) ? dn.intentId : null,
      transaction_id: dn.transactionId && txIds.has(dn.transactionId) ? dn.transactionId : null,
      tx_number: dn.txNumber || '',
      received_at_iso: dn.receivedAtIso || new Date().toISOString(),
    }, { onConflict: 'id' });
    if (dnErr) throw dnErr;
  }

  // 9. Verifikasi jumlah record sebelum vs sesudah
  const [
    { count: supaProfiles },
    { count: supaCategories },
    { count: supaProducts },
    { count: supaTx },
    { count: supaTxItems },
    { count: supaStockLogs },
    { count: supaMedia },
    { count: supaQris },
    { count: supaDana },
  ] = await Promise.all([
    admin.from('profiles').select('*', { count: 'exact', head: true }),
    admin.from('categories').select('*', { count: 'exact', head: true }),
    admin.from('products').select('*', { count: 'exact', head: true }),
    admin.from('transactions').select('*', { count: 'exact', head: true }),
    admin.from('transaction_items').select('*', { count: 'exact', head: true }),
    admin.from('stock_logs').select('*', { count: 'exact', head: true }),
    admin.from('media_assets').select('*', { count: 'exact', head: true }),
    admin.from('qris_intents').select('*', { count: 'exact', head: true }),
    admin.from('dana_notifications').select('*', { count: 'exact', head: true }),
  ]);

  const sourceCounts = {
    users: (snapshot.users || []).length,
    categories: categoryNames.length,
    products: (snapshot.products || []).length,
    transactions: (snapshot.transactions || []).length,
    transactionItems: (snapshot.transactions || []).reduce((s, t) => s + (t.items?.length || 0), 0),
    stockLogs: (snapshot.stockLogs || []).length,
    mediaAssets: Object.keys(mediaAssets).length,
    qrisIntents: (snapshot.qrisIntents || []).length,
    danaNotifications: (snapshot.danaNotifications || []).length,
  };

  const targetCounts = {
    profiles: supaProfiles || 0,
    categories: supaCategories || 0,
    products: supaProducts || 0,
    transactions: supaTx || 0,
    transactionItems: supaTxItems || 0,
    stockLogs: supaStockLogs || 0,
    mediaAssets: supaMedia || 0,
    qrisIntents: supaQris || 0,
    danaNotifications: supaDana || 0,
  };

  return { backupPath, sourceCounts, targetCounts };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runRedisToSupabaseMigration()
    .then((res) => {
      console.log('MIGRATION_COMPLETE:', JSON.stringify(res, null, 2));
    })
    .catch((err) => {
      console.error('MIGRATION_FAILED:', err.message);
      process.exitCode = 1;
    });
}
