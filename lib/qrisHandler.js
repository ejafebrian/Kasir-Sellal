import crypto from 'crypto';
import { sanitizePublicStoreSettings, withDbRead, withDbTransaction } from './_db.js';
import { generateOpaqueToken, hashToken, isValidDocId, timingSafeEqualStr } from './_auth.js';
import { computeVerifiedCartTotals, executeAtomicCheckout } from './checkout.js';
import {
  convertStaticToDynamicQris,
  createSandboxSampleStaticQris,
  parseDanaPaymentNotification,
} from './qris.js';

// Subscriber SSE per intentId agar kasir mendapat konfirmasi lunas instan tanpa delay
const sseSubscribers = new Map();

export function subscribeQrisIntent(intentId, res) {
  if (!sseSubscribers.has(intentId)) {
    sseSubscribers.set(intentId, new Set());
  }
  const set = sseSubscribers.get(intentId);
  set.add(res);
  return () => {
    set.delete(res);
    if (set.size === 0) {
      sseSubscribers.delete(intentId);
    }
  };
}

function broadcastIntentUpdate(intentId, eventName, data) {
  const subs = sseSubscribers.get(intentId);
  if (!subs || subs.size === 0) return;
  const serialized = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of subs) {
    try {
      res.write(serialized);
    } catch {
      // Koneksi client ditutup
    }
  }
}

