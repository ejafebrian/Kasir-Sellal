import crypto from 'crypto';
import { WebSocketServer } from 'ws';
import { getMediaAsset, withDbRead } from './_db.js';
import { isValidDocId } from './_auth.js';

const DEFAULT_CHANNEL = 'main';
const PAID_DISPLAY_DURATION_MS = 4500;
const NOTICE_DISPLAY_DURATION_MS = 3500;
const MAX_ACTIVE_CHANNELS = 100;

const channelStates = new Map();
const wsSubscribers = new Map(); // channel -> Set<WebSocket>
const sseSubscribers = new Map(); // channel -> Set<ServerResponse>
const resetTimers = new Map(); // channel -> Timeout

let seqCounter = 1;

export function normalizeDisplayChannel(rawChannel) {
  const clean = String(rawChannel || '').trim();
  if (!clean) return DEFAULT_CHANNEL;
  return isValidDocId(clean) && clean.length <= 64 ? clean : DEFAULT_CHANNEL;
}

function getOrCreateChannelRecord(channel) {
  const key = normalizeDisplayChannel(channel);
  if (!channelStates.has(key)) {
    if (channelStates.size >= MAX_ACTIVE_CHANNELS) {
      const oldestKey = channelStates.keys().next().value;
      if (oldestKey) channelStates.delete(oldestKey);
    }
    channelStates.set(key, {
      channel: key,
      phase: 'idle', // 'idle' | 'cart' | 'qris' | 'paid' | 'cancelled' | 'expired'
      clientTxId: '',
      items: [],
      diskon: 0,
      qrisIntentId: '',
      qrisQrDataUrl: '',
      paidInfo: null,
      paidUntilMs: 0,
      noticeInfo: null,
      noticeUntilMs: 0,
      seq: seqCounter++,
      updatedAtIso: new Date().toISOString(),
    });
  }
  return channelStates.get(key);
}

function clearChannelResetTimer(channel) {
  const existing = resetTimers.get(channel);
  if (existing) {
    clearTimeout(existing);
    resetTimers.delete(channel);
  }
}

function getConnectedCountForChannel(channel) {
  const key = normalizeDisplayChannel(channel);
  const wsCount = wsSubscribers.get(key)?.size || 0;
  const sseCount = sseSubscribers.get(key)?.size || 0;
  return wsCount + sseCount;
}

function buildPublicStoreInfo(settings = {}) {
  const rawName = String(settings?.storeName || '').trim();
  const rawSlogan = String(settings?.slogan || '').trim();
  const logoAssetId = String(settings?.logoAssetId || '').trim();
  return {
    storeName: rawName || 'Sistem Kasir POS',
    slogan: rawSlogan || 'Selamat Datang & Selamat Berbelanja',
    logoUrl: logoAssetId && isValidDocId(logoAssetId)
      ? `/api/customer-display/media/${encodeURIComponent(logoAssetId)}`
      : '',
  };
}

function buildFeaturedProducts(db) {
  const products = Array.isArray(db?.products) ? db.products : [];
  return products
    .filter((p) => p && p.aktif !== false && Number(p.stok) > 0)
    .sort((a, b) => {
      const aHasImg = a.imageAssetId ? 1 : 0;
      const bHasImg = b.imageAssetId ? 1 : 0;
      return bHasImg - aHasImg;
    })
    .slice(0, 4)
    .map((p) => ({
      id: p.id,
      nama: p.nama,
      kategori: p.kategori || 'Menu',
      deskripsi: p.deskripsi || '',
      harga: Number(p.harga) || 0,
      imageUrl:
        p.imageAssetId && isValidDocId(p.imageAssetId)
          ? `/api/customer-display/media/${encodeURIComponent(p.imageAssetId)}`
          : '',
    }));
}

