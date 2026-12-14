import crypto from 'crypto';
import {
  createSupabaseUserClient,
  formatDanaNotificationRowToApi,
  formatQrisIntentRowToApi,
  formatSettingsRowToApi,
  formatTransactionRowToApi,
  getSupabaseAdmin,
} from './_supabase.js';
import { generateOpaqueToken, hashToken, isValidDocId, timingSafeEqualStr } from './_auth.js';
import { computeVerifiedCartTotals, executeAtomicCheckout } from './checkout.js';
import {
  convertStaticToDynamicQris,
  createSandboxSampleStaticQris,
  parseDanaPaymentNotification,
} from './qris.js';
import {
  notifyDisplayPaymentPaid,
  notifyDisplayQrisCancelled,
  notifyDisplayQrisCreated,
} from './customerDisplay.js';

const sseSubscribers = new Map();

function subscribeQrisIntent(intentId, res) {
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

function verifyWebhookAuth(req, storedHash) {
  const headerSecret = String(req.headers['x-webhook-secret'] || '').trim();
  const authHeader = String(req.headers.authorization || '').trim();
  const bearerSecret = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const querySecret = String(req.query?.token || req.query?.secret || '').trim();
  const bodySecret = String(req.body?.token || req.body?.secret || '').trim();
  const provided = headerSecret || bearerSecret || querySecret || bodySecret;

  const envSecret = String(process.env.DANA_WEBHOOK_SECRET || '').trim();
  const hashStr = String(storedHash || '').trim();

  if (!envSecret && !hashStr) {
    return { configured: false, valid: false };
  }
  if (!provided) {
    return { configured: true, valid: false };
  }

  let valid = false;
  if (envSecret && timingSafeEqualStr(provided, envSecret)) {
    valid = true;
  }
  if (!valid && hashStr) {
    const providedHash = hashToken(provided);
    if (timingSafeEqualStr(providedHash, hashStr)) {
      valid = true;
    }
  }
  return { configured: true, valid };
}

function normalizeMerchantLabel(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function settlePendingIntentWithDana(dbClient, { parsed, intentIdHint = '', source = 'dana-notification' }) {
  const nowIso = new Date().toISOString();
  const { data: pendingRows, error: pendErr } = await dbClient
    .from('qris_intents')
    .select('*')
    .eq('status', 'pending')
    .eq('amount', parsed.amount)
    .order('created_at_iso', { ascending: false });
  if (pendErr) {
    throw new Error(pendErr.message || 'Gagal membaca tagihan QRIS pending.');
  }

  const list = pendingRows || [];
  let targetRow = null;
  if (intentIdHint) {
    targetRow = list.find((i) => i.id === intentIdHint) || null;
  }
  if (!targetRow && list.length > 0 && parsed.merchantName) {
    const normNotifMerchant = normalizeMerchantLabel(parsed.merchantName);
    if (normNotifMerchant) {
      targetRow =
        list.find((row) => {
          const normRowMerchant = normalizeMerchantLabel(row.merchant_name);
          return (
            normRowMerchant &&
            (normRowMerchant === normNotifMerchant ||
              normRowMerchant.includes(normNotifMerchant) ||
              normNotifMerchant.includes(normRowMerchant))
          );
        }) || null;
    }
  }
  if (!targetRow && list.length > 0) {
    targetRow = list[0];
  }

  const notifId = `dana_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const notifRecord = {
    id: notifId,
    source,
    package_name: parsed.packageName || 'id.dana',
    amount: parsed.amount,
    sender: parsed.sender || '',
    summary_text: parsed.summaryText,
    status: targetRow ? 'matched' : 'unmatched',
    reason: '',
    intent_id: targetRow ? targetRow.id : null,
    transaction_id: null,
    tx_number: '',
    received_at_iso: nowIso,
  };

  let transaction = null;
  let updatedIntentApi = null;

  if (targetRow) {
    const outcome = await executeAtomicCheckout(dbClient, {
      cashierId: targetRow.cashier_id,
      username: targetRow.kasir,
      clientTxId: targetRow.client_tx_id,
      pelanggan: targetRow.pelanggan,
      metode: 'QRIS',
      diskon: targetRow.diskon,
      bayar: targetRow.amount,
      items: targetRow.items,
      paymentProof: {
        source,
        packageName: parsed.packageName || 'id.dana',
        sender: parsed.sender || '',
        merchantName: parsed.merchantName || targetRow.merchant_name || '',
        summaryText: parsed.summaryText,
        receivedAtIso: nowIso,
      },
    });
    transaction = outcome.transaction;

    const danaNotifMeta = {
      id: notifId,
      sender: parsed.sender || '',
      merchantName: parsed.merchantName || targetRow.merchant_name || '',
      summaryText: parsed.summaryText,
      receivedAtIso: nowIso,
      source,
    };

    const { data: updIntent } = await dbClient
      .from('qris_intents')
      .update({
        status: 'paid',
        paid_at_iso: nowIso,
        updated_at_iso: nowIso,
        transaction_id: transaction.id,
        tx_number: transaction.txNumber,
        dana_notification: danaNotifMeta,
      })
      .eq('id', targetRow.id)
      .select('*')
      .single();

    updatedIntentApi = formatQrisIntentRowToApi(updIntent || targetRow);
    notifRecord.transaction_id = transaction.id;
    notifRecord.tx_number = transaction.txNumber;
  }

  const { data: savedNotif } = await dbClient
    .from('dana_notifications')
    .insert(notifRecord)
    .select('*')
    .single();

  return {
    notifRecord: formatDanaNotificationRowToApi(savedNotif || notifRecord),
    targetIntent: updatedIntentApi,
    transaction,
  };
}

export async function getSampleStaticQrisHandler(req, res) {
  const userClient = createSupabaseUserClient(req.posAccessToken);
  const { data: row } = await userClient.from('store_settings').select('store_name, address').eq('id', 1).maybeSingle();
  const sampleStaticQris = createSandboxSampleStaticQris(row?.store_name || 'WARUNG POS', row?.address || '');
  return res.json({ sampleStaticQris });
}

export async function sandboxConvertHandler(req, res) {
  try {
    const amount = Math.round(Number(req.body?.amount));
    if (!Number.isInteger(amount) || amount < 1 || amount > 100000000) {
      return res.status(400).json({ message: 'Nominal Sandbox harus bilangan bulat minimal Rp 1.' });
    }
    const useSample = Boolean(req.body?.useSample);
    const userClient = createSupabaseUserClient(req.posAccessToken);
    const { data: settings } = await userClient
      .from('store_settings')
      .select('store_name, address, static_qris_code')
      .eq('id', 1)
      .maybeSingle();

    let staticQrisInput = String(req.body?.staticQrisCode || '').trim();
    let isSampleTemplate = false;

    if (useSample || !staticQrisInput) {
      if (!useSample && settings?.static_qris_code) {
        staticQrisInput = settings.static_qris_code;
      } else {
        staticQrisInput = createSandboxSampleStaticQris(settings?.store_name || 'WARUNG POS', settings?.address || '');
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

    const userClient = createSupabaseUserClient(req.posAccessToken);

    const { data: existingTx } = await userClient
      .from('transactions')
      .select('*, transaction_items(*)')
      .eq('id', `tx_${clientTxId}`)
      .maybeSingle();
    if (existingTx) {
      const { data: existingIntent } = await userClient
        .from('qris_intents')
        .select('*')
        .eq('client_tx_id', clientTxId)
        .maybeSingle();
      return res.json({
        alreadyPaid: true,
        intent: formatQrisIntentRowToApi(existingIntent),
        transaction: formatTransactionRowToApi(existingTx, existingTx.transaction_items || []),
      });
    }

    const totals = await computeVerifiedCartTotals(userClient, rawItems, rawDiskon);
    if (totals.total <= 0) {
      return res.status(400).json({ message: 'Total tagihan QRIS harus lebih dari Rp 0. Gunakan Tunai untuk transaksi gratis.' });
    }

    const { data: settings } = await userClient
      .from('store_settings')
      .select('store_name, address, static_qris_code')
      .eq('id', 1)
      .maybeSingle();

    let baseStaticQris = String(settings?.static_qris_code || '').trim();
    let isSandboxTemplate = false;
    if (!baseStaticQris) {
      baseStaticQris = createSandboxSampleStaticQris(settings?.store_name || 'WARUNG POS', settings?.address || '');
      isSandboxTemplate = true;
    }

    const converted = await convertStaticToDynamicQris(baseStaticQris, {
      amount: totals.total,
      validateSourceCrc: true,
    });

    const intentId = `qris_${clientTxId}`;
    const nowIso = new Date().toISOString();
    const itemsPayload = rawItems.map((i) => ({ id: String(i.id).trim(), qty: Math.round(Number(i.qty)) }));

    await userClient
      .from('qris_intents')
      .update({ status: 'cancelled', updated_at_iso: nowIso })
      .eq('cashier_id', req.posUser.id)
      .eq('status', 'pending')
      .neq('id', intentId);

    const { data: savedRow, error: saveErr } = await userClient
      .from('qris_intents')
      .upsert({
        id: intentId,
        client_tx_id: clientTxId,
        cashier_id: req.posUser.id,
        kasir: req.posUser.username,
        pelanggan,
        items: itemsPayload,
        subtotal: totals.subtotal,
        diskon: totals.diskon,
        amount: totals.total,
        dynamic_qris: converted.dynamicQris,
        crc: converted.crc,
        merchant_name: converted.merchantName,
        merchant_city: converted.merchantCity,
        is_sandbox_template: isSandboxTemplate,
        status: 'pending',
        created_at_iso: nowIso,
        updated_at_iso: nowIso,
      }, { onConflict: 'id' })
      .select('*')
      .single();

    if (saveErr) {
      return res.status(400).json({ message: saveErr.message || 'Gagal membuat tagihan QRIS.' });
    }

    const intentApi = formatQrisIntentRowToApi(savedRow);
    const displayChannel = String(req.body?.displayChannel || '').trim();
    await notifyDisplayQrisCreated(displayChannel, {
      intent: intentApi,
      qrDataUrl: converted.qrDataUrl,
      storeSettings: settings,
    }).catch(() => {});

    return res.status(201).json({
      alreadyPaid: false,
      intent: intentApi,
      transaction: null,
      qrDataUrl: converted.qrDataUrl,
      tags: converted.tags,
    });
  } catch (err) {
    const status = err?.status || 500;
    return res.status(status).json({ message: status < 500 && err?.message ? err.message : 'Gagal membuat QRIS dinamis.' });
  }
}

export async function getQrisIntentHandler(req, res) {
  const intentId = String(req.params?.intentId || '').trim();
  if (!isValidDocId(intentId)) {
    return res.status(400).json({ message: 'ID pembayaran QRIS tidak valid.' });
  }

  const userClient = createSupabaseUserClient(req.posAccessToken);
  const { data: intentRow } = await userClient
    .from('qris_intents')
    .select('*')
    .eq('id', intentId)
    .maybeSingle();

  if (!intentRow) {
    return res.status(404).json({ message: 'Tagihan QRIS tidak ditemukan atau akses ditolak.' });
  }

  let transaction = null;
  if (intentRow.transaction_id) {
    const { data: txRow } = await userClient
      .from('transactions')
      .select('*, transaction_items(*)')
      .eq('id', intentRow.transaction_id)
      .maybeSingle();
    if (txRow) {
      transaction = formatTransactionRowToApi(txRow, txRow.transaction_items || []);
    }
  }

  return res.json({ intent: formatQrisIntentRowToApi(intentRow), transaction });
}

export async function checkQrisWebhookHandler(req, res) {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const intentId = String(req.body?.intentId || req.query?.intentId || '').trim();
    if (!isValidDocId(intentId)) {
      return res.status(400).json({ message: 'ID tagihan QRIS tidak valid.' });
    }

    const userClient = createSupabaseUserClient(req.posAccessToken);
    const admin = getSupabaseAdmin();

    const { data: intentRow, error: findErr } = await userClient
      .from('qris_intents')
      .select('*')
      .eq('id', intentId)
      .maybeSingle();

    if (findErr) {
      return res.status(503).json({ message: 'Gagal memeriksa tagihan QRIS ke database.' });
    }
    if (!intentRow) {
      return res.status(404).json({ message: 'Tagihan QRIS tidak ditemukan atau akses ditolak.' });
    }

    const checkedAtIso = new Date().toISOString();

    if (intentRow.status === 'paid' && intentRow.transaction_id) {
      const { data: txRow } = await userClient
        .from('transactions')
        .select('*, transaction_items(*)')
        .eq('id', intentRow.transaction_id)
        .maybeSingle();
      const intentApi = formatQrisIntentRowToApi(intentRow);
      const transaction = txRow ? formatTransactionRowToApi(txRow, txRow.transaction_items || []) : null;
      if (transaction) {
        broadcastIntentUpdate(intentApi.id, 'paid', { intent: intentApi, transaction });
        await notifyDisplayPaymentPaid({
          intent: intentApi,
          transaction,
          source: intentRow.dana_notification ? 'dana-webhook' : 'backend',
        }).catch(() => {});
      }
      return res.json({
        ok: true,
        paid: true,
        settledNow: false,
        checkedAtIso,
        intent: intentApi,
        transaction,
      });
    }

    if (intentRow.status === 'pending') {
      const cutoffIso = new Date(Date.now() - 15 * 60 * 1000).toISOString();
      const { data: unmatchedRows } = await admin
        .from('dana_notifications')
        .select('*')
        .eq('status', 'unmatched')
        .eq('amount', intentRow.amount)
        .gte('received_at_iso', cutoffIso)
        .order('received_at_iso', { ascending: false })
        .limit(10);

      let matchedNotif = null;
      const list = Array.isArray(unmatchedRows) ? unmatchedRows : [];
      if (list.length > 0) {
        const normIntentMerchant = normalizeMerchantLabel(intentRow.merchant_name);
        if (normIntentMerchant) {
          matchedNotif =
            list.find((n) => {
              const normText = normalizeMerchantLabel(n.summary_text || n.sender);
              return normText && (normText.includes(normIntentMerchant) || normIntentMerchant.includes(normText));
            }) || null;
        }
        if (!matchedNotif) {
          matchedNotif = list[0];
        }
      }

      if (matchedNotif) {
        const nowIso = new Date().toISOString();
        const outcome = await executeAtomicCheckout(admin, {
          cashierId: intentRow.cashier_id || req.posUser.id,
          username: intentRow.kasir,
          clientTxId: intentRow.client_tx_id,
          pelanggan: intentRow.pelanggan,
          metode: 'QRIS',
          diskon: intentRow.diskon,
          bayar: intentRow.amount,
          items: intentRow.items,
          paymentProof: {
            source: 'dana-webhook-refresh',
            packageName: matchedNotif.package_name || 'id.dana',
            sender: matchedNotif.sender || '',
            merchantName: intentRow.merchant_name || '',
            summaryText: matchedNotif.summary_text || '',
            receivedAtIso: matchedNotif.received_at_iso || nowIso,
          },
        });

        const danaNotifMeta = {
          id: matchedNotif.id,
          sender: matchedNotif.sender || '',
          merchantName: intentRow.merchant_name || '',
          summaryText: matchedNotif.summary_text || '',
          receivedAtIso: matchedNotif.received_at_iso || nowIso,
          source: 'dana-webhook',
        };

        const { data: updIntent } = await admin
          .from('qris_intents')
          .update({
            status: 'paid',
            paid_at_iso: outcome.transaction.createdAtIso || nowIso,
            updated_at_iso: nowIso,
            transaction_id: outcome.transaction.id,
            tx_number: outcome.transaction.txNumber,
            dana_notification: danaNotifMeta,
          })
          .eq('id', intentRow.id)
          .select('*')
          .single();

        await admin
          .from('dana_notifications')
          .update({
            status: 'matched',
            intent_id: intentRow.id,
            transaction_id: outcome.transaction.id,
            tx_number: outcome.transaction.txNumber,
          })
          .eq('id', matchedNotif.id);

        const intentApi = formatQrisIntentRowToApi(updIntent || intentRow);
        broadcastIntentUpdate(intentApi.id, 'paid', {
          intent: intentApi,
          transaction: outcome.transaction,
        });
        await notifyDisplayPaymentPaid({
          intent: intentApi,
          transaction: outcome.transaction,
          source: 'dana-webhook',
        }).catch(() => {});

        return res.json({
          ok: true,
          paid: true,
          settledNow: true,
          checkedAtIso,
          intent: intentApi,
          transaction: outcome.transaction,
          matchedNotification: formatDanaNotificationRowToApi(matchedNotif),
        });
      }
    }

    const { data: recentNotifs } = await admin
      .from('dana_notifications')
      .select('*')
      .order('received_at_iso', { ascending: false })
      .limit(1);
    const latestNotif = Array.isArray(recentNotifs) && recentNotifs[0]
      ? formatDanaNotificationRowToApi(recentNotifs[0])
      : null;

    return res.json({
      ok: true,
      paid: false,
      settledNow: false,
      checkedAtIso,
      intent: formatQrisIntentRowToApi(intentRow),
      transaction: null,
      latestNotification: latestNotif,
    });
  } catch (err) {
    const status = err?.status || 500;
    return res.status(status).json({ message: status < 500 && err?.message ? err.message : 'Gagal mengecek status webhook DANA.' });
  }
}

export async function streamQrisIntentHandler(req, res) {
  const intentId = String(req.params?.intentId || '').trim();
  if (!isValidDocId(intentId)) {
    return res.status(400).json({ message: 'ID pembayaran QRIS tidak valid.' });
  }

  const userClient = createSupabaseUserClient(req.posAccessToken);
  const { data: intentRow } = await userClient
    .from('qris_intents')
    .select('*')
    .eq('id', intentId)
    .maybeSingle();

  if (!intentRow) {
    return res.status(404).json({ message: 'Tagihan QRIS tidak ditemukan atau akses ditolak.' });
  }

  let transaction = null;
  if (intentRow.transaction_id) {
    const { data: txRow } = await userClient
      .from('transactions')
      .select('*, transaction_items(*)')
      .eq('id', intentRow.transaction_id)
      .maybeSingle();
    if (txRow) {
      transaction = formatTransactionRowToApi(txRow, txRow.transaction_items || []);
    }
  }

  const initialState = { intent: formatQrisIntentRowToApi(intentRow), transaction };

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`event: status\ndata: ${JSON.stringify(initialState)}\n\n`);
  if (initialState.intent.status === 'paid' && initialState.transaction) {
    res.write(`event: paid\ndata: ${JSON.stringify(initialState)}\n\n`);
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
  const userClient = createSupabaseUserClient(req.posAccessToken);
  await userClient
    .from('qris_intents')
    .update({ status: 'cancelled', updated_at_iso: new Date().toISOString() })
    .eq('id', intentId)
    .eq('status', 'pending');
  await notifyDisplayQrisCancelled({ id: intentId }, 'cancelled').catch(() => {});
  return res.json({ ok: true });
}

export async function confirmManualQrisHandler(req, res) {
  try {
    const intentId = String(req.body?.intentId || '').trim();
    if (!isValidDocId(intentId)) {
      return res.status(400).json({ message: 'ID tagihan QRIS tidak valid.' });
    }

    const userClient = createSupabaseUserClient(req.posAccessToken);
    const { data: intentRow } = await userClient
      .from('qris_intents')
      .select('*')
      .eq('id', intentId)
      .maybeSingle();

    if (!intentRow) {
      return res.status(404).json({ message: 'Tagihan QRIS tidak ditemukan atau akses ditolak.' });
    }

    if (intentRow.status === 'paid' && intentRow.transaction_id) {
      const { data: existingTx } = await userClient
        .from('transactions')
        .select('*, transaction_items(*)')
        .eq('id', intentRow.transaction_id)
        .maybeSingle();
      return res.json({
        message: 'Pembayaran QRIS berhasil dikonfirmasi lunas!',
        intent: formatQrisIntentRowToApi(intentRow),
        transaction: existingTx ? formatTransactionRowToApi(existingTx, existingTx.transaction_items || []) : null,
      });
    }

    const outcome = await executeAtomicCheckout(userClient, {
      cashierId: intentRow.cashier_id || req.posUser.id,
      username: intentRow.kasir,
      clientTxId: intentRow.client_tx_id,
      pelanggan: intentRow.pelanggan,
      metode: 'QRIS',
      diskon: intentRow.diskon,
      bayar: intentRow.amount,
      items: intentRow.items,
      paymentProof: {
        source: 'manual-kasir',
        verifiedBy: req.posUser.username,
        receivedAtIso: new Date().toISOString(),
      },
    });

    const { data: updIntent } = await userClient
      .from('qris_intents')
      .update({
        status: 'paid',
        paid_at_iso: outcome.transaction.createdAtIso,
        updated_at_iso: new Date().toISOString(),
        transaction_id: outcome.transaction.id,
        tx_number: outcome.transaction.txNumber,
      })
      .eq('id', intentId)
      .select('*')
      .single();

    const intentApi = formatQrisIntentRowToApi(updIntent || intentRow);
    broadcastIntentUpdate(intentApi.id, 'paid', {
      intent: intentApi,
      transaction: outcome.transaction,
    });
    await notifyDisplayPaymentPaid({
      intent: intentApi,
      transaction: outcome.transaction,
      source: 'manual-kasir',
    }).catch(() => {});

    return res.json({
      message: 'Pembayaran QRIS berhasil dikonfirmasi lunas!',
      intent: intentApi,
      transaction: outcome.transaction,
    });
  } catch (err) {
    const status = err?.status || 500;
    return res.status(status).json({ message: status < 500 && err?.message ? err.message : 'Gagal mengonfirmasi QRIS.' });
  }
}

export async function danaWebhookHandler(req, res) {
  try {
    const admin = getSupabaseAdmin();
    const { data: sec } = await admin.from('pos_store_secrets').select('dana_webhook_secret_hash').eq('id', 1).maybeSingle();
    const authSnapshot = verifyWebhookAuth(req, sec?.dana_webhook_secret_hash);

    if (!authSnapshot.configured) {
      return res.status(503).json({
        message: 'Webhook DANA belum memiliki token keamanan. Buat Token Webhook di Pengaturan Admin.',
      });
    }
    if (!authSnapshot.valid) {
      return res.status(401).json({ message: 'Secret webhook DANA tidak valid atau tidak disertakan.' });
    }

    const payloadBody =
      typeof req.body === 'string'
        ? { rawText: req.body }
        : req.body && typeof req.body === 'object'
          ? req.body
          : {};

    const parsed = parseDanaPaymentNotification({
      ...payloadBody,
      trustedWebhookSource: true,
    });
    const intentIdHint = isValidDocId(String(payloadBody.intentId || '')) ? String(payloadBody.intentId).trim() : '';

    if (!parsed.valid) {
      const fallbackText = String(
        payloadBody.rawText ||
          payloadBody.text ||
          payloadBody.notif_text ||
          payloadBody.notification_text ||
          payloadBody.message ||
          payloadBody.title ||
          parsed.reason
      ).slice(0, 260);
      await admin.from('dana_notifications').insert({
        id: `dana_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        source: 'dana-webhook',
        package_name: String(payloadBody.packageName || payloadBody.package || '').slice(0, 60),
        amount: 0,
        sender: '',
        summary_text: fallbackText,
        status: 'ignored',
        reason: parsed.reason,
        intent_id: null,
        transaction_id: null,
        tx_number: '',
        received_at_iso: new Date().toISOString(),
      });
      return res.status(200).json({
        accepted: false,
        ignored: true,
        reason: parsed.reason,
      });
    }

    const outcome = await settlePendingIntentWithDana(admin, {
      parsed,
      intentIdHint,
      source: 'dana-webhook',
    });

    if (outcome.targetIntent && outcome.transaction) {
      broadcastIntentUpdate(outcome.targetIntent.id, 'paid', {
        intent: outcome.targetIntent,
        transaction: outcome.transaction,
      });
      await notifyDisplayPaymentPaid({
        intent: outcome.targetIntent,
        transaction: outcome.transaction,
        source: 'dana-webhook',
      }).catch(() => {});
    }

    return res.json({
      accepted: true,
      matched: Boolean(outcome.targetIntent),
      amount: parsed.amount,
      merchantName: parsed.merchantName || '',
      notification: outcome.notifRecord,
      intentId: outcome.targetIntent?.id || null,
      txNumber: outcome.transaction?.txNumber || null,
    });
  } catch (err) {
    const status = err?.status || 500;
    return res.status(status).json({ message: status < 500 && err?.message ? err.message : 'Gagal memproses notifikasi DANA.' });
  }
}

