import { createSupabaseUserClient, formatSettingsRowToApi, getSupabaseAdmin } from './_supabase.js';
import { isValidDocId } from './_auth.js';
import { normalizeEmvcoPayload, parseEmvcoTlv } from './qris.js';

export default async function handler(req, res) {
  try {
    const userClient = createSupabaseUserClient(req.posAccessToken);
    const admin = getSupabaseAdmin();

    if (req.method === 'GET') {
      const [{ data: row, error }, { data: sec }] = await Promise.all([
        userClient.from('store_settings').select('*').eq('id', 1).maybeSingle(),
        admin.from('pos_store_secrets').select('dana_webhook_secret_hash').eq('id', 1).maybeSingle(),
      ]);
      if (error) {
        return res.status(500).json({ message: 'Gagal memuat pengaturan toko.' });
      }
      return res.json(formatSettingsRowToApi(row, Boolean(sec?.dana_webhook_secret_hash)));
    }

    if (req.method === 'PUT') {
      if (req.posUser.role !== 'Admin') {
        return res.status(403).json({ message: 'Akses ditolak. Hanya Admin yang dapat mengubah pengaturan toko.' });
      }

      const rawStaticQris = req.body?.staticQrisCode;
      let validatedStaticQris;
      if (rawStaticQris !== undefined) {
        const cleaned = normalizeEmvcoPayload(rawStaticQris);
        if (cleaned) {
          try {
            const parsed = parseEmvcoTlv(cleaned, { validateCrc: true });
            validatedStaticQris = parsed.payload;
          } catch (qErr) {
            return res.status(400).json({ message: `QRIS Statis tidak valid: ${qErr.message}` });
          }
        } else {
          validatedStaticQris = '';
        }
      }

      const { data: curRow } = await userClient.from('store_settings').select('*').eq('id', 1).maybeSingle();
      const cur = curRow || {};

      const storeName = String(req.body?.storeName ?? cur.store_name ?? 'SELLAL').trim().slice(0, 80);
      if (!storeName) {
        return res.status(400).json({ message: 'Nama toko wajib diisi.' });
      }
      const logoAssetId = String(req.body?.logoAssetId ?? cur.logo_asset_id ?? '').trim();
      if (logoAssetId && !isValidDocId(logoAssetId)) {
        return res.status(400).json({ message: 'ID logo tidak valid.' });
      }

      const nextPayload = {
        id: 1,
        store_name: storeName,
        slogan: String(req.body?.slogan ?? cur.slogan ?? '').trim().slice(0, 120),
        owner_name: String(req.body?.ownerName ?? cur.owner_name ?? '').trim().slice(0, 80),
        address: String(req.body?.address ?? cur.address ?? '').trim().slice(0, 250),
        phone: String(req.body?.phone ?? cur.phone ?? '').trim().slice(0, 40),
        social_media: String(req.body?.socialMedia ?? cur.social_media ?? '').trim().slice(0, 120),
        logo_asset_id: logoAssetId,
        paper_width: (req.body?.paperWidth ?? cur.paper_width) === '80mm' ? '80mm' : '58mm',
        show_logo: req.body?.showLogo !== undefined ? Boolean(req.body.showLogo) : cur.show_logo !== false,
        show_address: req.body?.showAddress !== undefined ? Boolean(req.body.showAddress) : cur.show_address !== false,
        show_phone: req.body?.showPhone !== undefined ? Boolean(req.body.showPhone) : cur.show_phone !== false,
        receipt_footer: String(req.body?.receiptFooter ?? cur.receipt_footer ?? '').trim().slice(0, 200),
        thank_you_message: String(req.body?.thankYouMessage ?? cur.thank_you_message ?? '').trim().slice(0, 160),
        additional_info: String(req.body?.additionalInfo ?? cur.additional_info ?? '').trim().slice(0, 200),
        static_qris_code: validatedStaticQris !== undefined ? validatedStaticQris : String(cur.static_qris_code || ''),
        qris_sandbox_mode:
          req.body?.qrisSandboxMode !== undefined ? Boolean(req.body.qrisSandboxMode) : cur.qris_sandbox_mode !== false,
        updated_by: req.posUser.username,
        updated_at: new Date().toISOString(),
      };

      const { data: savedRow, error: saveErr } = await userClient
        .from('store_settings')
        .upsert(nextPayload, { onConflict: 'id' })
        .select('*')
        .single();
      if (saveErr) {
        return res.status(400).json({ message: saveErr.message || 'Gagal menyimpan pengaturan toko.' });
      }

      const { data: sec } = await admin.from('pos_store_secrets').select('dana_webhook_secret_hash').eq('id', 1).maybeSingle();
      return res.json({
        message: 'Pengaturan toko berhasil disimpan.',
        settings: formatSettingsRowToApi(savedRow, Boolean(sec?.dana_webhook_secret_hash)),
      });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    const status = err?.status || 500;
    return res.status(status).json({ message: status < 500 && err?.message ? err.message : 'Gagal menyimpan pengaturan toko.' });
  }
}
