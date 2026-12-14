import crypto from 'crypto';
import { WebSocketServer } from 'ws';
import { getSupabaseAdmin, isSupabaseConfigured } from './_supabase.js';
import { isValidDocId, timingSafeEqualStr } from './_auth.js';

const DEFAULT_CHANNEL = 'main';
const PAID_DISPLAY_DURATION_MS = 5000;
const NOTICE_DISPLAY_DURATION_MS = 3500;
const MAX_ACTIVE_CHANNELS = 100;
const MAX_INTENT_CHANNEL_MAP = 500;

const ephemeralSigningKey = crypto.randomBytes(32).toString('hex');

const channelStates = new Map();
const wsSubscribers = new Map(); // channel -> Set<WebSocket>
const sseSubscribers = new Map(); // channel -> Set<ServerResponse>
const resetTimers = new Map(); // channel -> Timeout
const intentChannelMap = new Map(); // intentId -> channel

let seqCounter = 1;

function getDisplaySigningKey() {
  const configured = String(process.env.DISPLAY_TOKEN_SECRET || '').trim();
  if (configured) return configured;
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (serviceKey) return `pos-cd:${serviceKey}`;
  return ephemeralSigningKey;
}

export function normalizeDisplayChannel(rawChannel) {
  const clean = String(rawChannel || '').trim();
  if (!clean) return DEFAULT_CHANNEL;
  return isValidDocId(clean) && clean.length <= 64 ? clean : DEFAULT_CHANNEL;
}

export function createDisplayToken(channel) {
  const key = normalizeDisplayChannel(channel);
  const sig = crypto
    .createHmac('sha256', getDisplaySigningKey())
    .update(`display-v1:${key}`)
    .digest('base64url');
  return `cd1.${sig}`;
}

export function verifyDisplayToken(channel, rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) return false;
  const expected = createDisplayToken(channel);
  return timingSafeEqualStr(token, expected);
}

function extractDisplayToken(req, parsedUrl = null) {
  const headerToken = String(req?.headers?.['x-display-token'] || '').trim();
  if (headerToken) return headerToken;
  const queryToken = String(
    req?.query?.token ?? parsedUrl?.searchParams?.get('token') ?? ''
  ).trim();
  return queryToken;
}

