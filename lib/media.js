import crypto from 'crypto';
import { isValidDocId } from './_auth.js';
import { createSupabaseUserClient } from './_supabase.js';

const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_IMAGE_BYTES = 262144;

function verifyMagicBytes(buf, mimeType) {
  if (!buf || buf.length < 12) return false;
  if (mimeType === 'image/png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (mimeType === 'image/jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mimeType === 'image/webp') {
    return (
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

export default async function handler(req, res) {
  try {
    const userClient = createSupabaseUserClient(req.posAccessToken);

    if (req.method === 'GET') {
      const assetId = String(req.params?.assetId || req.query?.id || '').trim();
      if (!isValidDocId(assetId)) {
        return res.status(400).json({ message: 'ID gambar tidak valid.' });
      }
      const { data: asset, error } = await userClient
        .from('media_assets')
        .select('asset_id, mime_type, data_url')
        .eq('asset_id', assetId)
        .maybeSingle();
      if (error) {
        return res.status(500).json({ message: 'Gagal memuat gambar.' });
      }
      if (!asset) {
        return res.status(404).json({ message: 'Gambar tidak ditemukan.' });
      }
      return res.json({
        assetId: asset.asset_id,
        mimeType: asset.mime_type,
        dataUrl: asset.data_url,
      });
    }

    if (req.method === 'POST') {
      if (req.posUser.role !== 'Admin') {
        return res.status(403).json({ message: 'Akses ditolak. Hanya Admin yang dapat mengunggah gambar.' });
      }
      const kind = req.body?.kind === 'logo' ? 'logo' : 'product';
      const mimeType = String(req.body?.mimeType || '').trim().toLowerCase();
      const dataUrl = String(req.body?.dataUrl || '').trim();

      if (!ALLOWED_MIMES.has(mimeType)) {
        return res.status(400).json({ message: 'Format gambar harus PNG, JPG, atau WebP.' });
      }
      const prefix = `data:${mimeType};base64,`;
      if (!dataUrl.startsWith(prefix) || dataUrl.length > 360000) {
        return res.status(400).json({ message: 'Data gambar tidak valid atau melebihi batas ukuran.' });
      }

      const b64 = dataUrl.slice(prefix.length);
      const buf = Buffer.from(b64, 'base64');
      if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
        return res.status(400).json({ message: 'Ukuran gambar terkompresi maksimal 256 KB.' });
      }
      if (!verifyMagicBytes(buf, mimeType)) {
        return res.status(400).json({ message: 'Isi file gambar tidak cocok dengan tipe MIME yang dipilih.' });
      }

      const assetId = `${kind}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const { error: insErr } = await userClient.from('media_assets').insert({
        asset_id: assetId,
        kind,
        mime_type: mimeType,
        data_url: dataUrl,
        size_bytes: buf.length,
        created_by: req.posUser.id,
      });
      if (insErr) {
        return res.status(400).json({ message: insErr.message || 'Gagal menyimpan gambar.' });
      }

      return res.status(201).json({ assetId, mimeType, sizeBytes: buf.length });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    const status = err?.status || 500;
    return res.status(status).json({ message: status < 500 && err?.message ? err.message : 'Gagal memproses gambar.' });
  }
}