export function buildCustomerDisplaySnapshot(channel, db) {
  const key = normalizeDisplayChannel(channel);
  const record = getOrCreateChannelRecord(key);
  const nowMs = Date.now();

  if (record.phase === 'paid' && record.paidUntilMs > 0 && nowMs >= record.paidUntilMs) {
    record.phase = 'idle';
    record.clientTxId = '';
    record.items = [];
    record.diskon = 0;
    record.qrisIntentId = '';
    record.qrisQrDataUrl = '';
    record.paidInfo = null;
    record.paidUntilMs = 0;
    record.updatedAtIso = new Date().toISOString();
    record.seq = seqCounter++;
  } else if (
    (record.phase === 'cancelled' || record.phase === 'expired') &&
    record.noticeUntilMs > 0 &&
    nowMs >= record.noticeUntilMs
  ) {
    record.phase = record.items.length > 0 ? 'cart' : 'idle';
    record.qrisIntentId = '';
    record.qrisQrDataUrl = '';
    record.noticeInfo = null;
    record.noticeUntilMs = 0;
    record.updatedAtIso = new Date().toISOString();
    record.seq = seqCounter++;
  }

  const store = buildPublicStoreInfo(db?.storeSettings);
  const featuredProducts = buildFeaturedProducts(db);
  const productsById = new Map(
    (Array.isArray(db?.products) ? db.products : []).map((p) => [p.id, p])
  );

  const verifiedItems = [];
  let subtotal = 0;
  let totalItem = 0;
  for (const rawItem of record.items || []) {
    const prod = productsById.get(rawItem.id);
    if (!prod || prod.aktif === false) continue;
    const qty = Math.max(1, Math.min(10000, Math.round(Number(rawItem.qty) || 0)));
    const harga = Number(prod.harga) || 0;
    const lineTotal = harga * qty;
    subtotal += lineTotal;
    totalItem += qty;
    verifiedItems.push({
      id: prod.id,
      nama: prod.nama,
      kategori: prod.kategori || '',
      harga,
      qty,
      subtotal: lineTotal,
      imageUrl:
        prod.imageAssetId && isValidDocId(prod.imageAssetId)
          ? `/api/customer-display/media/${encodeURIComponent(prod.imageAssetId)}`
          : '',
    });
  }

  const diskon = Math.max(0, Math.min(subtotal, Math.round(Number(record.diskon) || 0)));
  const total = Math.max(0, subtotal - diskon);

  let effectivePhase = record.phase;
  let qrisPayload = null;

  if (effectivePhase === 'qris') {
    const intent = Array.isArray(db?.qrisIntents)
      ? db.qrisIntents.find((i) => i.id === record.qrisIntentId)
      : null;

    if (!intent) {
      effectivePhase = verifiedItems.length > 0 ? 'cart' : 'idle';
    } else {
      const expiresMs = intent.expiresAtIso ? Date.parse(intent.expiresAtIso) : 0;
      const isExpired =
        intent.status === 'expired' ||
        (intent.status === 'pending' && expiresMs > 0 && nowMs >= expiresMs);

      if (intent.status === 'paid') {
        effectivePhase = 'paid';
      } else if (intent.status === 'cancelled') {
        effectivePhase = 'cancelled';
      } else if (isExpired) {
        effectivePhase = 'expired';
      } else {
        qrisPayload = {
          intentId: intent.id,
          amount: intent.amount,
          merchantName: intent.merchantName || store.storeName,
          merchantCity: intent.merchantCity || 'INDONESIA',
          qrDataUrl: record.qrisQrDataUrl || '',
          status: 'pending',
          expiresAtIso: intent.expiresAtIso || null,
          isSandboxTemplate: Boolean(intent.isSandboxTemplate),
        };
      }
    }
  }

  if (effectivePhase === 'cart' && verifiedItems.length === 0) {
    effectivePhase = 'idle';
  }

  return {
    channel: key,
    seq: record.seq,
    phase: effectivePhase,
    updatedAtIso: record.updatedAtIso,
    connectedDisplays: getConnectedCountForChannel(key),
    store,
    featuredProducts,
    order: {
      items: verifiedItems,
      subtotal,
      diskon,
      total,
      totalItem,
    },
    qris: qrisPayload,
    paid: effectivePhase === 'paid' ? record.paidInfo : null,
    notice:
      effectivePhase === 'cancelled' || effectivePhase === 'expired'
        ? record.noticeInfo || {
            message:
              effectivePhase === 'expired'
                ? 'Waktu pembayaran QRIS telah habis.'
                : 'Pembayaran QRIS dibatalkan oleh kasir.',
          }
        : null,
  };
}

export function broadcastCustomerDisplaySnapshot(channel, db) {
  const key = normalizeDisplayChannel(channel);
  const snapshot = buildCustomerDisplaySnapshot(key, db);
  const wsSet = wsSubscribers.get(key);
  if (wsSet && wsSet.size > 0) {
    const packet = JSON.stringify({ type: 'state', payload: snapshot });
    for (const ws of wsSet) {
      if (ws.readyState === 1) {
        try {
          ws.send(packet);
        } catch {
          // Ignore closed socket write
        }
      }
    }
  }
  const sseSet = sseSubscribers.get(key);
  if (sseSet && sseSet.size > 0) {
    const serialized = `event: state\ndata: ${JSON.stringify(snapshot)}\n\n`;
    for (const res of sseSet) {
      try {
        res.write(serialized);
      } catch {
        // Ignore closed SSE response
      }
    }
  }
  return snapshot;
}

