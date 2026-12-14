import { rupiah, formatDateTimeId, emojiFor } from './utils.js';
import { DEFAULT_SELLAL_LOGO_SVG } from './receipt.js';

const params = new URLSearchParams(window.location.search);
const rawChannel = String(params.get('channel') || 'main').trim();
const channel = /^[A-Za-z0-9_-]{1,64}$/.test(rawChannel) ? rawChannel : 'main';
const displayToken = String(params.get('token') || '').trim();

const el = (id) => document.getElementById(id);

const displayState = {
  snapshot: null,
  lastSeq: -1,
  prevQtyMap: new Map(),
  ws: null,
  wsPingTimer: null,
  wsReconnectTimer: null,
  wsAttempt: 0,
  sse: null,
  qrisCountdownTimer: null,
  paidCountdownTimer: null,
  paidStartedAtMs: 0,
  lastLogoKey: '',
  authBlocked: false,
};

function setSyncStatus(mode, text) {
  const badge = el('cdSyncBadge');
  const label = el('cdSyncText');
  if (!badge || !label) return;
  badge.classList.toggle('reconnecting', mode === 'reconnecting');
  badge.classList.toggle('locked', mode === 'locked');
  label.textContent = text;
}

function updateClock() {
  const now = new Date();
  let timeStr = '';
  let dateStr = '';
  try {
    timeStr = new Intl.DateTimeFormat('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      timeZone: 'Asia/Jakarta',
    })
      .format(now)
      .replace(/\./g, ':');
    dateStr = new Intl.DateTimeFormat('id-ID', {
      weekday: 'long',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      timeZone: 'Asia/Jakarta',
    }).format(now);
  } catch {
    timeStr = now.toTimeString().slice(0, 8);
    dateStr = now.toDateString();
  }
  if (el('cdClockTime')) el('cdClockTime').textContent = timeStr;
  if (el('cdClockDate')) el('cdClockDate').textContent = dateStr;
}

function renderStoreLogoInto(container, logoUrl, storeName) {
  if (!container) return;
  container.textContent = '';
  if (logoUrl) {
    const img = document.createElement('img');
    img.src = logoUrl;
    img.alt = storeName || 'Logo Toko';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      container.innerHTML = DEFAULT_SELLAL_LOGO_SVG;
    });
    container.appendChild(img);
  } else {
    container.innerHTML = DEFAULT_SELLAL_LOGO_SVG;
  }
}

function renderStoreBranding(store = {}) {
  const name = store.storeName || 'Sistem Kasir POS';
  const slogan = store.slogan || 'Selamat Datang & Selamat Berbelanja';
  const logoUrl = store.logoUrl || '';

  el('cdStoreName').textContent = name;
  el('cdStoreSlogan').textContent = slogan;
  el('cdHeroStoreName').textContent = name;
  el('cdHeroStoreSlogan').textContent = slogan;
  document.title = `Layar Pelanggan — ${name}`;

  const logoKey = `${logoUrl}|${name}`;
  if (logoKey !== displayState.lastLogoKey) {
    displayState.lastLogoKey = logoKey;
    renderStoreLogoInto(el('cdStoreLogo'), logoUrl, name);
    renderStoreLogoInto(el('cdHeroStoreLogo'), logoUrl, name);
  }
}

function renderCartView(order = {}) {
  const items = Array.isArray(order.items) ? order.items : [];
  const itemsContainer = el('cdOrderItems');
  itemsContainer.textContent = '';

  const nextQtyMap = new Map();
  for (const item of items) {
    nextQtyMap.set(item.id, item.qty);
    const prevQty = displayState.prevQtyMap.get(item.id) || 0;
    const changed = prevQty !== item.qty;

    const row = document.createElement('div');
    row.className = 'order-row' + (changed ? ' flash-highlight' : '');

    if (item.imageUrl) {
      const img = document.createElement('img');
      img.className = 'order-thumb';
      img.src = item.imageUrl;
      img.alt = item.nama;
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => {
        const em = document.createElement('div');
        em.className = 'order-emoji';
        em.textContent = emojiFor(item.nama);
        img.replaceWith(em);
      });
      row.appendChild(img);
    } else {
      const em = document.createElement('div');
      em.className = 'order-emoji';
      em.textContent = emojiFor(item.nama);
      row.appendChild(em);
    }

    const info = document.createElement('div');
    info.style.minWidth = '0';
    const nameEl = document.createElement('div');
    nameEl.className = 'order-item-name';
    nameEl.textContent = item.nama;
    const unitEl = document.createElement('div');
    unitEl.className = 'order-item-unit mono';
    unitEl.textContent = `${rupiah(item.harga)} / item`;
    info.append(nameEl, unitEl);

    const qtyBox = document.createElement('div');
    qtyBox.className = 'order-qty-box mono';
    qtyBox.textContent = `${item.qty}×`;

    const subEl = document.createElement('div');
    subEl.className = 'order-line-subtotal mono';
    subEl.textContent = rupiah(item.subtotal);

    row.append(info, qtyBox, subEl);
    itemsContainer.appendChild(row);

    if (changed) {
      setTimeout(() => {
        row.classList.remove('flash-highlight');
      }, 450);
    }
  }
  displayState.prevQtyMap = nextQtyMap;

  el('cdCartItemCount').textContent = `${order.totalItem || 0} item`;
  el('cdCartSubtotal').textContent = rupiah(order.subtotal || 0);
  const diskon = Number(order.diskon) || 0;
  el('cdCartDiscountRow').classList.toggle('hidden', diskon <= 0);
  el('cdCartDiscount').textContent = `- ${rupiah(diskon)}`;
  el('cdCartTotal').textContent = rupiah(order.total || 0);
}

