import {
  initFirebaseClient,
  watchAuthState,
  signInWithGoogle,
  signOutGoogle,
  getCurrentIdToken,
} from './firebaseClient.js';
import {
  rupiah,
  formatDateTimeId,
  emojiFor,
  showToast,
  showConfirm,
  compressImageFile,
  safeImageDataUrl,
} from './utils.js';
import { renderReceiptElement, DEFAULT_SELLAL_LOGO_SVG } from './receipt.js';
import { printerService } from './printer.js';

const state = {
  firebaseUser: null,
  posUser: null,
  posToken: null,
  storeSettings: {},
  logoDataUrl: '',
  mediaCache: new Map(), // assetId -> dataUrl
  products: [],
  cart: [],
  editProductId: null,
  pendingProductImage: null, // { dataUrl, mimeType } or null
  removeProductImage: false,
  pendingLogoImage: null,
  removeLogoImage: false,
  laporan: null,
  stockLogs: [],
  stockAdjustProduct: null,
  currentReceiptTx: null,
  currentDetailTx: null,
  isCheckingOut: false,
  activeCheckoutClientTxId: null,
};

const el = (id) => document.getElementById(id);

function setLoading(active) {
  el('globalLoadingBar').classList.toggle('hidden', !active);
}

async function apiFetch(url, options = {}) {
  const idToken = await getCurrentIdToken();
  if (!idToken) {
    throw new Error('Koneksi cloud terputus. Silakan login Google kembali.');
  }
  const headers = {
    Authorization: `Bearer ${idToken}`,
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(state.posToken ? { 'X-POS-Token': state.posToken } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(url, { ...options, headers });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }
  if (!res.ok) {
    const err = new Error(data?.message || `Request gagal (${res.status})`);
    err.status = res.status;
    err.code = data?.code;
    err.payload = data;
    throw err;
  }
  return data;
}

async function loadMediaAsset(assetId) {
  if (!assetId) return '';
  if (state.mediaCache.has(assetId)) return state.mediaCache.get(assetId);
  try {
    const data = await apiFetch(`/api/media/${encodeURIComponent(assetId)}`);
    const safe = safeImageDataUrl(data?.dataUrl);
    if (safe) {
      state.mediaCache.set(assetId, safe);
      return safe;
    }
  } catch {
    // Ignore missing asset
  }
  return '';
}

function renderBrandLogoInto(container, dataUrl) {
  if (!container) return;
  container.textContent = '';
  const safe = safeImageDataUrl(dataUrl);
  if (safe) {
    const img = document.createElement('img');
    img.src = safe;
    img.alt = state.storeSettings.storeName || 'SELLAL';
    container.appendChild(img);
  } else {
    container.innerHTML = DEFAULT_SELLAL_LOGO_SVG;
  }
}

async function applyStoreBranding() {
  const s = state.storeSettings || {};
  el('headerStoreName').textContent = s.storeName || 'SELLAL';
  el('headerStoreSlogan').textContent = s.slogan || 'Fried Chicken & Ayam Geprek';
  el('loginStoreTitle').textContent = s.storeName || 'SELLAL';
  el('loginStoreSlogan').textContent = s.slogan || 'Fried Chicken & Ayam Geprek';

  if (s.logoAssetId) {
    state.logoDataUrl = await loadMediaAsset(s.logoAssetId);
  } else {
    state.logoDataUrl = '';
  }

  renderBrandLogoInto(el('headerLogoWrap'), state.logoDataUrl);
  renderBrandLogoInto(el('loginLogoBox'), state.logoDataUrl);
  el('printerModalPaper').textContent = s.paperWidth === '80mm' ? '80 mm' : '58 mm';
}

// --- CLOUD & LOGIN FLOW ---
async function handleCloudUser(user) {
  state.firebaseUser = user;
  const badge = el('cloudBadge');
  const connectSec = el('cloudConnectSection');
  const unauthSec = el('cloudUnauthorizedSection');
  const loginForm = el('loginForm');

  if (!user) {
    state.posUser = null;
    state.posToken = null;
    badge.className = 'cloud-pill warn';
    badge.textContent = 'Cloud Belum Terhubung';
    connectSec.classList.remove('hidden');
    unauthSec.classList.add('hidden');
    loginForm.classList.add('hidden');
    el('app').classList.add('hidden');
    el('loginPage').classList.remove('hidden');
    el('mobileCartBar').classList.add('hidden');
    renderBrandLogoInto(el('loginLogoBox'), '');
    return;
  }

  badge.className = 'cloud-pill warn';
  badge.textContent = 'Memeriksa akses toko...';
  connectSec.classList.add('hidden');
  unauthSec.classList.add('hidden');

  try {
    setLoading(true);
    const boot = await apiFetch('/api/bootstrap', { method: 'POST' });
    state.storeSettings = boot.storeSettings || {};
    await applyStoreBranding();

    badge.className = 'cloud-pill ok';
    badge.textContent = `Cloud Terhubung: ${user.email}`;
    loginForm.classList.remove('hidden');
  } catch (err) {
    if (err.code === 'NOT_STORE_MEMBER' || err.status === 403) {
      badge.className = 'cloud-pill warn';
      badge.textContent = 'Akses Google Dibatasi';
      el('unauthEmailInfo').textContent = `Email: ${user.email}`;
      el('unauthUidField').value = user.uid;
      unauthSec.classList.remove('hidden');
      loginForm.classList.add('hidden');
    } else {
      badge.className = 'cloud-pill warn';
      badge.textContent = 'Gagal terhubung ke Cloud';
      connectSec.classList.remove('hidden');
      showToast(err.message, 'error');
    }
  } finally {
    setLoading(false);
  }
}

async function handlePosLogin(e) {
  e.preventDefault();
  const username = el('loginUsername').value.trim();
  const password = el('loginPassword').value;
  if (!username || !password) {
    showToast('Username dan password wajib diisi.', 'warning');
    return;
  }

  const btn = el('btnLoginSubmit');
  btn.disabled = true;
  btn.textContent = 'Memeriksa...';
  try {
    setLoading(true);
    const data = await apiFetch('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    state.posUser = {
      username: data.username,
      displayName: data.displayName,
      role: data.role,
    };
    state.posToken = data.posToken;

    el('loginPassword').value = '';
    el('loginPage').classList.add('hidden');
    el('app').classList.remove('hidden');
    el('infoUser').textContent = `${data.displayName || data.username} (${data.role})`;
    el('namaKasir').textContent = `Kasir: ${data.username}`;

    const isAdmin = data.role === 'Admin';
    el('tabProduk').classList.toggle('hidden', !isAdmin);
    el('tabPengaturan').classList.toggle('hidden', !isAdmin);

    await refreshSettings();
    await loadProduk();
    await loadLaporan();
    gantiTab('kasir');
    showToast(`Selamat datang, ${data.displayName || data.username}!`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Masuk Kasir 🍗';
    setLoading(false);
  }
}

async function logoutPos() {
  const ok = await showConfirm({
    title: 'Keluar dari Sesi Kasir?',
    message: 'Sesi kasir akan ditutup dan keranjang yang belum dibayar akan dikosongkan.',
    confirmText: 'Ya, Logout',
  });
  if (!ok) return;
  state.posUser = null;
  state.posToken = null;
  state.cart = [];
  renderCart();
  el('app').classList.add('hidden');
  el('mobileCartBar').classList.add('hidden');
  el('loginPage').classList.remove('hidden');
  showToast('Anda telah keluar dari sesi kasir.', 'info');
}

// --- NAVIGATION ---
function gantiTab(tab) {
  if ((tab === 'produk' || tab === 'pengaturan') && state.posUser?.role !== 'Admin') {
    showToast('Akses ditolak: fitur ini khusus Admin.', 'error');
    return;
  }
  const map = {
    kasir: ['tabKasir', 'panelKasir'],
    produk: ['tabProduk', 'panelProduk'],
    laporan: ['tabLaporan', 'panelLaporan'],
    pengaturan: ['tabPengaturan', 'panelPengaturan'],
  };
  for (const [k, [tId, pId]] of Object.entries(map)) {
    el(tId).classList.toggle('active', k === tab);
    el(pId).classList.toggle('hidden', k !== tab);
  }
  if (tab === 'produk') {
    loadProduk(true);
    loadStockLogs();
  } else if (tab === 'laporan') {
    loadLaporan();
  } else if (tab === 'pengaturan') {
    populateSettingsForm();
    loadUsers();
    loadMembers();
  }
}

// --- PRODUCTS & KASIR GRID ---
async function loadProduk(forceAll = false) {
  try {
    setLoading(true);
    const activeOnly = !forceAll && state.posUser?.role !== 'Admin' ? '?activeOnly=1' : '';
    const items = await apiFetch(`/api/produk${activeOnly}`);
    state.products = Array.isArray(items) ? items : [];
    renderKasirGrid();
    if (state.posUser?.role === 'Admin') {
      renderAdminProductsTable();
      populateStockFilterOptions();
      renderLowStockBanner();
    }
    // Preload product thumbnails asynchronously
    const assetIds = [...new Set(state.products.map((p) => p.imageAssetId).filter(Boolean))];
    if (assetIds.length > 0) {
      await Promise.all(assetIds.map((id) => loadMediaAsset(id)));
      renderKasirGrid();
      if (state.posUser?.role === 'Admin') renderAdminProductsTable();
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setLoading(false);
  }
}

function renderKasirGrid() {
  const container = el('listProduk');
  container.textContent = '';

  const q = el('cari').value.trim().toLowerCase();
  const kat = el('kategori').value;

  const visible = state.products.filter(
    (p) =>
      p.aktif !== false &&
      (p.nama || '').toLowerCase().includes(q) &&
      (kat === 'Semua' || p.kategori === kat)
  );

  if (visible.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.style.gridColumn = '1 / -1';
    empty.textContent = q || kat !== 'Semua'
      ? 'Tidak ada menu yang sesuai dengan pencarian/kategori.'
      : 'Belum ada menu aktif yang tersedia.';
    container.appendChild(empty);
    return;
  }

  for (const p of visible) {
    const card = document.createElement('div');
    const isOut = p.stok <= 0;
    const isLow = !isOut && p.stok <= (p.minStok ?? 5);
    card.className = 'product' + (isOut ? ' out-of-stock' : '');

    const badge = document.createElement('span');
    badge.className = isOut ? 'badge' : isLow ? 'badge warn' : 'badge ok';
    badge.textContent = isOut ? 'HABIS' : isLow ? `Menipis: ${p.stok}` : `Stok: ${p.stok}`;
    card.appendChild(badge);

    const cachedUrl = p.imageAssetId ? safeImageDataUrl(state.mediaCache.get(p.imageAssetId)) : '';
    if (cachedUrl) {
      const img = document.createElement('img');
      img.className = 'product-thumb';
      img.src = cachedUrl;
      img.alt = p.nama;
      card.appendChild(img);
    } else {
      const emoji = document.createElement('div');
      emoji.className = 'emoji';
      emoji.textContent = emojiFor(p.nama);
      card.appendChild(emoji);
    }

    const title = document.createElement('b');
    title.textContent = p.nama;
    card.appendChild(title);

    const cat = document.createElement('small');
    cat.style.color = '#6B7280';
    cat.textContent = p.kategori;
    card.appendChild(cat);

    const price = document.createElement('b');
    price.style.color = 'var(--red)';
    price.style.marginTop = '4px';
    price.textContent = rupiah(p.harga);
    card.appendChild(price);

    card.addEventListener('click', () => addToCart(p.id));
    container.appendChild(card);
  }
}

function renderLowStockBanner() {
  const banner = el('lowStockBanner');
  const low = state.products.filter((p) => p.aktif !== false && p.stok <= (p.minStok ?? 5));
  if (low.length === 0) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  banner.textContent = `⚠️ Peringatan Stok Menipis/Habis (${low.length} produk): ${low
    .slice(0, 5)
    .map((p) => `${p.nama} (${p.stok})`)
    .join(', ')}${low.length > 5 ? ', ...' : ''}`;
}

// --- CART & CHECKOUT ---
function addToCart(productId) {
  const p = state.products.find((x) => x.id === productId);
  if (!p) return;
  if (!p.aktif) {
    showToast('Produk sedang nonaktif.', 'warning');
    return;
  }
  if (p.stok <= 0) {
    showToast(`Stok "${p.nama}" habis!`, 'error');
    return;
  }
  const existing = state.cart.find((c) => c.id === productId);
  if (existing) {
    if (existing.qty >= p.stok) {
      showToast(`Maksimal stok tersedia untuk "${p.nama}" adalah ${p.stok}.`, 'warning');
      return;
    }
    existing.qty += 1;
  } else {
    state.cart.push({ id: p.id, nama: p.nama, harga: p.harga, qty: 1 });
  }
  state.activeCheckoutClientTxId = null;
  renderCart();
}

function updateCartQty(idx, delta) {
  const item = state.cart[idx];
  if (!item) return;
  const prod = state.products.find((p) => p.id === item.id);
  const nextQty = item.qty + delta;
  if (nextQty <= 0) {
    state.cart.splice(idx, 1);
  } else if (prod && nextQty > prod.stok) {
    showToast(`Stok "${item.nama}" tersisa ${prod.stok}.`, 'warning');
    return;
  } else {
    item.qty = nextQty;
  }
  state.activeCheckoutClientTxId = null;
  renderCart();
}

function removeCartItem(idx) {
  state.cart.splice(idx, 1);
  state.activeCheckoutClientTxId = null;
  renderCart();
}

function getCartTotals() {
  const subtotal = state.cart.reduce((sum, c) => sum + c.harga * c.qty, 0);
  const rawDiskon = Math.max(0, Math.round(Number(el('diskon').value) || 0));
  const diskon = Math.min(rawDiskon, subtotal);
  const total = Math.max(0, subtotal - diskon);
  const metode = el('metode').value;
  const rawBayar = Math.max(0, Math.round(Number(el('bayar').value) || 0));
  const bayar = metode === 'Tunai' ? rawBayar : (rawBayar > 0 ? rawBayar : total);
  const kembalian = Math.max(0, bayar - total);
  return { subtotal, rawDiskon, diskon, total, metode, rawBayar, bayar, kembalian };
}

function renderCart() {
  const container = el('keranjang');
  container.textContent = '';

  if (state.cart.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.style.padding = '16px';
    empty.textContent = 'Keranjang kosong. Klik menu untuk menambahkan pesanan.';
    container.appendChild(empty);
  } else {
    state.cart.forEach((c, idx) => {
      const row = document.createElement('div');
      row.className = 'cart-item';

      const info = document.createElement('div');
      info.style.minWidth = '0';
      const title = document.createElement('b');
      title.style.fontSize = '13.5px';
      title.textContent = `${emojiFor(c.nama)} ${c.nama}`;
      const sub = document.createElement('div');
      sub.style.fontSize = '12px';
      sub.style.color = '#6B7280';
      sub.textContent = `${rupiah(c.harga)} x ${c.qty}`;
      info.appendChild(title);
      info.appendChild(sub);

      const controls = document.createElement('div');
      controls.className = 'qty';

      const btnMinus = document.createElement('button');
      btnMinus.type = 'button';
      btnMinus.textContent = '-';
      btnMinus.addEventListener('click', () => updateCartQty(idx, -1));

      const qtyVal = document.createElement('b');
      qtyVal.textContent = String(c.qty);
      qtyVal.style.minWidth = '18px';
      qtyVal.style.textAlign = 'center';

      const btnPlus = document.createElement('button');
      btnPlus.type = 'button';
      btnPlus.textContent = '+';
      btnPlus.addEventListener('click', () => updateCartQty(idx, 1));

      const lineTotal = document.createElement('b');
      lineTotal.style.minWidth = '68px';
      lineTotal.style.textAlign = 'right';
      lineTotal.style.fontSize = '12.5px';
      lineTotal.textContent = rupiah(c.harga * c.qty);

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.textContent = '🗑️';
      btnDel.title = 'Hapus item';
      btnDel.addEventListener('click', () => removeCartItem(idx));

      controls.append(btnMinus, qtyVal, btnPlus, lineTotal, btnDel);
      row.append(info, controls);
      container.appendChild(row);
    });
  }

  const t = getCartTotals();
  el('subtotal').textContent = rupiah(t.subtotal);
  el('total').textContent = rupiah(t.total);
  el('kembalian').textContent = rupiah(t.kembalian);

  const errEl = el('checkoutValidationMsg');
  let errText = '';
  if (t.rawDiskon > t.subtotal) {
    errText = 'Diskon tidak boleh melebihi subtotal.';
  } else if (state.cart.length > 0 && t.metode === 'Tunai' && t.rawBayar > 0 && t.rawBayar < t.total) {
    errText = `Uang dibayar kurang ${rupiah(t.total - t.rawBayar)}.`;
  }
  errEl.textContent = errText;
  errEl.classList.toggle('hidden', !errText);

  const totalCount = state.cart.reduce((s, c) => s + c.qty, 0);
  el('mobileCartCount').textContent = String(totalCount);
  el('mobileCartTotal').textContent = rupiah(t.total);
  el('mobileCartBar').classList.toggle('hidden', totalCount === 0 || el('app').classList.contains('hidden'));
}

async function cancelCart() {
  if (state.cart.length === 0) return;
  const ok = await showConfirm({
    title: 'Kosongkan Keranjang?',
    message: 'Semua item di keranjang akan dihapus.',
    confirmText: 'Kosongkan',
    danger: true,
  });
  if (!ok) return;
  resetCartFields();
}

function resetCartFields() {
  state.cart = [];
  state.activeCheckoutClientTxId = null;
  el('diskon').value = '0';
  el('bayar').value = '';
  el('pelanggan').value = '';
  renderCart();
}

async function processCheckout() {
  if (state.isCheckingOut) return;
  if (state.cart.length === 0) {
    showToast('Keranjang masih kosong!', 'warning');
    return;
  }
  const t = getCartTotals();
  if (t.rawDiskon > t.subtotal) {
    showToast('Diskon tidak boleh melebihi subtotal belanja.', 'error');
    return;
  }
  if (t.metode === 'Tunai' && t.rawBayar < t.total) {
    showToast('Nominal uang dibayar kurang dari total pembayaran.', 'error');
    el('bayar').focus();
    return;
  }

  state.isCheckingOut = true;
  const btn = el('btnCheckout');
  btn.disabled = true;
  btn.textContent = 'Menyimpan...';
  setLoading(true);

  if (!state.activeCheckoutClientTxId) {
    state.activeCheckoutClientTxId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  try {
    const res = await apiFetch('/api/checkout', {
      method: 'POST',
      body: JSON.stringify({
        clientTxId: state.activeCheckoutClientTxId,
        pelanggan: el('pelanggan').value.trim() || '-',
        metode: t.metode,
        diskon: t.diskon,
        bayar: t.bayar,
        items: state.cart.map((c) => ({ id: c.id, qty: c.qty })),
      }),
    });

    const tx = res.transaction;
    showToast(`Transaksi ${tx.txNumber} berhasil disimpan!`, 'success');
    resetCartFields();

    // Refresh products & reports in background
    loadProduk(state.posUser?.role === 'Admin');
    loadLaporan();

    // Show Receipt Modal and attempt BLE print if connected (isolated from transaction save!)
    await openReceiptModal(tx, true);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    state.isCheckingOut = false;
    btn.disabled = false;
    btn.textContent = 'Bayar & Cetak';
    setLoading(false);
  }
}

// --- RECEIPT PREVIEW & PRINTING ---
async function openReceiptModal(tx, autoAttemptBluetooth = false) {
  state.currentReceiptTx = tx;
  const stage = el('receiptPreviewStage');
  stage.textContent = '';
  stage.appendChild(renderReceiptElement(tx, state.storeSettings, state.logoDataUrl));

  const statusBanner = el('receiptPrintStatusBanner');
  statusBanner.classList.add('hidden');

  el('receiptModal').classList.remove('hidden');

  if (autoAttemptBluetooth && printerService.getStatus().connected) {
    await triggerBluetoothPrint();
  }
}

async function triggerBluetoothPrint() {
  if (!state.currentReceiptTx) return;
  const statusBanner = el('receiptPrintStatusBanner');
  const btnBle = el('btnModalPrintBle');

  if (!printerService.getStatus().connected) {
    statusBanner.className = 'alert-banner info';
    statusBanner.textContent = 'Printer Bluetooth belum terhubung. Anda dapat menggunakan Print Browser atau hubungkan printer di Pengaturan.';
    statusBanner.classList.remove('hidden');
    return;
  }

  btnBle.disabled = true;
  btnBle.textContent = 'Mengirim ke Printer...';
  try {
    await printerService.printReceipt(
      state.currentReceiptTx,
      state.storeSettings,
      state.logoDataUrl
    );
    statusBanner.className = 'alert-banner info';
    statusBanner.textContent = '✅ Struk berhasil dikirim ke printer thermal Bluetooth.';
    statusBanner.classList.remove('hidden');
    showToast('Struk berhasil dicetak via Bluetooth.', 'success');
  } catch (err) {
    statusBanner.className = 'alert-banner danger';
    statusBanner.textContent = `⚠️ Gagal mencetak ke Bluetooth (${err.message}). Transaksi tetap tersimpan aman — silakan cetak ulang atau gunakan Print Browser.`;
    statusBanner.classList.remove('hidden');
    showToast(`Printer gagal mencetak: ${err.message}`, 'error');
  } finally {
    btnBle.disabled = false;
    btnBle.textContent = 'Cetak Bluetooth';
  }
}

function triggerBrowserPrint() {
  if (!state.currentReceiptTx) return;
  const root = el('printRoot');
  root.textContent = '';
  root.appendChild(
    renderReceiptElement(state.currentReceiptTx, state.storeSettings, state.logoDataUrl)
  );
  window.print();
}

// --- ADMIN PRODUCT & STOCK MANAGEMENT ---
function renderAdminProductsTable() {
  const container = el('tabelProduk');
  container.textContent = '';
  const q = el('cariAdminProduk').value.trim().toLowerCase();
  const list = state.products.filter((p) => (p.nama || '').toLowerCase().includes(q));

  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Belum ada produk ditemukan.';
    container.appendChild(empty);
    return;
  }

  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  ['Menu', 'Harga', 'Stok', 'Status', 'Aksi'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const p of list) {
    const tr = document.createElement('tr');

    // Menu cell
    const tdMenu = document.createElement('td');
    const wrap = document.createElement('div');
    wrap.className = 'flex';
    const url = p.imageAssetId ? safeImageDataUrl(state.mediaCache.get(p.imageAssetId)) : '';
    if (url) {
      const img = document.createElement('img');
      img.className = 'tbl-thumb';
      img.src = url;
      img.alt = p.nama;
      wrap.appendChild(img);
    }
    const textDiv = document.createElement('div');
    const bName = document.createElement('b');
    bName.textContent = p.nama;
    const smallCat = document.createElement('small');
    smallCat.style.display = 'block';
    smallCat.style.color = '#6B7280';
    smallCat.textContent = p.kategori;
    textDiv.append(bName, smallCat);
    wrap.appendChild(textDiv);
    tdMenu.appendChild(wrap);

    // Price
    const tdPrice = document.createElement('td');
    tdPrice.textContent = rupiah(p.harga);

    // Stock
    const tdStok = document.createElement('td');
    const stokBold = document.createElement('b');
    stokBold.textContent = String(p.stok);
    if (p.stok === 0) stokBold.style.color = '#DC2626';
    else if (p.stok <= (p.minStok ?? 5)) stokBold.style.color = '#D97706';
    const minSmall = document.createElement('small');
    minSmall.style.display = 'block';
    minSmall.style.color = '#6B7280';
    minSmall.textContent = `Min: ${p.minStok ?? 5}`;
    tdStok.append(stokBold, minSmall);

    // Status
    const tdStatus = document.createElement('td');
    const btnToggle = document.createElement('button');
    btnToggle.type = 'button';
    btnToggle.className = p.aktif ? 'btn-green btn-sm' : 'btn-gray btn-sm';
    btnToggle.textContent = p.aktif ? 'Aktif' : 'Nonaktif';
    btnToggle.addEventListener('click', () => toggleProductActive(p));
    tdStatus.appendChild(btnToggle);

    // Actions
    const tdAct = document.createElement('td');
    const actWrap = document.createElement('div');
    actWrap.className = 'flex flex-wrap';

    const btnStok = document.createElement('button');
    btnStok.type = 'button';
    btnStok.className = 'btn-outline btn-sm';
    btnStok.textContent = '± Stok';
    btnStok.addEventListener('click', () => openStockModal(p));

    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'btn-yellow btn-sm';
    btnEdit.textContent = 'Edit';
    btnEdit.addEventListener('click', () => startEditProduct(p));

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn-red btn-sm';
    btnDel.textContent = 'Hapus';
    btnDel.addEventListener('click', () => deleteProduct(p));

    actWrap.append(btnStok, btnEdit, btnDel);
    tdAct.appendChild(actWrap);

    tr.append(tdMenu, tdPrice, tdStok, tdStatus, tdAct);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  container.appendChild(table);
}

function resetProductForm() {
  state.editProductId = null;
  state.pendingProductImage = null;
  state.removeProductImage = false;
  el('produkForm').reset();
  el('pMinStok').value = '5';
  el('pAktif').checked = true;
  el('pFotoPreviewWrap').classList.add('hidden');
  el('produkFormTitle').textContent = 'Tambah Menu Baru';
  el('btnSimpanProduk').textContent = '+ Simpan Menu';
  el('btnResetProdukForm').classList.add('hidden');
}

function startEditProduct(p) {
  state.editProductId = p.id;
  state.pendingProductImage = null;
  state.removeProductImage = false;

  el('pNama').value = p.nama || '';
  el('pKat').value = p.kategori || 'Fried Chicken';
  el('pHarga').value = String(p.harga ?? 0);
  el('pStok').value = String(p.stok ?? 0);
  el('pMinStok').value = String(p.minStok ?? 5);
  el('pDeskripsi').value = p.deskripsi || '';
  el('pAktif').checked = p.aktif !== false;
  el('pFoto').value = '';

  const existingImg = p.imageAssetId ? safeImageDataUrl(state.mediaCache.get(p.imageAssetId)) : '';
  if (existingImg) {
    el('pFotoPreview').src = existingImg;
    el('pFotoLabel').textContent = 'Foto Saat Ini';
    el('pFotoPreviewWrap').classList.remove('hidden');
  } else {
    el('pFotoPreviewWrap').classList.add('hidden');
  }

  el('produkFormTitle').textContent = `Edit Menu: ${p.nama}`;
  el('btnSimpanProduk').textContent = 'Simpan Perubahan Menu';
  el('btnResetProdukForm').classList.remove('hidden');
  el('panelProduk').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function handleSaveProduct(e) {
  e.preventDefault();
  const nama = el('pNama').value.trim();
  const kategori = el('pKat').value;
  const deskripsi = el('pDeskripsi').value.trim();
  const harga = Math.round(Number(el('pHarga').value));
  const stok = Math.round(Number(el('pStok').value));
  const minStok = Math.round(Number(el('pMinStok').value || 5));
  const aktif = el('pAktif').checked;

  if (!nama || Number.isNaN(harga) || harga < 0 || Number.isNaN(stok) || stok < 0) {
    showToast('Mohon isi nama, harga (>= 0), dan stok (>= 0) dengan benar.', 'warning');
    return;
  }

  const btn = el('btnSimpanProduk');
  btn.disabled = true;
  setLoading(true);

  try {
    let imageAssetId;
    if (state.pendingProductImage) {
      const upload = await apiFetch('/api/media', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'product',
          mimeType: state.pendingProductImage.mimeType,
          dataUrl: state.pendingProductImage.dataUrl,
        }),
      });
      imageAssetId = upload.assetId;
      state.mediaCache.set(imageAssetId, state.pendingProductImage.dataUrl);
    } else if (state.removeProductImage) {
      imageAssetId = '';
    }

    const payload = {
      nama,
      kategori,
      deskripsi,
      harga,
      stok,
      minStok,
      aktif,
      ...(imageAssetId !== undefined ? { imageAssetId } : {}),
    };

    if (state.editProductId) {
      await apiFetch('/api/produk', {
        method: 'PUT',
        body: JSON.stringify({ id: state.editProductId, ...payload }),
      });
      showToast('Produk berhasil diperbarui!', 'success');
    } else {
      await apiFetch('/api/produk', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      showToast('Produk baru berhasil ditambahkan!', 'success');
    }

    resetProductForm();
    await loadProduk(true);
    await loadStockLogs();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    setLoading(false);
  }
}

async function toggleProductActive(p) {
  try {
    setLoading(true);
    await apiFetch('/api/produk', {
      method: 'PUT',
      body: JSON.stringify({ id: p.id, aktif: !p.aktif }),
    });
    showToast(`Produk "${p.nama}" ${!p.aktif ? 'diaktifkan' : 'dinonaktifkan'}.`, 'success');
    await loadProduk(true);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setLoading(false);
  }
}

async function deleteProduct(p) {
  const ok = await showConfirm({
    title: 'Hapus Produk?',
    message: `Produk "${p.nama}" akan dihapus permanen dari katalog.`,
    confirmText: 'Ya, Hapus',
    danger: true,
  });
  if (!ok) return;
  try {
    setLoading(true);
    await apiFetch(`/api/produk?id=${encodeURIComponent(p.id)}`, { method: 'DELETE' });
    showToast(`Produk "${p.nama}" telah dihapus.`, 'success');
    if (state.editProductId === p.id) resetProductForm();
    await loadProduk(true);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setLoading(false);
  }
}

// --- STOCK MODAL & LOGS ---
function openStockModal(p) {
  state.stockAdjustProduct = p;
  el('stockModalProductName').textContent = p.nama;
  el('stockModalCurrent').textContent = `Stok saat ini: ${p.stok} (batas peringatan: ${p.minStok ?? 5})`;
  el('sMode').value = 'add';
  el('sAmount').value = '';
  el('sNote').value = '';
  el('stockModal').classList.remove('hidden');
}

async function handleStockAdjustSubmit(e) {
  e.preventDefault();
  const p = state.stockAdjustProduct;
  if (!p) return;
  const mode = el('sMode').value;
  const amount = Math.round(Number(el('sAmount').value));
  const note = el('sNote').value.trim();

  if (Number.isNaN(amount) || amount < 0) {
    showToast('Jumlah stok tidak valid.', 'warning');
    return;
  }
  const btn = el('btnSubmitStockAdjust');
  btn.disabled = true;
  setLoading(true);
  try {
    const res = await apiFetch('/api/stok', {
      method: 'POST',
      body: JSON.stringify({ productId: p.id, mode, amount, note }),
    });
    showToast(res.message, 'success');
    el('stockModal').classList.add('hidden');
    await loadProduk(true);
    await loadStockLogs();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    setLoading(false);
  }
}

function populateStockFilterOptions() {
  const sel = el('filterStokProduk');
  const current = sel.value;
  sel.textContent = '';
  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = 'Semua Produk';
  sel.appendChild(allOpt);
  for (const p of state.products) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.nama;
    sel.appendChild(opt);
  }
  sel.value = current;
}

async function loadStockLogs() {
  if (state.posUser?.role !== 'Admin') return;
  try {
    const pid = el('filterStokProduk').value;
    const qs = pid ? `?productId=${encodeURIComponent(pid)}` : '';
    const logs = await apiFetch(`/api/stok${qs}`);
    state.stockLogs = Array.isArray(logs) ? logs : [];
    renderStockLogsTable();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderStockLogsTable() {
  const container = el('tabelStokLog');
  container.textContent = '';
  if (state.stockLogs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Belum ada riwayat perubahan stok.';
    container.appendChild(empty);
    return;
  }

  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  ['Waktu', 'Produk', 'Tipe', 'Perubahan', 'Stok', 'Catatan', 'Oleh'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const log of state.stockLogs) {
    const tr = document.createElement('tr');
    const tdTime = document.createElement('td');
    tdTime.textContent = formatDateTimeId(log.createdAtIso || log.createdAt);

    const tdProd = document.createElement('td');
    tdProd.textContent = log.productName;

    const tdType = document.createElement('td');
    tdType.textContent = log.type === 'sale' ? 'Penjualan' : log.type === 'restock' ? 'Restok' : log.type === 'initial' ? 'Stok Awal' : 'Penyesuaian';

    const tdDelta = document.createElement('td');
    tdDelta.style.fontWeight = '700';
    tdDelta.style.color = log.delta >= 0 ? 'var(--green)' : 'var(--red)';
    tdDelta.textContent = log.delta >= 0 ? `+${log.delta}` : String(log.delta);

    const tdStok = document.createElement('td');
    tdStok.textContent = `${log.stockBefore} → ${log.stockAfter}`;

    const tdNote = document.createElement('td');
    tdNote.textContent = log.note || '-';

    const tdActor = document.createElement('td');
    tdActor.textContent = log.actorUsername || '-';

    tr.append(tdTime, tdProd, tdType, tdDelta, tdStok, tdNote, tdActor);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  container.appendChild(table);
}

// --- REPORTS ---
async function loadLaporan() {
  try {
    setLoading(true);
    const filter = el('filterLaporan').value;
    const params = new URLSearchParams({ filter });
    if (filter === 'custom') {
      const s = el('laporanStartDate').value;
      const e = el('laporanEndDate').value;
      if (s && e) {
        params.set('startDate', s);
        params.set('endDate', e);
      }
    }
    const d = await apiFetch(`/api/laporan?${params.toString()}`);
    state.laporan = d;

    el('omzetHari').textContent = rupiah(d.omzet);
    el('jmlTransaksi').textContent = String(d.jml || 0);
    el('jmlItem').textContent = String(d.totalItem || 0);
    el('totalDiskonStat').textContent = rupiah(d.totalDiskon || 0);

    renderLaporanTxTable(d.data || []);
    renderTopProductsTable(d.topProducts || []);
    renderCashierRecapTable(d.byCashier || []);
    renderLowStockReportTable(d.lowStockProducts || []);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setLoading(false);
  }
}

function renderLaporanTxTable(rows) {
  const container = el('tabelLaporan');
  container.textContent = '';
  if (rows.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Belum ada transaksi pada periode yang dipilih.';
    container.appendChild(empty);
    return;
  }

  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  ['No. Struk & Waktu', 'Kasir', 'Pelanggan', 'Total', 'Metode', 'Aksi'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const r of rows) {
    const tr = document.createElement('tr');

    const tdNo = document.createElement('td');
    const bNo = document.createElement('b');
    bNo.textContent = r.txNumber || r.id;
    const smTime = document.createElement('small');
    smTime.style.display = 'block';
    smTime.style.color = '#6B7280';
    smTime.textContent = formatDateTimeId(r.createdAtIso || r.createdAt);
    tdNo.append(bNo, smTime);

    const tdKasir = document.createElement('td');
    tdKasir.textContent = r.kasir;

    const tdPel = document.createElement('td');
    tdPel.textContent = r.pelanggan || '-';

    const tdTot = document.createElement('td');
    tdTot.style.fontWeight = '700';
    tdTot.textContent = rupiah(r.total);

    const tdMet = document.createElement('td');
    tdMet.textContent = r.metode;

    const tdAct = document.createElement('td');
    const wrap = document.createElement('div');
    wrap.className = 'flex';
    const btnDetail = document.createElement('button');
    btnDetail.type = 'button';
    btnDetail.className = 'btn-outline btn-sm';
    btnDetail.textContent = 'Detail';
    btnDetail.addEventListener('click', () => openTxDetailModal(r));

    const btnReprint = document.createElement('button');
    btnReprint.type = 'button';
    btnReprint.className = 'btn-yellow btn-sm';
    btnReprint.textContent = 'Cetak';
    btnReprint.addEventListener('click', () => openReceiptModal(r, false));

    wrap.append(btnDetail, btnReprint);
    tdAct.appendChild(wrap);

    tr.append(tdNo, tdKasir, tdPel, tdTot, tdMet, tdAct);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  container.appendChild(table);
}

function renderTopProductsTable(items) {
  const container = el('tabelRekapProduk');
  container.textContent = '';
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Belum ada penjualan produk pada periode ini.';
    container.appendChild(empty);
    return;
  }
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  ['Peringkat', 'Nama Produk', 'Terjual (Qty)', 'Total Pendapatan'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  items.forEach((p, idx) => {
    const tr = document.createElement('tr');
    const c1 = document.createElement('td');
    c1.textContent = `#${idx + 1}`;
    const c2 = document.createElement('td');
    c2.textContent = p.nama;
    const c3 = document.createElement('td');
    c3.textContent = String(p.qty);
    const c4 = document.createElement('td');
    c4.textContent = rupiah(p.omzet);
    tr.append(c1, c2, c3, c4);
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  container.appendChild(table);
}

function renderCashierRecapTable(rows) {
  const container = el('tabelRekapKasir');
  container.textContent = '';
  if (rows.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Belum ada data transaksi kasir.';
    container.appendChild(empty);
    return;
  }
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  ['Kasir', 'Transaksi', 'Item Terjual', 'Total Pendapatan'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const r of rows) {
    const tr = document.createElement('tr');
    const c1 = document.createElement('td');
    c1.textContent = r.kasir;
    const c2 = document.createElement('td');
    c2.textContent = String(r.transaksi);
    const c3 = document.createElement('td');
    c3.textContent = String(r.item);
    const c4 = document.createElement('td');
    c4.textContent = rupiah(r.total);
    tr.append(c1, c2, c3, c4);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  container.appendChild(table);
}

function renderLowStockReportTable(items) {
  const container = el('tabelStokRendah');
  container.textContent = '';
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Semua stok produk masih aman di atas batas minimum.';
    container.appendChild(empty);
    return;
  }
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  ['Produk', 'Kategori', 'Stok Saat Ini', 'Batas Minimum'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const p of items) {
    const tr = document.createElement('tr');
    const c1 = document.createElement('td');
    c1.textContent = p.nama;
    const c2 = document.createElement('td');
    c2.textContent = p.kategori;
    const c3 = document.createElement('td');
    c3.style.fontWeight = '700';
    c3.style.color = p.stok === 0 ? 'var(--red)' : '#D97706';
    c3.textContent = String(p.stok);
    const c4 = document.createElement('td');
    c4.textContent = String(p.minStok ?? 5);
    tr.append(c1, c2, c3, c4);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  container.appendChild(table);
}

function openTxDetailModal(tx) {
  state.currentDetailTx = tx;
  const wrap = el('txDetailContent');
  wrap.textContent = '';

  const infoBox = document.createElement('div');
  infoBox.className = 'subcard';
  const rows = [
    ['No. Transaksi', tx.txNumber || tx.id],
    ['Waktu', formatDateTimeId(tx.createdAtIso || tx.createdAt)],
    ['Kasir', tx.kasir],
    ['Pelanggan', tx.pelanggan || '-'],
    ['Metode Bayar', tx.metode],
  ];
  for (const [k, v] of rows) {
    const r = document.createElement('div');
    r.className = 'row';
    const sp = document.createElement('span');
    sp.textContent = k;
    const b = document.createElement('b');
    b.textContent = v;
    r.append(sp, b);
    infoBox.appendChild(r);
  }
  wrap.appendChild(infoBox);

  const table = document.createElement('table');
  table.style.marginTop = '10px';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  ['Item', 'Qty', 'Harga', 'Subtotal'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const it of tx.items || []) {
    const tr = document.createElement('tr');
    const c1 = document.createElement('td');
    c1.textContent = it.nama;
    const c2 = document.createElement('td');
    c2.textContent = String(it.qty);
    const c3 = document.createElement('td');
    c3.textContent = rupiah(it.harga);
    const c4 = document.createElement('td');
    c4.textContent = rupiah(it.subtotal ?? it.harga * it.qty);
    tr.append(c1, c2, c3, c4);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);

  const sumBox = document.createElement('div');
  sumBox.className = 'subcard';
  [
    ['Subtotal', rupiah(tx.subtotal ?? tx.total)],
    ['Diskon', rupiah(tx.diskon || 0)],
    ['Total', rupiah(tx.total)],
    ['Dibayar', rupiah(tx.bayar)],
    ['Kembalian', rupiah(tx.kembalian)],
  ].forEach(([k, v]) => {
    const r = document.createElement('div');
    r.className = 'row';
    const sp = document.createElement('span');
    sp.textContent = k;
    const b = document.createElement('b');
    b.textContent = v;
    r.append(sp, b);
    sumBox.appendChild(r);
  });
  wrap.appendChild(sumBox);

  el('txDetailModal').classList.remove('hidden');
}

function exportLaporanCsv() {
  const rows = state.laporan?.data || [];
  if (rows.length === 0) {
    showToast('Tidak ada data transaksi untuk diekspor.', 'warning');
    return;
  }
  const csvCell = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
  const lines = [
    ['No Struk', 'Tanggal', 'Kasir', 'Pelanggan', 'Item', 'Subtotal', 'Diskon', 'Total', 'Metode', 'Dibayar', 'Kembalian'].join(','),
  ];
  for (const r of rows) {
    const itemDesc = (r.items || []).map((i) => `${i.nama} x${i.qty}`).join('; ');
    lines.push(
      [
        csvCell(r.txNumber || r.id),
        csvCell(formatDateTimeId(r.createdAtIso || r.createdAt)),
        csvCell(r.kasir),
        csvCell(r.pelanggan || '-'),
        csvCell(itemDesc),
        r.subtotal ?? r.total,
        r.diskon || 0,
        r.total,
        csvCell(r.metode),
        r.bayar,
        r.kembalian,
      ].join(',')
    );
  }
  const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `laporan-SELLAL-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast('Laporan CSV berhasil diunduh.', 'success');
}

// --- STORE SETTINGS & STAFF MANAGEMENT ---
async function refreshSettings() {
  try {
    const data = await apiFetch('/api/settings');
    state.storeSettings = data || {};
    await applyStoreBranding();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function populateSettingsForm() {
  const s = state.storeSettings || {};
  state.pendingLogoImage = null;
  state.removeLogoImage = false;
  el('setStoreName').value = s.storeName || 'SELLAL';
  el('setSlogan').value = s.slogan || '';
  el('setOwnerName').value = s.ownerName || '';
  el('setPhone').value = s.phone || '';
  el('setAddress').value = s.address || '';
  el('setSocialMedia').value = s.socialMedia || '';
  el('setPaperWidth').value = s.paperWidth === '80mm' ? '80mm' : '58mm';
  el('setThankYou').value = s.thankYouMessage || '';
  el('setFooter').value = s.receiptFooter || '';
  el('setAdditional').value = s.additionalInfo || '';
  el('setShowLogo').checked = s.showLogo !== false;
  el('setShowAddress').checked = s.showAddress !== false;
  el('setShowPhone').checked = s.showPhone !== false;
  el('setLogoFile').value = '';

  const safeLogo = safeImageDataUrl(state.logoDataUrl);
  if (safeLogo) {
    el('setLogoPreview').src = safeLogo;
    el('setLogoPreviewWrap').classList.remove('hidden');
  } else {
    el('setLogoPreview').removeAttribute('src');
  }
}

async function handleSaveSettings(e) {
  e.preventDefault();
  const storeName = el('setStoreName').value.trim();
  if (!storeName) {
    showToast('Nama toko wajib diisi.', 'warning');
    return;
  }
  const btn = el('btnSaveSettings');
  btn.disabled = true;
  setLoading(true);
  try {
    let logoAssetId = state.storeSettings.logoAssetId || '';
    if (state.pendingLogoImage) {
      const upload = await apiFetch('/api/media', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'logo',
          mimeType: state.pendingLogoImage.mimeType,
          dataUrl: state.pendingLogoImage.dataUrl,
        }),
      });
      logoAssetId = upload.assetId;
      state.mediaCache.set(logoAssetId, state.pendingLogoImage.dataUrl);
    } else if (state.removeLogoImage) {
      logoAssetId = '';
    }

    const res = await apiFetch('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        storeName,
        slogan: el('setSlogan').value.trim(),
        ownerName: el('setOwnerName').value.trim(),
        phone: el('setPhone').value.trim(),
        address: el('setAddress').value.trim(),
        socialMedia: el('setSocialMedia').value.trim(),
        logoAssetId,
        paperWidth: el('setPaperWidth').value,
        thankYouMessage: el('setThankYou').value.trim(),
        receiptFooter: el('setFooter').value.trim(),
        additionalInfo: el('setAdditional').value.trim(),
        showLogo: el('setShowLogo').checked,
        showAddress: el('setShowAddress').checked,
        showPhone: el('setShowPhone').checked,
      }),
    });

    state.storeSettings = res.settings || state.storeSettings;
    state.pendingLogoImage = null;
    state.removeLogoImage = false;
    await applyStoreBranding();
    showToast('Pengaturan toko berhasil disimpan permanen!', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    setLoading(false);
  }
}

async function loadUsers() {
  if (state.posUser?.role !== 'Admin') return;
  try {
    const users = await apiFetch('/api/users');
    const container = el('tabelUsers');
    container.textContent = '';

    const table = document.createElement('table');
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    ['Username', 'Nama', 'Role', 'Status', 'Aksi'].forEach((h) => {
      const th = document.createElement('th');
      th.textContent = h;
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const u of users) {
      const tr = document.createElement('tr');
      const c1 = document.createElement('td');
      c1.textContent = u.username;
      const c2 = document.createElement('td');
      c2.textContent = u.displayName;
      const c3 = document.createElement('td');
      c3.textContent = u.role;
      const c4 = document.createElement('td');
      c4.textContent = u.active ? 'Aktif' : 'Nonaktif';

      const c5 = document.createElement('td');
      const btnToggle = document.createElement('button');
      btnToggle.type = 'button';
      btnToggle.className = u.active ? 'btn-gray btn-sm' : 'btn-green btn-sm';
      btnToggle.textContent = u.active ? 'Nonaktifkan' : 'Aktifkan';
      btnToggle.disabled = u.username === state.posUser.username;
      btnToggle.addEventListener('click', async () => {
        try {
          await apiFetch('/api/users', {
            method: 'PUT',
            body: JSON.stringify({ username: u.username, active: !u.active }),
          });
          showToast(`Akun ${u.username} diperbarui.`, 'success');
          loadUsers();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
      c5.appendChild(btnToggle);

      tr.append(c1, c2, c3, c4, c5);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    container.appendChild(table);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function loadMembers() {
  if (state.posUser?.role !== 'Admin') return;
  try {
    const members = await apiFetch('/api/users?scope=members');
    const container = el('tabelMembers');
    container.textContent = '';
    if (!members.length) {
      const p = document.createElement('p');
      p.style.fontSize = '12.5px';
      p.style.color = '#6B7280';
      p.textContent = 'Belum ada akun Google tambahan yang didaftarkan.';
      container.appendChild(p);
      return;
    }
    const table = document.createElement('table');
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    ['Email', 'UID', 'Role', 'Aksi'].forEach((h) => {
      const th = document.createElement('th');
      th.textContent = h;
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (const m of members) {
      const tr = document.createElement('tr');
      const c1 = document.createElement('td');
      c1.textContent = m.email;
      const c2 = document.createElement('td');
      c2.style.fontSize = '11px';
      c2.textContent = m.uid;
      const c3 = document.createElement('td');
      c3.textContent = m.role;
      const c4 = document.createElement('td');
      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'btn-red btn-sm';
      btnDel.textContent = 'Hapus';
      btnDel.addEventListener('click', async () => {
        await apiFetch(`/api/users?scope=members&uid=${encodeURIComponent(m.uid)}`, { method: 'DELETE' });
        showToast('Akses UID dihapus.', 'success');
        loadMembers();
      });
      c4.appendChild(btnDel);
      tr.append(c1, c2, c3, c4);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    container.appendChild(table);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// --- PRINTER UI BINDING ---
function syncPrinterUi(status) {
  const label = status.connected
    ? `Printer: ${status.deviceName}`
    : 'Printer: Tidak Terhubung';
  el('headerPrinterLabel').textContent = label;
  el('printerModalStatus').textContent = status.connected
    ? `Terhubung (${status.deviceName})`
    : 'Tidak Terhubung';
  el('settingsPrinterStatusText').textContent = status.connected
    ? `✅ Terhubung ke ${status.deviceName}`
    : `⚪ Tidak Terhubung (${status.reason})`;

  el('printerCompatBanner').className = status.supported ? 'alert-banner info' : 'alert-banner';
  el('printerCompatBanner').textContent = status.reason;

  el('btnPrinterDisconnect').disabled = !status.connected;
  el('btnPrinterTest').disabled = !status.connected;
  el('btnSettingsDisconnectPrinter').disabled = !status.connected;
  el('btnSettingsTestPrint').disabled = !status.connected;

  if (status.dropped) {
    showToast(`Koneksi printer "${status.droppedName}" terputus!`, 'warning');
  }
}

async function connectPrinterFlow() {
  try {
    setLoading(true);
    const res = await printerService.connect();
    showToast(`Printer "${res.name}" berhasil terhubung!`, 'success');
  } catch (err) {
    showToast(err.message, 'error', 5000);
  } finally {
    setLoading(false);
  }
}

async function testPrintFlow() {
  try {
    setLoading(true);
    await printerService.testPrint(state.storeSettings, state.logoDataUrl);
    showToast('Test print berhasil dikirim ke printer!', 'success');
  } catch (err) {
    showToast(`Test print gagal: ${err.message}`, 'error');
  } finally {
    setLoading(false);
  }
}

// --- INITIALIZE & WIRE EVENTS ---
async function boot() {
  try {
    await initFirebaseClient();
    watchAuthState(handleCloudUser);
  } catch (err) {
    el('cloudBadge').textContent = 'Gagal menginisialisasi Cloud';
    showToast(err.message, 'error');
  }

  printerService.onStatusChange(syncPrinterUi);

  // Cloud Auth buttons
  el('btnGoogleSignIn').addEventListener('click', async () => {
    try {
      await signInWithGoogle();
    } catch (err) {
      showToast(err.message || 'Login Google dibatalkan.', 'warning');
    }
  });
  el('btnSwitchGoogle').addEventListener('click', () => signInWithGoogle().catch(() => {}));
  el('btnSignOutGoogleLogin').addEventListener('click', () => signOutGoogle());
  el('btnCopyUid').addEventListener('click', async () => {
    await navigator.clipboard?.writeText(el('unauthUidField').value);
    showToast('UID berhasil disalin.', 'success');
  });

  // Login form
  el('btnTogglePass').addEventListener('click', () => {
    const inp = el('loginPassword');
    const isPass = inp.type === 'password';
    inp.type = isPass ? 'text' : 'password';
    el('btnTogglePass').textContent = isPass ? 'Tutup' : 'Lihat';
  });
  el('loginForm').addEventListener('submit', handlePosLogin);
  el('btnLogout').addEventListener('click', logoutPos);

  // Main Tabs
  el('tabKasir').addEventListener('click', () => gantiTab('kasir'));
  el('tabProduk').addEventListener('click', () => gantiTab('produk'));
  el('tabLaporan').addEventListener('click', () => gantiTab('laporan'));
  el('tabPengaturan').addEventListener('click', () => gantiTab('pengaturan'));

  // Kasir filters & cart
  el('cari').addEventListener('input', renderKasirGrid);
  el('kategori').addEventListener('change', renderKasirGrid);
  el('diskon').addEventListener('input', renderCart);
  el('bayar').addEventListener('input', renderCart);
  el('metode').addEventListener('change', () => {
    if (el('metode').value !== 'Tunai') {
      const t = getCartTotals();
      if (t.total > 0) el('bayar').value = String(t.total);
    }
    renderCart();
  });
  el('quickCashButtons').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-cash]');
    if (!btn) return;
    const val = btn.dataset.cash;
    const t = getCartTotals();
    el('bayar').value = val === 'exact' ? String(t.total) : val;
    renderCart();
  });
  el('btnBatal').addEventListener('click', cancelCart);
  el('btnCheckout').addEventListener('click', processCheckout);
  el('btnJumpCart').addEventListener('click', () => {
    el('cartSection').scrollIntoView({ behavior: 'smooth' });
  });

  // Produk & Stok admin
  el('subTabMenu').addEventListener('click', () => {
    el('subTabMenu').classList.add('active');
    el('subTabStokLog').classList.remove('active');
    el('sectionMenuManage').classList.remove('hidden');
    el('sectionStokLog').classList.add('hidden');
  });
  el('subTabStokLog').addEventListener('click', () => {
    el('subTabStokLog').classList.add('active');
    el('subTabMenu').classList.remove('active');
    el('sectionStokLog').classList.remove('hidden');
    el('sectionMenuManage').classList.add('hidden');
    loadStockLogs();
  });
  el('produkForm').addEventListener('submit', handleSaveProduct);
  el('btnResetProdukForm').addEventListener('click', resetProductForm);
  el('cariAdminProduk').addEventListener('input', renderAdminProductsTable);
  el('pFoto').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImageFile(file, 420, 220000);
      state.pendingProductImage = compressed;
      state.removeProductImage = false;
      el('pFotoPreview').src = compressed.dataUrl;
      el('pFotoLabel').textContent = file.name;
      el('pFotoPreviewWrap').classList.remove('hidden');
    } catch (err) {
      el('pFoto').value = '';
      showToast(err.message, 'error');
    }
  });
  el('btnHapusFotoProduk').addEventListener('click', () => {
    state.pendingProductImage = null;
    state.removeProductImage = true;
    el('pFoto').value = '';
    el('pFotoPreviewWrap').classList.add('hidden');
  });
  el('filterStokProduk').addEventListener('change', loadStockLogs);
  el('btnRefreshStokLog').addEventListener('click', loadStockLogs);

  // Stock modal
  el('btnCloseStockModal').addEventListener('click', () => el('stockModal').classList.add('hidden'));
  el('stockAdjustForm').addEventListener('submit', handleStockAdjustSubmit);

  // Laporan
  el('filterLaporan').addEventListener('change', () => {
    const isCustom = el('filterLaporan').value === 'custom';
    el('customDateWrap').classList.toggle('hidden', !isCustom);
    if (!isCustom) loadLaporan();
  });
  el('btnTerapkanTanggal').addEventListener('click', loadLaporan);
  el('btnExportCsv').addEventListener('click', exportLaporanCsv);

  const reportTabs = [
    ['subTabTxList', 'tabelLaporan'],
    ['subTabRekapProduk', 'tabelRekapProduk'],
    ['subTabRekapKasir', 'tabelRekapKasir'],
    ['subTabStokRendah', 'tabelStokRendah'],
  ];
  reportTabs.forEach(([tabId, panelId]) => {
    el(tabId).addEventListener('click', () => {
      reportTabs.forEach(([t, p]) => {
        el(t).classList.toggle('active', t === tabId);
        el(p).classList.toggle('hidden', p !== panelId);
      });
    });
  });

  // Tx Detail Modal
  el('btnCloseTxDetailModal').addEventListener('click', () => el('txDetailModal').classList.add('hidden'));
  el('btnTxDetailReprint').addEventListener('click', () => {
    if (!state.currentDetailTx) return;
    el('txDetailModal').classList.add('hidden');
    openReceiptModal(state.currentDetailTx, false);
  });

  // Receipt Modal
  el('btnCloseReceiptModal').addEventListener('click', () => el('receiptModal').classList.add('hidden'));
  el('btnModalPrintBle').addEventListener('click', triggerBluetoothPrint);
  el('btnModalPrintBrowser').addEventListener('click', triggerBrowserPrint);

  // Settings
  el('settingsForm').addEventListener('submit', handleSaveSettings);
  el('setLogoFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImageFile(file, 320, 180000);
      state.pendingLogoImage = compressed;
      state.removeLogoImage = false;
      el('setLogoPreview').src = compressed.dataUrl;
      el('setLogoPreviewWrap').classList.remove('hidden');
    } catch (err) {
      el('setLogoFile').value = '';
      showToast(err.message, 'error');
    }
  });
  el('btnResetLogo').addEventListener('click', () => {
    state.pendingLogoImage = null;
    state.removeLogoImage = true;
    el('setLogoFile').value = '';
    el('setLogoPreview').removeAttribute('src');
    showToast('Logo diatur kembali ke default (klik Simpan Pengaturan untuk menerapkan).', 'info');
  });
  el('btnPreviewSettingsReceipt').addEventListener('click', () => {
    const draftSettings = {
      ...state.storeSettings,
      storeName: el('setStoreName').value.trim() || 'SELLAL',
      slogan: el('setSlogan').value.trim(),
      address: el('setAddress').value.trim(),
      phone: el('setPhone').value.trim(),
      socialMedia: el('setSocialMedia').value.trim(),
      paperWidth: el('setPaperWidth').value,
      thankYouMessage: el('setThankYou').value.trim(),
      receiptFooter: el('setFooter').value.trim(),
      additionalInfo: el('setAdditional').value.trim(),
      showLogo: el('setShowLogo').checked,
      showAddress: el('setShowAddress').checked,
      showPhone: el('setShowPhone').checked,
    };
    const prevLogo = state.pendingLogoImage?.dataUrl || (state.removeLogoImage ? '' : state.logoDataUrl);
    const sampleTx = {
      txNumber: 'PREVIEW-001',
      createdAtIso: new Date().toISOString(),
      kasir: state.posUser?.username || 'admin',
      pelanggan: 'Pelanggan Contoh',
      items: [
        { nama: 'Ayam Geprek Mozzarella', qty: 1, harga: 20000, subtotal: 20000 },
        { nama: 'Es Teh Manis', qty: 2, harga: 5000, subtotal: 10000 },
      ],
      subtotal: 30000,
      diskon: 2000,
      total: 28000,
      metode: 'Tunai',
      bayar: 50000,
      kembalian: 22000,
    };
    state.currentReceiptTx = sampleTx;
    const stage = el('receiptPreviewStage');
    stage.textContent = '';
    stage.appendChild(renderReceiptElement(sampleTx, draftSettings, prevLogo));
    el('receiptPrintStatusBanner').classList.add('hidden');
    el('receiptModal').classList.remove('hidden');
  });

  // User & Member forms
  el('userForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/api/users', {
        method: 'POST',
        body: JSON.stringify({
          username: el('uUsername').value.trim(),
          displayName: el('uDisplayName').value.trim(),
          password: el('uPassword').value,
          role: el('uRole').value,
        }),
      });
      el('userForm').reset();
      showToast('Akun kasir/admin berhasil ditambahkan!', 'success');
      loadUsers();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  el('memberForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/api/users?scope=members', {
        method: 'POST',
        body: JSON.stringify({
          uid: el('mUid').value.trim(),
          email: el('mEmail').value.trim(),
          role: el('mRole').value,
        }),
      });
      el('memberForm').reset();
      showToast('Akses Google staff berhasil didaftarkan.', 'success');
      loadMembers();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Printer Modal & Settings Printer Buttons
  el('btnHeaderPrinter').addEventListener('click', () => el('printerModal').classList.remove('hidden'));
  el('btnClosePrinterModal').addEventListener('click', () => el('printerModal').classList.add('hidden'));
  el('btnPrinterConnect').addEventListener('click', connectPrinterFlow);
  el('btnPrinterTest').addEventListener('click', testPrintFlow);
  el('btnPrinterDisconnect').addEventListener('click', async () => {
    await printerService.disconnect();
    showToast('Koneksi printer diputuskan.', 'info');
  });
  el('btnSettingsConnectPrinter').addEventListener('click', connectPrinterFlow);
  el('btnSettingsTestPrint').addEventListener('click', testPrintFlow);
  el('btnSettingsDisconnectPrinter').addEventListener('click', async () => {
    await printerService.disconnect();
    showToast('Koneksi printer diputuskan.', 'info');
  });
}

boot();
