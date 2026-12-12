import { isValidDocId } from './_auth.js';
import { DEFAULT_STORE_SETTINGS, mutateDb, readDb } from './_db.js';

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const db = await readDb();
      return res.json(db.storeSettings || { ...DEFAULT_STORE_SETTINGS });
    }

    if (req.method === 'PUT') {
      if (req.posUser.role !== 'Admin') {
        return res.status(403).json({ message: 'Akses ditolak. Hanya Admin yang dapat mengubah pengaturan toko.' });
      }

      const updated = await mutateDb((db) => {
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

        const nextPayload = {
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
          updatedBy: req.posUser.username,
          updatedAt: new Date().toISOString(),
        };

        db.storeSettings = nextPayload;
        return nextPayload;
      });

      return res.json({
        message: 'Pengaturan toko berhasil disimpan.',
        settings: updated,
      });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal menyimpan pengaturan toko.' });
  }
}