function scheduleAutoResetToIdle(channel, delayMs) {
  const key = normalizeDisplayChannel(channel);
  clearChannelResetTimer(key);
  const timer = setTimeout(async () => {
    resetTimers.delete(key);
    try {
      await withDbRead((db) => {
        broadcastCustomerDisplaySnapshot(key, db);
      });
    } catch {
      // Non-blocking auto reset
    }
  }, delayMs);
  if (typeof timer.unref === 'function') timer.unref();
  resetTimers.set(key, timer);
}

export function notifyDisplayQrisCreated(channel, db, { intent, qrDataUrl }) {
  const key = normalizeDisplayChannel(channel || intent?.displayChannel);
  clearChannelResetTimer(key);
  const record = getOrCreateChannelRecord(key);
  record.phase = 'qris';
  record.clientTxId = intent.clientTxId || '';
  record.items = Array.isArray(intent.items) ? intent.items : [];
  record.diskon = Number(intent.diskon) || 0;
  record.qrisIntentId = intent.id;
  record.qrisQrDataUrl = qrDataUrl || '';
  record.paidInfo = null;
  record.paidUntilMs = 0;
  record.noticeInfo = null;
  record.noticeUntilMs = 0;
  record.updatedAtIso = new Date().toISOString();
  record.seq = seqCounter++;
  return broadcastCustomerDisplaySnapshot(key, db);
}

export function notifyDisplayQrisCancelled(db, intent, reason = 'cancelled') {
  const key = normalizeDisplayChannel(intent?.displayChannel);
  const record = getOrCreateChannelRecord(key);
  if (record.qrisIntentId && intent?.id && record.qrisIntentId !== intent.id) {
    return null;
  }
  const phase = reason === 'expired' ? 'expired' : 'cancelled';
  record.phase = phase;
  record.qrisIntentId = '';
  record.qrisQrDataUrl = '';
  record.noticeInfo = {
    message:
      phase === 'expired'
        ? 'Kode QRIS telah kedaluwarsa. Silakan minta kasir membuat QRIS baru.'
        : 'Pembayaran QRIS dibatalkan oleh kasir.',
    amount: Number(intent?.amount) || 0,
    updatedAtIso: new Date().toISOString(),
  };
  record.noticeUntilMs = Date.now() + NOTICE_DISPLAY_DURATION_MS;
  record.updatedAtIso = new Date().toISOString();
  record.seq = seqCounter++;
  const snap = broadcastCustomerDisplaySnapshot(key, db);
  scheduleAutoResetToIdle(key, NOTICE_DISPLAY_DURATION_MS + 100);
  return snap;
}

export function notifyDisplayPaymentPaid(db, { channel, transaction, intent, source = 'backend' }) {
  const key = normalizeDisplayChannel(channel || intent?.displayChannel);
  const record = getOrCreateChannelRecord(key);
  const nowMs = Date.now();
  record.phase = 'paid';
  record.clientTxId = transaction?.clientTxId || '';
  record.qrisIntentId = '';
  record.qrisQrDataUrl = '';
  record.noticeInfo = null;
  record.noticeUntilMs = 0;
  record.paidInfo = {
    txNumber: transaction?.txNumber || '-',
    total: Number(transaction?.total) || 0,
    metode: transaction?.metode || 'QRIS',
    paidAtIso: transaction?.createdAtIso || new Date(nowMs).toISOString(),
    source,
  };
  record.paidUntilMs = nowMs + PAID_DISPLAY_DURATION_MS;
  record.updatedAtIso = new Date(nowMs).toISOString();
  record.seq = seqCounter++;
  const snap = broadcastCustomerDisplaySnapshot(key, db);
  scheduleAutoResetToIdle(key, PAID_DISPLAY_DURATION_MS + 100);
  return snap;
}

export async function updateCustomerDisplayCartHandler(req, res) {
  try {
    const channel = normalizeDisplayChannel(req.body?.channel);
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    const rawDiskon = Math.max(0, Math.round(Number(req.body?.diskon ?? 0) || 0));
    const clientTxId = String(req.body?.clientTxId || '').trim().slice(0, 64);

    // Keamanan: Endpoint kasir HANYA boleh mengirim daftar item keranjang/reset ke idle.
    // Status 'paid' atau 'qris' hanya boleh diubah oleh backend payment/checkout flow.
    const cleanItems = rawItems
      .slice(0, 50)
      .map((item) => ({
        id: String(item?.id || '').trim(),
        qty: Math.round(Number(item?.qty) || 0),
      }))
      .filter((item) => isValidDocId(item.id) && item.qty > 0 && item.qty <= 10000);

    const snapshot = await withDbRead((db) => {
      const record = getOrCreateChannelRecord(channel);
      const nowMs = Date.now();

      // Jangan timpa layar 'paid' yang baru saja tampil bila kasir hanya mengosongkan keranjang setelah lunas
      if (record.phase === 'paid' && record.paidUntilMs > nowMs && cleanItems.length === 0) {
        return buildCustomerDisplaySnapshot(channel, db);
      }

      clearChannelResetTimer(channel);
      record.items = cleanItems;
      record.diskon = rawDiskon;
      record.clientTxId = clientTxId;
      record.qrisIntentId = '';
      record.qrisQrDataUrl = '';
      record.paidInfo = null;
      record.paidUntilMs = 0;
      record.noticeInfo = null;
      record.noticeUntilMs = 0;
      record.phase = cleanItems.length > 0 ? 'cart' : 'idle';
      record.updatedAtIso = new Date(nowMs).toISOString();
      record.seq = seqCounter++;
      return broadcastCustomerDisplaySnapshot(channel, db);
    });

    return res.json(snapshot);
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal menyinkronkan layar pelanggan.' });
  }
}