function stopQrisCountdown() {
  if (displayState.qrisCountdownTimer) {
    clearInterval(displayState.qrisCountdownTimer);
    displayState.qrisCountdownTimer = null;
  }
}

function startQrisCountdown(expiresAtIso) {
  stopQrisCountdown();
  const target = el('cdQrisCountdown');
  if (!target || !expiresAtIso) {
    if (target) target.textContent = '10:00';
    return;
  }
  const endMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(endMs)) {
    target.textContent = '10:00';
    return;
  }
  const tick = () => {
    const remSec = Math.max(0, Math.ceil((endMs - Date.now()) / 1000));
    const m = Math.floor(remSec / 60);
    const s = remSec % 60;
    target.textContent = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };
  tick();
  displayState.qrisCountdownTimer = setInterval(tick, 1000);
}

function renderQrisView(snapshot) {
  const qris = snapshot.qris || {};
  const img = el('cdQrisImg');
  if (img && qris.qrDataUrl) {
    img.src = qris.qrDataUrl;
  }
  el('cdQrisMerchant').textContent = `${qris.merchantName || snapshot.store?.storeName || 'MERCHANT'} • ${qris.merchantCity || 'ID'}`;
  el('cdQrisAmount').textContent = rupiah(qris.amount ?? snapshot.order?.total ?? 0);
  el('cdQrisStatusText').textContent = 'Menunggu Pembayaran';
  startQrisCountdown(qris.expiresAtIso);

  const mini = el('cdQrisMiniItems');
  mini.textContent = '';
  const items = Array.isArray(snapshot.order?.items) ? snapshot.order.items : [];
  for (const item of items.slice(0, 4)) {
    const row = document.createElement('div');
    row.className = 'qris-mini-row';
    const left = document.createElement('span');
    left.textContent = `${item.qty}× ${item.nama}`;
    const right = document.createElement('span');
    right.className = 'mono';
    right.textContent = rupiah(item.subtotal);
    row.append(left, right);
    mini.appendChild(row);
  }
  if (items.length > 4) {
    const more = document.createElement('div');
    more.style.fontSize = '12.5px';
    more.textContent = `+ ${items.length - 4} item lainnya`;
    mini.appendChild(more);
  }
}

function stopPaidCountdown() {
  if (displayState.paidCountdownTimer) {
    clearInterval(displayState.paidCountdownTimer);
    displayState.paidCountdownTimer = null;
  }
}

function renderPaidView(paid = {}) {
  el('cdPaidTotal').textContent = rupiah(paid.total || 0);
  el('cdPaidTxNumber').textContent = paid.txNumber || '-';
  el('cdPaidTime').textContent = formatDateTimeId(paid.paidAtIso || new Date().toISOString());

  stopPaidCountdown();
  const bar = el('cdPaidProgressBar');
  const note = el('cdPaidResetText');
  const totalDurationMs = 5000;
  displayState.paidStartedAtMs = Date.now();

  const tick = () => {
    const elapsed = Date.now() - displayState.paidStartedAtMs;
    const remMs = Math.max(0, totalDurationMs - elapsed);
    const ratio = Math.max(0, Math.min(1, remMs / totalDurationMs));
    if (bar) bar.style.transform = `scaleX(${ratio})`;
    if (note) {
      const sec = Math.max(1, Math.ceil(remMs / 1000));
      note.textContent =
        remMs > 0
          ? `Layar akan kembali ke beranda dalam ${sec} detik...`
          : 'Menyiapkan tampilan beranda...';
    }
    if (remMs <= 0) {
      stopPaidCountdown();
      fetchInitialState();
    }
  };
  tick();
  displayState.paidCountdownTimer = setInterval(tick, 200);
}