function assertDisplayAuthorized(req, res, channel) {
  const token = extractDisplayToken(req);
  if (!token) {
    res.status(401).json({
      code: 'MISSING_DISPLAY_TOKEN',
      message: 'Token layar pelanggan diperlukan.',
    });
    return false;
  }
  if (!verifyDisplayToken(channel, token)) {
    res.status(401).json({
      code: 'INVALID_DISPLAY_TOKEN',
      message: 'Token layar pelanggan tidak valid atau sudah diperbarui.',
    });
    return false;
  }
  return true;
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

function rememberIntentChannel(intentId, channel) {
  if (!intentId) return;
  if (intentChannelMap.size >= MAX_INTENT_CHANNEL_MAP) {
    const oldest = intentChannelMap.keys().next().value;
    if (oldest) intentChannelMap.delete(oldest);
  }
  intentChannelMap.set(intentId, normalizeDisplayChannel(channel));
}

function resolveChannelForIntent(explicitChannel, intent) {
  if (explicitChannel && isValidDocId(String(explicitChannel).trim())) {
    return normalizeDisplayChannel(explicitChannel);
  }
  if (intent?.displayChannel) {
    return normalizeDisplayChannel(intent.displayChannel);
  }
  if (intent?.id && intentChannelMap.has(intent.id)) {
    return intentChannelMap.get(intent.id);
  }
  return DEFAULT_CHANNEL;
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

function buildDisplayMediaUrl(assetId, channel, displayToken) {
  if (!assetId || !isValidDocId(assetId)) return '';
  return `/api/customer-display/media/${encodeURIComponent(assetId)}?channel=${encodeURIComponent(channel)}&token=${encodeURIComponent(displayToken)}`;
}

function buildPublicStoreInfo(settingsRow = {}, channel, displayToken) {
  const rawName = String(settingsRow?.store_name ?? settingsRow?.storeName ?? '').trim();
  const rawSlogan = String(settingsRow?.slogan ?? '').trim();
  const logoAssetId = String(settingsRow?.logo_asset_id ?? settingsRow?.logoAssetId ?? '').trim();
  const cleanName = !rawName || /sellal/i.test(rawName) ? 'Sistem Kasir POS' : rawName;
  const cleanSlogan = rawSlogan
    ? rawSlogan.replace(/sellal/gi, '').trim() || 'Selamat Datang & Selamat Berbelanja'
    : 'Selamat Datang & Selamat Berbelanja';

  return {
    storeName: cleanName,
    slogan: cleanSlogan,
    logoUrl: buildDisplayMediaUrl(logoAssetId, channel, displayToken),
  };
}

async function loadDisplayContextFromSupabase(record, preloadedSettings = null) {
  if (!isSupabaseConfigured()) {
    return {
      settingsRow: preloadedSettings || {},
      productRows: [],
      intentRow: null,
    };
  }
  try {
    const admin = getSupabaseAdmin();
    const itemIds = [...new Set((record.items || []).map((i) => i.id).filter(isValidDocId))];

    const settingsPromise = preloadedSettings
      ? Promise.resolve({ data: preloadedSettings, error: null })
      : admin.from('store_settings').select('store_name, slogan, logo_asset_id').eq('id', 1).maybeSingle();

    const productsPromise =
      itemIds.length > 0
        ? admin
            .from('products')
            .select('id, nama, kategori, harga, aktif, image_asset_id')
            .in('id', itemIds)
        : Promise.resolve({ data: [], error: null });

    const intentPromise =
      record.phase === 'qris' && record.qrisIntentId
        ? admin.from('qris_intents').select('*').eq('id', record.qrisIntentId).maybeSingle()
        : Promise.resolve({ data: null, error: null });

    const [{ data: settingsRow }, { data: productRows }, { data: intentRow }] = await Promise.all([
      settingsPromise,
      productsPromise,
      intentPromise,
    ]);

    return {
      settingsRow: settingsRow || {},
      productRows: Array.isArray(productRows) ? productRows : [],
      intentRow: intentRow || null,
    };
  } catch {
    return {
      settingsRow: preloadedSettings || {},
      productRows: [],
      intentRow: null,
    };
  }
}

export async function buildCustomerDisplaySnapshot(channel, preloaded = null) {
  const key = normalizeDisplayChannel(channel);
  const record = getOrCreateChannelRecord(key);
  const nowMs = Date.now();
  const displayToken = createDisplayToken(key);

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

  const ctx = preloaded || (await loadDisplayContextFromSupabase(record));
  const store = buildPublicStoreInfo(ctx.settingsRow, key, displayToken);
  const productsById = new Map((ctx.productRows || []).map((p) => [p.id, p]));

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
      imageUrl: buildDisplayMediaUrl(prod.image_asset_id, key, displayToken),
    });
  }

  const diskon = Math.max(0, Math.min(subtotal, Math.round(Number(record.diskon) || 0)));
  const total = Math.max(0, subtotal - diskon);

  let effectivePhase = record.phase;
  let qrisPayload = null;

  if (effectivePhase === 'qris') {
    const intent = ctx.intentRow;
    if (!intent) {
      effectivePhase = verifiedItems.length > 0 ? 'cart' : 'idle';
    } else {
      const expiresMs = intent.expires_at_iso ? Date.parse(intent.expires_at_iso) : 0;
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
          amount: Number(intent.amount) || total,
          merchantName: intent.merchant_name || store.storeName,
          merchantCity: intent.merchant_city || 'INDONESIA',
          qrDataUrl: record.qrisQrDataUrl || '',
          status: 'pending',
          expiresAtIso: intent.expires_at_iso || null,
          isSandboxTemplate: Boolean(intent.is_sandbox_template),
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

export async function broadcastCustomerDisplaySnapshot(channel, preloaded = null) {
  const key = normalizeDisplayChannel(channel);
  const snapshot = await buildCustomerDisplaySnapshot(key, preloaded);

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
      await broadcastCustomerDisplaySnapshot(key);
    } catch {
      // Non-blocking auto reset
    }
  }, delayMs);
  if (typeof timer.unref === 'function') timer.unref();
  resetTimers.set(key, timer);
}

export async function notifyDisplayQrisCreated(channel, { intent, qrDataUrl, storeSettings = null }) {
  const key = resolveChannelForIntent(channel, intent);
  rememberIntentChannel(intent?.id, key);
  clearChannelResetTimer(key);
  const record = getOrCreateChannelRecord(key);
  record.phase = 'qris';
  record.clientTxId = intent?.clientTxId || '';
  record.items = Array.isArray(intent?.items) ? intent.items : [];
  record.diskon = Number(intent?.diskon) || 0;
  record.qrisIntentId = intent?.id || '';
  record.qrisQrDataUrl = qrDataUrl || '';
  record.paidInfo = null;
  record.paidUntilMs = 0;
  record.noticeInfo = null;
  record.noticeUntilMs = 0;
  record.updatedAtIso = new Date().toISOString();
  record.seq = seqCounter++;
  return broadcastCustomerDisplaySnapshot(key, storeSettings ? undefined : null);
}

export async function notifyDisplayQrisCancelled(intent, reason = 'cancelled') {
  const key = resolveChannelForIntent(null, intent);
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
  const snap = await broadcastCustomerDisplaySnapshot(key);
  scheduleAutoResetToIdle(key, NOTICE_DISPLAY_DURATION_MS + 100);
  return snap;
}