export async function getCustomerDisplayStateHandler(req, res) {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const channel = normalizeDisplayChannel(req.query?.channel);
    const snapshot = await withDbRead((db) => buildCustomerDisplaySnapshot(channel, db));
    return res.json(snapshot);
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memuat layar pelanggan.' });
  }
}

export async function streamCustomerDisplayHandler(req, res) {
  const channel = normalizeDisplayChannel(req.query?.channel);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  if (!sseSubscribers.has(channel)) {
    sseSubscribers.set(channel, new Set());
  }
  const set = sseSubscribers.get(channel);
  set.add(res);

  try {
    const initial = await withDbRead((db) => buildCustomerDisplaySnapshot(channel, db));
    res.write(`event: state\ndata: ${JSON.stringify(initial)}\n\n`);
  } catch {
    // Ignore initial write failure
  }

  const keepalive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(keepalive);
      set.delete(res);
    }
  }, 20000);
  if (typeof keepalive.unref === 'function') keepalive.unref();

  req.on('close', () => {
    clearInterval(keepalive);
    set.delete(res);
    if (set.size === 0) {
      sseSubscribers.delete(channel);
    }
  });
}

export async function publicCustomerDisplayMediaHandler(req, res) {
  try {
    const assetId = String(req.params?.assetId || '').trim();
    if (!isValidDocId(assetId)) {
      return res.status(400).json({ message: 'ID gambar tidak valid.' });
    }

    const allowed = await withDbRead((db) => {
      if (db.storeSettings?.logoAssetId === assetId) return true;
      return (db.products || []).some((p) => p.aktif !== false && p.imageAssetId === assetId);
    });
    if (!allowed) {
      return res.status(404).json({ message: 'Gambar tidak ditemukan.' });
    }

    const asset = await getMediaAsset(assetId);
    if (!asset?.dataUrl || !asset?.mimeType) {
      return res.status(404).json({ message: 'Gambar tidak ditemukan.' });
    }

    const prefix = `data:${asset.mimeType};base64,`;
    if (!String(asset.dataUrl).startsWith(prefix)) {
      return res.status(404).json({ message: 'Format gambar tidak valid.' });
    }
    const buf = Buffer.from(asset.dataUrl.slice(prefix.length), 'base64');
    res.setHeader('Content-Type', asset.mimeType);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send(buf);
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memuat gambar.' });
  }
}

export function attachCustomerDisplayWebSocket(httpServer) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  httpServer.on('upgrade', (req, socket, head) => {
    try {
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (parsedUrl.pathname !== '/ws/customer-display') {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req, parsedUrl);
      });
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', async (ws, _req, parsedUrl) => {
    const channel = normalizeDisplayChannel(parsedUrl?.searchParams?.get('channel'));
    if (!wsSubscribers.has(channel)) {
      wsSubscribers.set(channel, new Set());
    }
    const set = wsSubscribers.get(channel);
    set.add(ws);
    ws.isAlive = true;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    // Layar pelanggan bersifat read-only: tolak mutasi state dari WebSocket publik, hanya izinkan ping
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw || '{}'));
        if (msg?.type === 'ping' && ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
      } catch {
        // Ignore malformed non-ping frames
      }
    });

    try {
      const initial = await withDbRead((db) => buildCustomerDisplaySnapshot(channel, db));
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'state', payload: initial }));
      }
    } catch {
      // Keep socket open for future updates
    }

    const cleanup = () => {
      set.delete(ws);
      if (set.size === 0) {
        wsSubscribers.delete(channel);
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  const heartbeat = setInterval(() => {
    for (const set of wsSubscribers.values()) {
      for (const ws of set) {
        if (ws.isAlive === false) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        try {
          ws.ping();
        } catch {
          // Ignore ping failure
        }
      }
    }
  }, 25000);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  return {
    wss,
    close: () => {
      clearInterval(heartbeat);
      wss.close();
    },
  };
}

export function getDisplaySessionTokenTag() {
  return crypto.randomBytes(4).toString('hex');
}