function renderNoticeView(phase, notice = {}) {
  const isExpired = phase === 'expired';
  const isAuth = phase === 'auth-required';
  el('cdNoticeIcon').textContent = isAuth ? '🔒' : isExpired ? '⌛' : '✕';
  el('cdNoticeTitle').textContent = isAuth
    ? 'Token Layar Pelanggan Diperlukan'
    : isExpired
      ? 'QRIS Kedaluwarsa'
      : 'Transaksi Dibatalkan';
  el('cdNoticeMessage').textContent =
    notice?.message ||
    (isAuth
      ? 'Buka halaman Layar Pelanggan melalui tombol "Layar Pelanggan" di aplikasi Kasir agar terhubung aman.'
      : isExpired
        ? 'Waktu pembayaran QRIS telah habis. Silakan minta kasir membuat tagihan baru.'
        : 'Pembayaran dibatalkan oleh kasir.');
}

function showPhase(phase) {
  const map = {
    idle: 'viewIdle',
    cart: 'viewCart',
    qris: 'viewQris',
    paid: 'viewPaid',
    cancelled: 'viewNotice',
    expired: 'viewNotice',
    'auth-required': 'viewNotice',
  };
  const targetId = map[phase] || 'viewIdle';
  ['viewIdle', 'viewCart', 'viewQris', 'viewPaid', 'viewNotice'].forEach((id) => {
    el(id)?.classList.toggle('hidden', id !== targetId);
  });
}

function stopRealtimeStreams() {
  stopWsPing();
  if (displayState.wsReconnectTimer) {
    clearTimeout(displayState.wsReconnectTimer);
    displayState.wsReconnectTimer = null;
  }
  if (displayState.ws) {
    try {
      displayState.ws.close();
    } catch {
      // Ignore close error
    }
    displayState.ws = null;
  }
  stopSseFallback();
}

function lockForMissingOrInvalidToken(reasonMessage) {
  displayState.authBlocked = true;
  stopQrisCountdown();
  stopPaidCountdown();
  stopRealtimeStreams();
  setSyncStatus('locked', 'Token Diperlukan');
  el('cdStoreName').textContent = 'Layar Pelanggan';
  el('cdStoreSlogan').textContent = 'Menunggu otorisasi display token dari aplikasi Kasir';
  renderStoreLogoInto(el('cdStoreLogo'), '', 'Layar Pelanggan');
  renderNoticeView('auth-required', { message: reasonMessage });
  showPhase('auth-required');
}

function applySnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return;
  if (typeof snapshot.seq === 'number' && snapshot.seq < displayState.lastSeq) {
    return;
  }
  if (typeof snapshot.seq === 'number') {
    displayState.lastSeq = snapshot.seq;
  }
  displayState.snapshot = snapshot;
  displayState.authBlocked = false;

  renderStoreBranding(snapshot.store || {});

  const phase = snapshot.phase || 'idle';
  if (phase !== 'qris') stopQrisCountdown();
  if (phase !== 'paid') stopPaidCountdown();

  if (phase === 'idle') {
    displayState.prevQtyMap.clear();
  } else if (phase === 'cart') {
    renderCartView(snapshot.order || {});
  } else if (phase === 'qris') {
    renderQrisView(snapshot);
  } else if (phase === 'paid') {
    displayState.prevQtyMap.clear();
    renderPaidView(snapshot.paid || {});
  } else if (phase === 'cancelled' || phase === 'expired') {
    displayState.prevQtyMap.clear();
    renderNoticeView(phase, snapshot.notice || {});
  }

  showPhase(phase);
}

function buildDisplayQueryString() {
  return `channel=${encodeURIComponent(channel)}&token=${encodeURIComponent(displayToken)}`;
}

async function fetchInitialState() {
  if (!displayToken) {
    lockForMissingOrInvalidToken(
      'Tautan ini belum menyertakan display token. Silakan buka Layar Pelanggan dari menu "Layar Pelanggan" di aplikasi Kasir.'
    );
    return false;
  }
  try {
    const res = await fetch(`/api/customer-display/state?${buildDisplayQueryString()}`, {
      cache: 'no-store',
    });
    if (res.status === 401 || res.status === 403) {
      const errData = await res.json().catch(() => ({}));
      lockForMissingOrInvalidToken(
        errData?.message || 'Display token tidak valid atau telah berubah. Minta kasir membuka ulang tautan Layar Pelanggan.'
      );
      return false;
    }
    if (!res.ok) return false;
    const snap = await res.json();
    applySnapshot(snap);
    return true;
  } catch {
    return false;
  }
}

function stopSseFallback() {
  if (displayState.sse) {
    try {
      displayState.sse.close();
    } catch {
      // Ignore close error
    }
    displayState.sse = null;
  }
}

