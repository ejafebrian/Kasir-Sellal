import { SERVER_TIME, buildWrite, fsCommit, fsGet } from './_firebase.js';
import { hashPassword } from './_auth.js';

export const DEFAULT_STORE_SETTINGS = {
  storeName: 'SELLAL',
  slogan: 'Fried Chicken & Ayam Geprek',
  ownerName: 'Owner SELLAL',
  address: 'Balapulang, Jawa Tengah',
  phone: '0812-0000-0000',
  socialMedia: '@sellal.balapulang',
  logoAssetId: '',
  paperWidth: '58mm',
  showLogo: true,
  showAddress: true,
  showPhone: true,
  receiptFooter: 'Simpan struk ini sebagai bukti pembayaran yang sah',
  thankYouMessage: 'TERIMA KASIH TELAH BERBELANJA',
  additionalInfo: 'Ditunggu kedatangannya kembali!',
  updatedBy: 'system',
};

const DEFAULT_PRODUCTS = [
  { id: 'prod_1', nama: 'Fried Chicken Original', kategori: 'Fried Chicken', deskripsi: 'Ayam goreng tepung renyah gurih original', harga: 12000, stok: 50, minStok: 5, aktif: true },
  { id: 'prod_2', nama: 'Fried Chicken Spicy', kategori: 'Fried Chicken', deskripsi: 'Ayam goreng krispi bumbu pedas spesial', harga: 13000, stok: 50, minStok: 5, aktif: true },
  { id: 'prod_3', nama: 'Ayam Geprek Original', kategori: 'Ayam Geprek', deskripsi: 'Ayam krispi geprek sambal bawang segar', harga: 15000, stok: 40, minStok: 5, aktif: true },
  { id: 'prod_4', nama: 'Ayam Geprek Mozzarella', kategori: 'Ayam Geprek', deskripsi: 'Ayam geprek dengan lelehan keju mozzarella', harga: 20000, stok: 30, minStok: 5, aktif: true },
  { id: 'prod_5', nama: 'Ayam Geprek Sambal Korek', kategori: 'Ayam Geprek', deskripsi: 'Ayam geprek dengan sambal korek ekstra pedas', harga: 16000, stok: 30, minStok: 5, aktif: true },
  { id: 'prod_6', nama: 'Paket Hemat SELLAL (Ayam+Nasi+Es Teh)', kategori: 'Paket Hemat', deskripsi: 'Paket lengkap ayam pilihan, nasi putih, dan es teh', harga: 18000, stok: 30, minStok: 5, aktif: true },
  { id: 'prod_7', nama: 'Nasi Putih', kategori: 'Pelengkap', deskripsi: 'Nasi putih hangat pulen', harga: 5000, stok: 100, minStok: 10, aktif: true },
  { id: 'prod_8', nama: 'Es Teh Manis', kategori: 'Minuman', deskripsi: 'Es teh manis segar', harga: 5000, stok: 100, minStok: 10, aktif: true },
];

export async function ensureInitialStoreSeeded(idToken, firebaseUser) {
  const settingsSnap = await fsGet(idToken, 'store_settings/main');
  if (settingsSnap.exists) {
    return settingsSnap.data;
  }

  const nowIso = new Date().toISOString();
  const writes = [
    buildWrite(
      'store_settings/main',
      {
        ...DEFAULT_STORE_SETTINGS,
        createdAt: SERVER_TIME,
        updatedAt: SERVER_TIME,
      },
      { currentDocument: { exists: false } }
    ),
    buildWrite(
      'pos_users/admin',
      {
        username: 'admin',
        displayName: 'Administrator SELLAL',
        role: 'Admin',
        passwordHash: hashPassword('admin123'),
        active: true,
        createdAt: SERVER_TIME,
        updatedAt: SERVER_TIME,
      },
      { currentDocument: { exists: false } }
    ),
    buildWrite(
      'pos_users/kasir',
      {
        username: 'kasir',
        displayName: 'Kasir 1 SELLAL',
        role: 'Kasir',
        passwordHash: hashPassword('kasir123'),
        active: true,
        createdAt: SERVER_TIME,
        updatedAt: SERVER_TIME,
      },
      { currentDocument: { exists: false } }
    ),
  ];

  for (const p of DEFAULT_PRODUCTS) {
    writes.push(
      buildWrite(
        `products/${p.id}`,
        {
          id: p.id,
          nama: p.nama,
          kategori: p.kategori,
          deskripsi: p.deskripsi,
          harga: p.harga,
          stok: p.stok,
          minStok: p.minStok,
          imageAssetId: '',
          aktif: p.aktif,
          createdAt: SERVER_TIME,
          updatedAt: SERVER_TIME,
        },
        { currentDocument: { exists: false } }
      )
    );
    writes.push(
      buildWrite(
        `stock_logs/log_init_${p.id}`,
        {
          productId: p.id,
          productName: p.nama,
          type: 'initial',
          delta: p.stok,
          stockBefore: 0,
          stockAfter: p.stok,
          note: 'Stok awal menu SELLAL',
          actorUsername: 'system',
          actorUid: firebaseUser.uid,
          transactionId: '',
          createdAtIso: nowIso,
          createdAt: SERVER_TIME,
        },
        { currentDocument: { exists: false } }
      )
    );
  }

  try {
    await fsCommit(idToken, writes);
  } catch (err) {
    if (err.code !== 'ALREADY_EXISTS' && err.status !== 409) {
      throw err;
    }
  }

  const after = await fsGet(idToken, 'store_settings/main');
  return after.exists ? after.data : DEFAULT_STORE_SETTINGS;
}