function maskSecret(token) {
  const s = String(token || '');
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

function verifyWebhookAuth(req, storeSettings) {
  const headerSecret = String(req.headers['x-webhook-secret'] || '').trim();
  const authHeader = String(req.headers.authorization || '').trim();
  const bearerSecret = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const querySecret = String(req.query?.token || req.query?.secret || '').trim();
  const bodySecret = String(req.body?.token || req.body?.secret || '').trim();
  const provided = headerSecret || bearerSecret || querySecret || bodySecret;

  const envSecret = String(process.env.DANA_WEBHOOK_SECRET || '').trim();
  const storedHash = String(storeSettings?.danaWebhookSecretHash || '').trim();

  if (!envSecret && !storedHash) {
    return { configured: false, valid: false };
  }
  if (!provided) {
    return { configured: true, valid: false };
  }

  let valid = false;
  if (envSecret && timingSafeEqualStr(provided, envSecret)) {
    valid = true;
  }
  if (!valid && storedHash) {
    const providedHash = hashToken(provided);
    if (timingSafeEqualStr(providedHash, storedHash)) {
      valid = true;
    }
  }
  return { configured: true, valid };
}

function settlePendingIntentWithDana(db, { parsed, intentIdHint = '', source = 'dana-notification' }) {
  const nowIso = new Date().toISOString();
  const activePending = db.qrisIntents.filter((i) => i.status === 'pending');

  let targetIntent = null;
  if (intentIdHint) {
    targetIntent = activePending.find((i) => i.id === intentIdHint && i.amount === parsed.amount) || null;
  }
  if (!targetIntent) {
    // Pilih intent pending terbaru yang nominalnya sama persis
    targetIntent = activePending.find((i) => i.amount === parsed.amount) || null;
  }

  const notifRecord = {
    id: `dana_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    source,
    packageName: parsed.packageName || 'id.dana',
    amount: parsed.amount,
    sender: parsed.sender || '',
    summaryText: parsed.summaryText,
    status: targetIntent ? 'matched' : 'unmatched',
    intentId: targetIntent ? targetIntent.id : '',
    transactionId: '',
    txNumber: '',
    receivedAtIso: nowIso,
  };

  let transaction = null;
  if (targetIntent) {
    const outcome = executeAtomicCheckout(db, {
      username: targetIntent.kasir,
      clientTxId: targetIntent.clientTxId,
      pelanggan: targetIntent.pelanggan,
      metode: 'QRIS',
      diskon: targetIntent.diskon,
      bayar: targetIntent.amount,
      items: targetIntent.items,
      paymentProof: {
        source,
        packageName: parsed.packageName || 'id.dana',
        sender: parsed.sender || '',
        summaryText: parsed.summaryText,
        receivedAtIso: nowIso,
      },
    });
    transaction = outcome.transaction;
    targetIntent.status = 'paid';
    targetIntent.paidAtIso = nowIso;
    targetIntent.transactionId = transaction.id;
    targetIntent.txNumber = transaction.txNumber;
    targetIntent.danaNotification = {
      id: notifRecord.id,
      sender: notifRecord.sender,
      summaryText: notifRecord.summaryText,
      receivedAtIso: nowIso,
      source,
    };
    notifRecord.transactionId = transaction.id;
    notifRecord.txNumber = transaction.txNumber;
  }

  db.danaNotifications.unshift(notifRecord);
  if (db.danaNotifications.length > 200) {
    db.danaNotifications = db.danaNotifications.slice(0, 200);
  }

  return { notifRecord, targetIntent, transaction };
}

export async function getSampleStaticQrisHandler(req, res) {
  const settings = await withDbRead((db) => db.storeSettings || {});
  const sampleStaticQris = createSandboxSampleStaticQris(settings.storeName || 'WARUNG POS', settings.address);
  return res.json({ sampleStaticQris });
}

export async function sandboxConvertHandler(req, res) {
  try {
    const amount = Math.round(Number(req.body?.amount));
    if (!Number.isInteger(amount) || amount < 1 || amount > 100000000) {
      return res.status(400).json({ message: 'Nominal Sandbox harus bilangan bulat minimal Rp 1.' });
    }
    const useSample = Boolean(req.body?.useSample);
    const settings = await withDbRead((db) => db.storeSettings || {});
    let staticQrisInput = String(req.body?.staticQrisCode || '').trim();
    let isSampleTemplate = false;

    if (useSample || !staticQrisInput) {
      if (!useSample && settings.staticQrisCode) {
        staticQrisInput = settings.staticQrisCode;
      } else {
        staticQrisInput = createSandboxSampleStaticQris(settings.storeName || 'WARUNG POS', settings.address);
        isSampleTemplate = true;
      }
    }

    const converted = await convertStaticToDynamicQris(staticQrisInput, {
      amount,
      validateSourceCrc: true,
    });
    return res.json({ ...converted, isSampleTemplate });
  } catch (err) {
    return res.status(err.status || 400).json({ message: err.message || 'Gagal mengonversi kode QRIS EMVCo.' });
  }
}

export async function createQrisIntentHandler(req, res) {
  try {
    const clientTxId = String(req.body?.clientTxId || '').trim();
    const pelanggan = String(req.body?.pelanggan || '').trim().slice(0, 100) || '-';
    const rawDiskon = Math.round(Number(req.body?.diskon ?? 0));
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];

    if (!isValidDocId(clientTxId) || clientTxId.length < 6) {
      return res.status(400).json({ message: 'ID transaksi klien tidak valid.' });
    }

    const prep = await withDbRead((db) => {
      const existingTx = db.transactions.find((t) => t.id === `tx_${clientTxId}`);
      if (existingTx) {
        const existingIntent = db.qrisIntents.find((i) => i.clientTxId === clientTxId) || null;
        return { alreadyPaid: true, transaction: existingTx, intent: existingIntent };
      }

      const totals = computeVerifiedCartTotals(db, rawItems, rawDiskon);
      if (totals.total <= 0) {
        const err = new Error('Total tagihan QRIS harus lebih dari Rp 0. Gunakan Tunai untuk transaksi gratis.');
        err.status = 400;
        throw err;
      }

      const settings = db.storeSettings || {};
      let baseStaticQris = String(settings.staticQrisCode || '').trim();
      let isSandboxTemplate = false;
      if (!baseStaticQris) {
        baseStaticQris = createSandboxSampleStaticQris(settings.storeName || 'WARUNG POS', settings.address);
        isSandboxTemplate = true;
      }

      return {
        alreadyPaid: false,
        totals,
        baseStaticQris,
        isSandboxTemplate,
        itemsPayload: rawItems.map((i) => ({ id: String(i.id).trim(), qty: Math.round(Number(i.qty)) })),
      };
    });

    if (prep.alreadyPaid) {
      return res.json({
        alreadyPaid: true,
        intent: prep.intent,
        transaction: prep.transaction,
      });
    }

    const converted = await convertStaticToDynamicQris(prep.baseStaticQris, {
      amount: prep.totals.total,
      validateSourceCrc: true,
    });

    const intentId = `qris_${clientTxId}`;
    const nowIso = new Date().toISOString();

    const saved = await withDbTransaction((db) => {
      const existingTx = db.transactions.find((t) => t.id === `tx_${clientTxId}`);
      if (existingTx) {
        return { alreadyPaid: true, transaction: existingTx, intent: db.qrisIntents.find((i) => i.id === intentId) || null };
      }

      // Batalkan intent pending lama dari kasir yang sama jika membuat tagihan baru
      for (const oldIntent of db.qrisIntents) {
        if (oldIntent.kasir === req.posUser.username && oldIntent.status === 'pending' && oldIntent.id !== intentId) {
          oldIntent.status = 'cancelled';
        }
      }

      let intent = db.qrisIntents.find((i) => i.id === intentId);
      if (intent && intent.status === 'pending') {
        intent.amount = prep.totals.total;
        intent.subtotal = prep.totals.subtotal;
        intent.diskon = prep.totals.diskon;
        intent.pelanggan = pelanggan;
        intent.items = prep.itemsPayload;
        intent.dynamicQris = converted.dynamicQris;
        intent.crc = converted.crc;
        intent.merchantName = converted.merchantName;
        intent.merchantCity = converted.merchantCity;
        intent.isSandboxTemplate = prep.isSandboxTemplate;
        intent.updatedAtIso = nowIso;
      } else {
        intent = {
          id: intentId,
          clientTxId,
          kasir: req.posUser.username,
          pelanggan,
          items: prep.itemsPayload,
          subtotal: prep.totals.subtotal,
          diskon: prep.totals.diskon,
          amount: prep.totals.total,
          dynamicQris: converted.dynamicQris,
          crc: converted.crc,
          merchantName: converted.merchantName,
          merchantCity: converted.merchantCity,
          isSandboxTemplate: prep.isSandboxTemplate,
          status: 'pending',
          createdAtIso: nowIso,
          updatedAtIso: nowIso,
          paidAtIso: null,
          transactionId: null,
          txNumber: null,
          danaNotification: null,
        };
        db.qrisIntents.unshift(intent);
        if (db.qrisIntents.length > 200) {
          db.qrisIntents = db.qrisIntents.slice(0, 200);
        }
      }
      return { alreadyPaid: false, intent, transaction: null };
    });

    return res.status(saved.alreadyPaid ? 200 : 201).json({
      alreadyPaid: saved.alreadyPaid,
      intent: saved.intent,
      transaction: saved.transaction,
      qrDataUrl: converted.qrDataUrl,
      tags: converted.tags,
    });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal membuat QRIS dinamis.' });
  }
}

export async function getQrisIntentHandler(req, res) {
  const intentId = String(req.params?.intentId || '').trim();
  if (!isValidDocId(intentId)) {
    return res.status(400).json({ message: 'ID pembayaran QRIS tidak valid.' });
  }
  const result = await withDbRead((db) => {
    const intent = db.qrisIntents.find((i) => i.id === intentId);
    if (!intent) return null;
    if (req.posUser.role !== 'Admin' && intent.kasir !== req.posUser.username) {
      return 'forbidden';
    }
    const transaction = intent.transactionId
      ? db.transactions.find((t) => t.id === intent.transactionId) || null
      : null;
    return { intent, transaction };
  });

  if (result === null) {
    return res.status(404).json({ message: 'Tagihan QRIS tidak ditemukan.' });
  }
  if (result === 'forbidden') {
    return res.status(403).json({ message: 'Akses ditolak ke tagihan QRIS milik kasir lain.' });
  }
  return res.json(result);
}

export async function streamQrisIntentHandler(req, res) {
  const intentId = String(req.params?.intentId || '').trim();
  if (!isValidDocId(intentId)) {
    return res.status(400).json({ message: 'ID pembayaran QRIS tidak valid.' });
  }

  const stateCheck = await withDbRead((db) => {
    const intent = db.qrisIntents.find((i) => i.id === intentId);
    if (!intent) return null;
    if (req.posUser.role !== 'Admin' && intent.kasir !== req.posUser.username) {
      return 'forbidden';
    }
    const transaction = intent.transactionId
      ? db.transactions.find((t) => t.id === intent.transactionId) || null
      : null;
    return { intent, transaction };
  });

  if (stateCheck === null) {
    return res.status(404).json({ message: 'Tagihan QRIS tidak ditemukan.' });
  }
  if (stateCheck === 'forbidden') {
    return res.status(403).json({ message: 'Akses ditolak.' });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`event: status\ndata: ${JSON.stringify(stateCheck)}\n\n`);
  if (stateCheck.intent.status === 'paid' && stateCheck.transaction) {
    res.write(`event: paid\ndata: ${JSON.stringify(stateCheck)}\n\n`);
  }

  const unsubscribe = subscribeQrisIntent(intentId, res);
  const keepalive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(keepalive);
      unsubscribe();
    }
  }, 20000);

  req.on('close', () => {
    clearInterval(keepalive);
    unsubscribe();
  });
}

export async function cancelQrisIntentHandler(req, res) {
  const intentId = String(req.body?.intentId || '').trim();
  if (!isValidDocId(intentId)) {
    return res.status(400).json({ message: 'ID QRIS tidak valid.' });
  }
  await withDbTransaction((db) => {
    const intent = db.qrisIntents.find((i) => i.id === intentId);
    if (!intent) return;
    if (req.posUser.role !== 'Admin' && intent.kasir !== req.posUser.username) {
      const err = new Error('Akses ditolak.');
      err.status = 403;
      throw err;
    }
    if (intent.status === 'pending') {
      intent.status = 'cancelled';
      intent.updatedAtIso = new Date().toISOString();
    }
  });
  return res.json({ ok: true });
}

export async function confirmManualQrisHandler(req, res) {
  try {
    const intentId = String(req.body?.intentId || '').trim();
    if (!isValidDocId(intentId)) {
      return res.status(400).json({ message: 'ID tagihan QRIS tidak valid.' });
    }

    const result = await withDbTransaction((db) => {
      const intent = db.qrisIntents.find((i) => i.id === intentId);
      if (!intent) {
        const err = new Error('Tagihan QRIS tidak ditemukan.');
        err.status = 404;
        throw err;
      }
      if (req.posUser.role !== 'Admin' && intent.kasir !== req.posUser.username) {
        const err = new Error('Akses ditolak.');
        err.status = 403;
        throw err;
      }
      if (intent.status === 'paid' && intent.transactionId) {
        const existingTx = db.transactions.find((t) => t.id === intent.transactionId);
        return { idempotent: true, intent, transaction: existingTx };
      }
      const outcome = executeAtomicCheckout(db, {
        username: intent.kasir,
        clientTxId: intent.clientTxId,
        pelanggan: intent.pelanggan,
        metode: 'QRIS',
        diskon: intent.diskon,
        bayar: intent.amount,
        items: intent.items,
        paymentProof: {
          source: 'manual-kasir',
          verifiedBy: req.posUser.username,
          receivedAtIso: new Date().toISOString(),
        },
      });
      intent.status = 'paid';
      intent.paidAtIso = outcome.transaction.createdAtIso;
      intent.transactionId = outcome.transaction.id;
      intent.txNumber = outcome.transaction.txNumber;
      return { idempotent: outcome.idempotent, intent, transaction: outcome.transaction };
    });

    broadcastIntentUpdate(result.intent.id, 'paid', {
      intent: result.intent,
      transaction: result.transaction,
    });
    return res.json({
      message: 'Pembayaran QRIS berhasil dikonfirmasi lunas!',
      intent: result.intent,
      transaction: result.transaction,
    });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal mengonfirmasi QRIS.' });
  }
}

export async function danaWebhookHandler(req, res) {
  try {
    const authSnapshot = await withDbRead((db) => verifyWebhookAuth(req, db.storeSettings));
    if (!authSnapshot.configured) {
      return res.status(503).json({
        message: 'Webhook DANA belum memiliki secret. Atur DANA_WEBHOOK_SECRET atau buat Token Webhook di Pengaturan Admin.',
      });
    }
    if (!authSnapshot.valid) {
      return res.status(401).json({ message: 'Secret webhook DANA tidak valid atau tidak disertakan.' });
    }

    const parsed = parseDanaPaymentNotification({
      ...(req.body || {}),
      trustedWebhookSource: true,
    });
    const intentIdHint = isValidDocId(String(req.body?.intentId || '')) ? String(req.body.intentId).trim() : '';

    if (!parsed.valid) {
      const fallbackText = String(
        req.body?.rawText ||
          req.body?.text ||
          req.body?.notif_text ||
          req.body?.message ||
          req.body?.title ||
          parsed.reason
      ).slice(0, 260);
      await withDbTransaction((db) => {
        db.danaNotifications.unshift({
          id: `dana_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          source: 'dana-webhook',
          packageName: String(req.body?.packageName || req.body?.package || '').slice(0, 60),
          amount: 0,
          sender: '',
          summaryText: fallbackText,
          status: 'ignored',
          reason: parsed.reason,
          intentId: '',
          transactionId: '',
          txNumber: '',
          receivedAtIso: new Date().toISOString(),
        });
      });
      return res.status(200).json({
        accepted: false,
        ignored: true,
        reason: parsed.reason,
      });
    }

    const outcome = await withDbTransaction((db) =>
      settlePendingIntentWithDana(db, { parsed, intentIdHint, source: 'dana-webhook' })
    );

    if (outcome.targetIntent && outcome.transaction) {
      broadcastIntentUpdate(outcome.targetIntent.id, 'paid', {
        intent: outcome.targetIntent,
        transaction: outcome.transaction,
      });
    }

    return res.json({
      accepted: true,
      matched: Boolean(outcome.targetIntent),
      amount: parsed.amount,
      notification: outcome.notifRecord,
      intentId: outcome.targetIntent?.id || null,
      txNumber: outcome.transaction?.txNumber || null,
    });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal memproses notifikasi DANA.' });
  }
}