function startSseFallback() {
  if (displayState.authBlocked || !displayToken) return;
  if (displayState.sse || typeof window.EventSource === 'undefined') return;
  try {
    const es = new window.EventSource(`/api/customer-display/stream?${buildDisplayQueryString()}`);
    displayState.sse = es;
    es.addEventListener('state', (ev) => {
      try {
        const snap = JSON.parse(ev.data || '{}');
        setSyncStatus('live', 'Terhubung Real-Time');
        applySnapshot(snap);
      } catch {
        // Ignore parse error
      }
    });
    es.onerror = () => {
      if (!displayState.authBlocked) {
        setSyncStatus('reconnecting', 'Menyambungkan Ulang...');
      }
    };
  } catch {
    // Non-blocking fallback failure
  }
}

function stopWsPing() {
  if (displayState.wsPingTimer) {
    clearInterval(displayState.wsPingTimer);
    displayState.wsPingTimer = null;
  }
}

function connectWebSocket() {
  if (displayState.authBlocked || !displayToken) return;
  if (displayState.wsReconnectTimer) {
    clearTimeout(displayState.wsReconnectTimer);
    displayState.wsReconnectTimer = null;
  }

  if (typeof window.WebSocket === 'undefined') {
    startSseFallback();
    return;
  }

  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProto}//${window.location.host}/ws/customer-display?${buildDisplayQueryString()}`;

  try {
    const ws = new window.WebSocket(wsUrl);
    displayState.ws = ws;

    ws.addEventListener('open', () => {
      displayState.wsAttempt = 0;
      stopSseFallback();
      setSyncStatus('live', 'Terhubung Real-Time');
      stopWsPing();
      displayState.wsPingTimer = setInterval(() => {
        if (ws.readyState === 1) {
          try {
            ws.send(JSON.stringify({ type: 'ping' }));
          } catch {
            // Ignore send error
          }
        }
      }, 20000);
    });

    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || '{}'));
        if (msg?.type === 'state' && msg.payload) {
          applySnapshot(msg.payload);
        }
      } catch {
        // Ignore malformed frame
      }
    });

    const scheduleReconnect = () => {
      stopWsPing();
      if (displayState.ws === ws) {
        displayState.ws = null;
      }
      if (displayState.authBlocked) return;
      setSyncStatus('reconnecting', 'Menyambungkan Ulang...');
      startSseFallback();
      const delays = [1000, 2000, 3500, 5000];
      const waitMs = delays[Math.min(displayState.wsAttempt, delays.length - 1)];
      displayState.wsAttempt += 1;
      displayState.wsReconnectTimer = setTimeout(connectWebSocket, waitMs);
    };

    ws.addEventListener('close', scheduleReconnect);
    ws.addEventListener('error', () => {
      try {
        ws.close();
      } catch {
        // Ignore close error
      }
    });
  } catch {
    startSseFallback();
  }
}

function toggleFullscreen() {
  const docEl = document.documentElement;
  const fsEl =
    document.fullscreenElement ||
    document.webkitFullscreenElement ||
    document.mozFullScreenElement ||
    document.msFullscreenElement;
  if (!fsEl) {
    const reqFs =
      docEl.requestFullscreen ||
      docEl.webkitRequestFullscreen ||
      docEl.mozRequestFullScreen ||
      docEl.msRequestFullscreen;
    if (typeof reqFs === 'function') {
      try {
        Promise.resolve(reqFs.call(docEl)).catch(() => {});
      } catch {
        // Ignore browser fullscreen block
      }
    }
  } else {
    const exitFs =
      document.exitFullscreen ||
      document.webkitExitFullscreen ||
      document.mozCancelFullScreen ||
      document.msExitFullscreen;
    if (typeof exitFs === 'function') {
      try {
        Promise.resolve(exitFs.call(document)).catch(() => {});
      } catch {
        // Ignore browser fullscreen exit error
      }
    }
  }
}

async function boot() {
  el('cdChannelLabel').textContent = `Layar Pelanggan • Saluran: ${channel}`;
  updateClock();
  setInterval(updateClock, 1000);

  const ok = await fetchInitialState();
  if (ok) {
    connectWebSocket();
    setInterval(() => {
      if (displayState.authBlocked) return;
      const wsOpen = displayState.ws && displayState.ws.readyState === 1;
      const sseOpen = displayState.sse && displayState.sse.readyState === 1;
      if (!wsOpen && !sseOpen) {
        fetchInitialState();
      }
    }, 5000);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !displayState.authBlocked) {
      fetchInitialState();
      if (!displayState.ws || displayState.ws.readyState !== 1) {
        connectWebSocket();
      }
    }
  });

  window.addEventListener('online', () => {
    if (!displayState.authBlocked) {
      fetchInitialState();
      connectWebSocket();
    }
  });

  window.addEventListener('offline', () => {
    if (!displayState.authBlocked) {
      setSyncStatus('reconnecting', 'Koneksi Terputus');
    }
  });

  document.addEventListener('dblclick', () => {
    toggleFullscreen();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'f' || e.key === 'F') {
      toggleFullscreen();
    }
  });
}

boot();