export async function notifyDisplayPaymentPaid({ channel = '', transaction, intent = null, source = 'backend' }) {
  const key = resolveChannelForIntent(channel, intent);
  if (intent?.id) intentChannelMap.delete(intent.id);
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
  const snap = await broadcastCustomerDisplaySnapshot(key);
  scheduleAutoResetToIdle(key, PAID_DISPLAY_DURATION_MS + 100);
  return snap;
}

export async function getDisplayPairingHandler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const channel = normalizeDisplayChannel(req.query?.channel);
  const displayToken = createDisplayToken(channel);
  const displayPath = `/customer-display?channel=${encodeURIComponent(channel)}&token=${encodeURIComponent(displayToken)}`;
  return res.json({
    channel,
    displayToken,
    displayPath,
    connectedDisplays: getConnectedCountForChannel(channel),
  });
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

    const record = getOrCreateChannelRecord(channel);
    const nowMs = Date.now();

    // Jangan timpa layar 'paid' yang baru saja tampil bila kasir hanya mengosongkan keranjang setelah lunas
    if (record.phase === 'paid' && record.paidUntilMs > nowMs && cleanItems.length === 0) {
      const snap = await buildCustomerDisplaySnapshot(channel);
      return res.json(snap);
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

    const snapshot = await broadcastCustomerDisplaySnapshot(channel);
    return res.json(snapshot);
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal menyinkronkan layar pelanggan.' });
  }
}

export async function getCustomerDisplayStateHandler(req, res) {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const channel = normalizeDisplayChannel(req.query?.channel);
    if (!assertDisplayAuthorized(req, res, channel)) return;
    const snapshot = await buildCustomerDisplaySnapshot(channel);
    return res.json(snapshot);
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memuat layar pelanggan.' });
  }
}

export async function streamCustomerDisplayHandler(req, res) {
  const channel = normalizeDisplayChannel(req.query?.channel);
  if (!assertDisplayAuthorized(req, res, channel)) return;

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
    const initial = await buildCustomerDisplaySnapshot(channel);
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
    const channel = normalizeDisplayChannel(req.query?.channel);
    if (!assertDisplayAuthorized(req, res, channel)) return;

    const assetId = String(req.params?.assetId || '').trim();
    if (!isValidDocId(assetId)) {
      return res.status(400).json({ message: 'ID gambar tidak valid.' });
    }
    if (!isSupabaseConfigured()) {
      return res.status(404).json({ message: 'Gambar tidak tersedia.' });
    }

    const admin = getSupabaseAdmin();
    const record = getOrCreateChannelRecord(channel);
    const activeItemIds = [...new Set((record.items || []).map((i) => i.id).filter(isValidDocId))];

    const [{ data: settingsRow }, { data: cartProducts }] = await Promise.all([
      admin.from('store_settings').select('logo_asset_id').eq('id', 1).maybeSingle(),
      activeItemIds.length > 0
        ? admin.from('products').select('image_asset_id').in('id', activeItemIds).eq('aktif', true)
        : Promise.resolve({ data: [] }),
    ]);

    const isStoreLogo = settingsRow?.logo_asset_id === assetId;
    const isInActiveCart = (cartProducts || []).some((p) => p.image_asset_id === assetId);
    if (!isStoreLogo && !isInActiveCart) {
      return res.status(404).json({ message: 'Gambar tidak tersedia untuk tampilan aktif.' });
    }

    const { data: asset } = await admin
      .from('media_assets')
      .select('data_url, mime_type')
      .eq('asset_id', assetId)
      .maybeSingle();

    if (!asset?.data_url || !asset?.mime_type) {
      return res.status(404).json({ message: 'Gambar tidak ditemukan.' });
    }

    const prefix = `data:${asset.mime_type};base64,`;
    if (!String(asset.data_url).startsWith(prefix)) {
      return res.status(404).json({ message: 'Format gambar tidak valid.' });
    }
    const buf = Buffer.from(asset.data_url.slice(prefix.length), 'base64');
    res.setHeader('Content-Type', asset.mime_type);
    res.setHeader('Cache-Control', 'private, max-age=300');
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
      const channel = normalizeDisplayChannel(parsedUrl.searchParams.get('channel'));
      const token = extractDisplayToken(req, parsedUrl);
      if (!verifyDisplayToken(channel, token)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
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

    // Layar pelanggan bersifat read-only: tolak seluruh mutasi state dari WebSocket, hanya izinkan ping
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw || '{}'));
        if (msg?.type === 'ping' && ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          return;
        }
        if (ws.readyState === 1) {
          ws.send(
            JSON.stringify({
              type: 'error',
              code: 'READ_ONLY_DISPLAY',
              message: 'Layar pelanggan hanya-baca dan tidak menerima mutasi transaksi.',
            })
          );
        }
      } catch {
        // Ignore malformed non-ping frames
      }
    });

    try {
      const initial = await buildCustomerDisplaySnapshot(channel);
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