export async function sandboxSimulateDanaHandler(req, res) {
  try {
    const intentId = String(req.body?.intentId || '').trim();
    if (intentId && !isValidDocId(intentId)) {
      return res.status(400).json({ message: 'ID tagihan QRIS tidak valid.' });
    }

    const { sandboxEnabled, targetIntent } = await withDbRead((db) => ({
      sandboxEnabled: db.storeSettings?.qrisSandboxMode !== false,
      targetIntent: intentId ? db.qrisIntents.find((i) => i.id === intentId) || null : null,
    }));

    const pastedRawText = String(req.body?.rawText || '').trim();
    if (!pastedRawText && !sandboxEnabled && req.posUser.role !== 'Admin') {
      return res.status(403).json({ message: 'Mode Sandbox QRIS dinonaktifkan oleh Admin. Tempel teks notifikasi DANA asli.' });
    }
    if (targetIntent && req.posUser.role !== 'Admin' && targetIntent.kasir !== req.posUser.username) {
      return res.status(403).json({ message: 'Akses ditolak ke tagihan QRIS ini.' });
    }

    const fallbackAmount = targetIntent?.amount || Math.round(Number(req.body?.amount) || 0);
    const sampleNotifText =
      pastedRawText ||
      `DANA Bisnis: Pembayaran QRIS sebesar Rp ${fallbackAmount.toLocaleString('id-ID')} telah diterima di akun DANA`;

    const parsed = parseDanaPaymentNotification({
      packageName: String(req.body?.packageName || 'id.dana'),
      appName: 'DANA',
      title: String(req.body?.title || 'Notifikasi DANA'),
      text: sampleNotifText,
      trustedWebhookSource: Boolean(pastedRawText),
    });

    if (!parsed.valid) {
      return res.status(400).json({ message: parsed.reason });
    }

    const outcome = await withDbTransaction((db) =>
      settlePendingIntentWithDana(db, {
        parsed,
        intentIdHint: intentId,
        source: pastedRawText ? 'dana-notif-reader' : 'dana-sandbox-reader',
      })
    );

    if (outcome.targetIntent && outcome.transaction) {
      broadcastIntentUpdate(outcome.targetIntent.id, 'paid', {
        intent: outcome.targetIntent,
        transaction: outcome.transaction,
      });
    }

    return res.json({
      message: outcome.targetIntent
        ? `Notifikasi DANA terbaca (${parsed.amount}) & transaksi ${outcome.transaction.txNumber} otomatis lunas!`
        : `Notifikasi DANA terbaca (Rp ${parsed.amount.toLocaleString('id-ID')}), namun tidak ada tagihan QRIS pending dengan nominal tersebut.`,
      matched: Boolean(outcome.targetIntent),
      notification: outcome.notifRecord,
      intent: outcome.targetIntent,
      transaction: outcome.transaction,
    });
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal mensimulasikan notifikasi DANA.' });
  }
}

