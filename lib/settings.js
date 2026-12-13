import { DEFAULT_STORE_SETTINGS, sanitizePublicStoreSettings, withDbRead, withDbTransaction } from './_db.js';
import { isValidDocId } from './_auth.js';
import { normalizeEmvcoPayload, parseEmvcoTlv } from './qris.js';

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const settings = await withDbRead((db) => db.storeSettings || DEFAULT_STORE_SETTINGS);
      return res.json(sanitizePublicStoreSettings(settings));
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

      const updated = await withDbTransaction((db) => {
        const cur = db.storeSettings || { ...DEFAULT_STORE_SETTINGS };
        const storeName = String(req.body?.storeName ?? cur.storeName).trim().slice(0, 80);
        if (!storeName) {
          const err = new Error('Nama toko wajib diisi.');
          err.status = 400;
          throw err;
        }
        const logoAssetId = String(req.body?.logoAssetId ?? cur.logoAssetId ?? '').trim();
        if (logoAssetId && !isValidDocId(logoAssetId)) {
          const err = new Error('ID logo tidak valid.');
          err.status = 400;
          throw err;
        }

        const next = {
          ...cur,
          storeName,
          slogan: String(req.body?.slogan ?? cur.slogan ?? '').trim().slice(0, 120),
          ownerName: String(req.body?.ownerName ?? cur.ownerName ?? '').trim().slice(0, 80),
          address: String(req.body?.address ?? cur.address ?? '').trim().slice(0, 250),
          phone: String(req.body?.phone ?? cur.phone ?? '').trim().slice(0, 40),
          socialMedia: String(req.body?.socialMedia ?? cur.socialMedia ?? '').trim().slice(0, 120),
          logoAssetId,
          paperWidth: req.body?.paperWidth === '80mm' ? '80mm' : '58mm',
          showLogo: req.body?.showLogo !== undefined ? Boolean(req.body.showLogo) : Boolean(cur.showLogo),
          showAddress: req.body?.showAddress !== undefined ? Boolean(req.body.showAddress) : Boolean(cur.showAddress),
          showPhone: req.body?.showPhone !== undefined ? Boolean(req.body.showPhone) : Boolean(cur.showPhone),
          receiptFooter: String(req.body?.receiptFooter ?? cur.receiptFooter ?? '').trim().slice(0, 200),
          thankYouMessage: String(req.body?.thankYouMessage ?? cur.thankYouMessage ?? '').trim().slice(0, 160),
          additionalInfo: String(req.body?.additionalInfo ?? cur.additionalInfo ?? '').trim().slice(0, 200),
          staticQrisCode: validatedStaticQris !== undefined ? validatedStaticQris : String(cur.staticQrisCode || ''),
          qrisSandboxMode:
            req.body?.qrisSandboxMode !== undefined ? Boolean(req.body.qrisSandboxMode) : cur.qrisSandboxMode !== false,
          danaWebhookSecretHash: cur.danaWebhookSecretHash || '',
          updatedBy: req.posUser.username,
          updatedAt: new Date().toISOString(),
        };
        db.storeSettings = next;
        return sanitizePublicStoreSettings(next);
      });

      return res.json({ message: 'Pengaturan toko berhasil disimpan.', settings: updated });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal menyimpan pengaturan toko.' });
  }
}
