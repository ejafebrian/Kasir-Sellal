import crypto from 'crypto';
import { SERVER_TIME, buildWrite, fsCommit, fsGet } from './_firebase.js';
import { isValidDocId } from './_auth.js';

const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_IMAGE_BYTES = 262144; // 256 KB compressed asset limit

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
    if (req.method === 'GET') {
      const assetId = String(req.params?.assetId || req.query?.id || '').trim();
      if (!isValidDocId(assetId)) {
        return res.status(400).json({ message: 'ID gambar tidak valid.' });
      }
      const snap = await fsGet(req.idToken, `media_assets/${assetId}`);
      if (!snap.exists) {
        return res.status(404).json({ message: 'Gambar tidak ditemukan.' });
      }
      return res.json({
        assetId: snap.data.assetId,
        mimeType: snap.data.mimeType,
        dataUrl: snap.data.dataUrl,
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
      const payload = {
        assetId,
        kind,
        mimeType,
        dataUrl,
        sizeBytes: buf.length,
        createdBy: req.posUser.username,
        createdAt: SERVER_TIME,
        updatedAt: SERVER_TIME,
      };

      await fsCommit(req.idToken, [
        buildWrite(`media_assets/${assetId}`, payload, { currentDocument: { exists: false } }),
      ]);

      return res.status(201).json({ assetId, mimeType, sizeBytes: buf.length });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    console.error('Media API error:', err);
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memproses gambar.' });
  }
}