export async function getDanaNotificationsHandler(req, res) {
  const data = await withDbRead((db) => ({
    notifications: (db.danaNotifications || []).slice(0, 30),
    pendingCount: (db.qrisIntents || []).filter((i) => i.status === 'pending').length,
    storeSettings: sanitizePublicStoreSettings(db.storeSettings),
  }));
  return res.json(data);
}

export async function rotateDanaWebhookSecretHandler(req, res) {
  if (req.posUser.role !== 'Admin') {
    return res.status(403).json({ message: 'Hanya Admin yang dapat membuat atau merotasi token webhook DANA.' });
  }
  const rawSecret = `dana_wh_${generateOpaqueToken(24)}`;
  const secretHash = hashToken(rawSecret);

  const settings = await withDbTransaction((db) => {
    db.storeSettings.danaWebhookSecretHash = secretHash;
    db.storeSettings.updatedBy = req.posUser.username;
    db.storeSettings.updatedAt = new Date().toISOString();
    return sanitizePublicStoreSettings(db.storeSettings);
  });

  return res.json({
    message: 'Token webhook DANA baru berhasil dibuat. Salin token ini ke aplikasi pembaca notifikasi Android Anda.',
    webhookSecret: rawSecret,
    maskedHint: maskSecret(rawSecret),
    settings,
  });
}
