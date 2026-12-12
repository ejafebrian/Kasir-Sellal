import { SERVER_TIME, buildWrite, fsCommit, fsGet } from './_firebase.js';
import { DEFAULT_STORE_SETTINGS } from './_seed.js';
import { isValidDocId } from './_auth.js';

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') {
      const snap = await fsGet(req.idToken, 'store_settings/main');
      return res.json(snap.exists ? snap.data : DEFAULT_STORE_SETTINGS);
    }

    if (req.method === 'PUT') {
      if (req.posUser.role !== 'Admin') {
        return res.status(403).json({ message: 'Akses ditolak. Hanya Admin yang dapat mengubah pengaturan toko.' });
      }

      const existing = await fsGet(req.idToken, 'store_settings/main');
      const cur = existing.exists ? existing.data : DEFAULT_STORE_SETTINGS;

      const storeName = String(req.body?.storeName ?? cur.storeName).trim().slice(0, 80);
      const slogan = String(req.body?.slogan ?? cur.slogan ?? '').trim().slice(0, 120);
      const ownerName = String(req.body?.ownerName ?? cur.ownerName ?? '').trim().slice(0, 80);
      const address = String(req.body?.address ?? cur.address ?? '').trim().slice(0, 250);
      const phone = String(req.body?.phone ?? cur.phone ?? '').trim().slice(0, 40);
      const socialMedia = String(req.body?.socialMedia ?? cur.socialMedia ?? '').trim().slice(0, 120);
      const logoAssetId = String(req.body?.logoAssetId ?? cur.logoAssetId ?? '').trim();
      const paperWidth = req.body?.paperWidth === '80mm' ? '80mm' : '58mm';
      const showLogo = req.body?.showLogo !== undefined ? Boolean(req.body.showLogo) : Boolean(cur.showLogo);
      const showAddress = req.body?.showAddress !== undefined ? Boolean(req.body.showAddress) : Boolean(cur.showAddress);
      const showPhone = req.body?.showPhone !== undefined ? Boolean(req.body.showPhone) : Boolean(cur.showPhone);
      const receiptFooter = String(req.body?.receiptFooter ?? cur.receiptFooter ?? '').trim().slice(0, 200);
      const thankYouMessage = String(req.body?.thankYouMessage ?? cur.thankYouMessage ?? '').trim().slice(0, 160);
      const additionalInfo = String(req.body?.additionalInfo ?? cur.additionalInfo ?? '').trim().slice(0, 200);

      if (!storeName) {
        return res.status(400).json({ message: 'Nama toko wajib diisi.' });
      }
      if (logoAssetId && !isValidDocId(logoAssetId)) {
        return res.status(400).json({ message: 'ID logo tidak valid.' });
      }

      const payload = {
        storeName,
        slogan,
        ownerName,
        address,
        phone,
        socialMedia,
        logoAssetId,
        paperWidth,
        showLogo,
        showAddress,
        showPhone,
        receiptFooter,
        thankYouMessage,
        additionalInfo,
        updatedBy: req.posUser.username,
        createdAt: existing.exists ? undefined : SERVER_TIME,
        updatedAt: SERVER_TIME,
      };

      const write = buildWrite(
        'store_settings/main',
        payload,
        existing.exists
          ? {
              preserveCreatedAtRaw: existing.rawFields.createdAt,
              currentDocument: { updateTime: existing.updateTime },
            }
          : { currentDocument: { exists: false } }
      );

      await fsCommit(req.idToken, [write]);
      const refreshed = await fsGet(req.idToken, 'store_settings/main');
      return res.json({
        message: 'Pengaturan toko berhasil disimpan.',
        settings: refreshed.exists ? refreshed.data : payload,
      });
    }

    return res.status(405).json({ message: 'Method tidak diizinkan' });
  } catch (err) {
    console.error('Settings API error:', err);
    return res.status(err.status || 500).json({ message: err.message || 'Gagal menyimpan pengaturan toko.' });
  }
}