export async function getDanaNotificationsHandler(req, res) {
  const userClient = createSupabaseUserClient(req.posAccessToken);
  const admin = getSupabaseAdmin();

  const [
    { data: notifs },
    { count: pendingCount },
    { data: setRow },
    { data: sec },
  ] = await Promise.all([
    userClient.from('dana_notifications').select('*').order('received_at_iso', { ascending: false }).limit(30),
    userClient.from('qris_intents').select('*', { count: 'exact', head: true }).eq('status', 'pending'),
    userClient.from('store_settings').select('*').eq('id', 1).maybeSingle(),
    admin.from('pos_store_secrets').select('dana_webhook_secret_hash').eq('id', 1).maybeSingle(),
  ]);

  return res.json({
    notifications: (notifs || []).map(formatDanaNotificationRowToApi),
    pendingCount: pendingCount || 0,
    storeSettings: formatSettingsRowToApi(setRow, Boolean(sec?.dana_webhook_secret_hash)),
  });
}

export async function rotateDanaWebhookSecretHandler(req, res) {
  if (req.posUser.role !== 'Admin') {
    return res.status(403).json({ message: 'Hanya Admin yang dapat membuat atau merotasi token webhook DANA.' });
  }
  const rawSecret = `dana_wh_${generateOpaqueToken(24)}`;
  const secretHash = hashToken(rawSecret);

  const admin = getSupabaseAdmin();
  const userClient = createSupabaseUserClient(req.posAccessToken);

  await admin.from('pos_store_secrets').upsert({
    id: 1,
    dana_webhook_secret_hash: secretHash,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'id' });

  const { data: savedRow } = await userClient
    .from('store_settings')
    .update({
      updated_by: req.posUser.username,
      updated_at: new Date().toISOString(),
    })
    .eq('id', 1)
    .select('*')
    .maybeSingle();

  return res.json({
    message: 'Token webhook DANA baru berhasil dibuat. Salin token ini ke aplikasi pembaca notifikasi Android Anda.',
    webhookSecret: rawSecret,
    maskedHint: maskSecret(rawSecret),
    settings: formatSettingsRowToApi(savedRow, true),
  });
}
