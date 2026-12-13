import QRCode from 'qrcode';

const EMVCO_TAG_LABELS = {
  '00': 'Payload Format Indicator',
  '01': 'Metode Inisiasi (11=Statis, 12=Dinamis)',
  '26': 'Merchant Account (Domestik / Acquirer)',
  '27': 'Merchant Account 27',
  '51': 'QRIS Merchant ID (NMID)',
  '52': 'Merchant Category Code (MCC)',
  '53': 'Kode Mata Uang (360=IDR)',
  '54': 'Nominal Transaksi (Rp)',
  '55': 'Tip / Convenience Fee Indicator',
  '58': 'Kode Negara',
  '59': 'Nama Merchant',
  '60': 'Kota Merchant',
  '61': 'Kode Pos',
  '62': 'Data Tambahan',
  '63': 'CRC-16/CCITT-FALSE',
};

function computeEmvcoCrc16(payloadWithoutCrcValue) {
  const bytes = Buffer.from(String(payloadWithoutCrcValue || ''), 'utf-8');
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i] << 8;
    for (let j = 0; j < 8; j += 1) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function normalizeEmvcoPayload(raw) {
  return String(raw || '').replace(/[\r\n\t]+/g, '').trim();
}

export function parseEmvcoTlv(rawPayload, { validateCrc = true } = {}) {
  const payload = normalizeEmvcoPayload(rawPayload);
  if (!payload || payload.length < 24 || payload.length > 2048) {
    throw new Error('Kode QRIS EMVCo kosong atau panjangnya tidak valid.');
  }

  const tags = [];
  let pos = 0;
  let crcTagStart = -1;

  while (pos < payload.length) {
    if (pos + 4 > payload.length) {
      throw new Error(`Format TLV QRIS EMVCo terpotong pada posisi ${pos}.`);
    }
    const tag = payload.slice(pos, pos + 2);
    const lenStr = payload.slice(pos + 2, pos + 4);
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lenStr)) {
      throw new Error(`Tag/panjang TLV QRIS tidak valid pada posisi ${pos} (${tag}${lenStr}).`);
    }
    const len = parseInt(lenStr, 10);
    const valStart = pos + 4;
    const valEnd = valStart + len;
    if (valEnd > payload.length) {
      throw new Error(`Panjang data Tag ${tag} (${len}) melebihi panjang string QRIS.`);
    }
    const value = payload.slice(valStart, valEnd);
    if (tag === '63') {
      crcTagStart = pos;
    }
    tags.push({
      tag,
      length: len,
      value,
      label: EMVCO_TAG_LABELS[tag] || `Tag ${tag}`,
    });
    pos = valEnd;
  }

  const tagMap = new Map(tags.map((t) => [t.tag, t.value]));
  if (tagMap.get('00') !== '01') {
    throw new Error('Kode bukan QRIS EMVCo standar (Tag 00 harus bernilai 01).');
  }

  let crcValid = null;
  let declaredCrc = tagMap.get('63') || '';
  let computedCrc = '';
  if (crcTagStart >= 0) {
    const baseForCrc = payload.slice(0, crcTagStart + 4);
    computedCrc = computeEmvcoCrc16(baseForCrc);
    crcValid = declaredCrc.toUpperCase() === computedCrc;
    if (validateCrc && !crcValid) {
      throw new Error(
        `Checksum CRC-16 QRIS statis tidak cocok (tertera ${declaredCrc || '-'}, seharusnya ${computedCrc}).`
      );
    }
  } else if (validateCrc) {
    throw new Error('Kode QRIS tidak memiliki Tag 63 (CRC-16).');
  }

  const subTags26 = tryParseSubTlv(tagMap.get('26') || '');
  const subTags51 = tryParseSubTlv(tagMap.get('51') || '');

  return {
    payload,
    tags,
    crcValid,
    declaredCrc: declaredCrc.toUpperCase(),
    computedCrc,
    pointOfInitiation: tagMap.get('01') || '11',
    currency: tagMap.get('53') || '360',
    staticAmount: tagMap.get('54') || '',
    countryCode: tagMap.get('58') || 'ID',
    merchantName: tagMap.get('59') || 'MERCHANT POS',
    merchantCity: tagMap.get('60') || 'INDONESIA',
    acquirerDomain: subTags26.find((s) => s.tag === '00')?.value || subTags51.find((s) => s.tag === '00')?.value || '',
    nmid: subTags51.find((s) => s.tag === '02')?.value || subTags26.find((s) => s.tag === '02')?.value || '',
  };
}

function tryParseSubTlv(str) {
  if (!str) return [];
  const items = [];
  let pos = 0;
  while (pos + 4 <= str.length) {
    const tag = str.slice(pos, pos + 2);
    const lenStr = str.slice(pos + 2, pos + 4);
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lenStr)) return [];
    const len = parseInt(lenStr, 10);
    if (pos + 4 + len > str.length) return [];
    items.push({ tag, value: str.slice(pos + 4, pos + 4 + len) });
    pos += 4 + len;
  }
  return pos === str.length ? items : [];
}

function serializeTlv(tag, value) {
  const val = String(value ?? '');
  const len = Buffer.byteLength(val, 'utf-8');
  if (len > 99) {
    throw new Error(`Nilai untuk Tag ${tag} melebihi batas 99 karakter EMVCo.`);
  }
  return `${tag}${String(len).padStart(2, '0')}${val}`;
}

export function createSandboxSampleStaticQris(storeName = 'WARUNG POS SANDBOX', city = 'BALAPULANG') {
  const cleanName = String(storeName || 'WARUNG POS SANDBOX')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 25)
    .toUpperCase() || 'WARUNG POS SANDBOX';
  const cleanCity = String(city || 'INDONESIA')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 15)
    .toUpperCase() || 'INDONESIA';

  const tag26 =
    serializeTlv('00', 'ID.CO.DANA.WWW') +
    serializeTlv('01', '9360091530000000001') +
    serializeTlv('02', 'ID1020000000001') +
    serializeTlv('03', 'UMI');
  const tag51 =
    serializeTlv('00', 'ID.CO.QRIS.WWW') +
    serializeTlv('02', 'ID1020000000001') +
    serializeTlv('03', 'UMI');

  const base =
    serializeTlv('00', '01') +
    serializeTlv('01', '11') +
    serializeTlv('26', tag26) +
    serializeTlv('51', tag51) +
    serializeTlv('52', '5812') +
    serializeTlv('53', '360') +
    serializeTlv('58', 'ID') +
    serializeTlv('59', cleanName) +
    serializeTlv('60', cleanCity) +
    serializeTlv('61', '52462') +
    '6304';

  return base + computeEmvcoCrc16(base);
}

export async function convertStaticToDynamicQris(staticRaw, { amount, validateSourceCrc = true } = {}) {
  const parsed = parseEmvcoTlv(staticRaw, { validateCrc: validateSourceCrc });
  const intAmount = Math.round(Number(amount));
  if (!Number.isInteger(intAmount) || intAmount < 1 || intAmount > 100000000) {
    throw new Error('Nominal QRIS dinamis harus bilangan bulat antara Rp 1 hingga Rp 100.000.000.');
  }

  const entries = parsed.tags
    .filter((t) => t.tag !== '63')
    .map((t) => ({ tag: t.tag, value: t.value }));

  const tag01Idx = entries.findIndex((t) => t.tag === '01');
  if (tag01Idx >= 0) {
    entries[tag01Idx].value = '12';
  } else {
    entries.splice(1, 0, { tag: '01', value: '12' });
  }

  const amountStr = String(intAmount);
  const tag54Idx = entries.findIndex((t) => t.tag === '54');
  if (tag54Idx >= 0) {
    entries[tag54Idx].value = amountStr;
  } else {
    const tag53Idx = entries.findIndex((t) => t.tag === '53');
    const tag58Idx = entries.findIndex((t) => t.tag === '58');
    const insertAt = tag53Idx >= 0 ? tag53Idx + 1 : tag58Idx >= 0 ? tag58Idx : entries.length;
    entries.splice(insertAt, 0, { tag: '54', value: amountStr });
  }

  const withoutCrc = entries.map((e) => serializeTlv(e.tag, e.value)).join('') + '6304';
  const crc = computeEmvcoCrc16(withoutCrc);
  const dynamicQris = withoutCrc + crc;

  const dynamicParsed = parseEmvcoTlv(dynamicQris, { validateCrc: true });
  const qrDataUrl = await QRCode.toDataURL(dynamicQris, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 320,
    color: { dark: '#111827', light: '#FFFFFF' },
  });

  return {
    staticQris: parsed.payload,
    dynamicQris,
    amount: intAmount,
    crc,
    merchantName: dynamicParsed.merchantName,
    merchantCity: dynamicParsed.merchantCity,
    acquirerDomain: dynamicParsed.acquirerDomain,
    nmid: dynamicParsed.nmid,
    sourceInitiation: parsed.pointOfInitiation,
    targetInitiation: dynamicParsed.pointOfInitiation,
    tags: dynamicParsed.tags,
    qrDataUrl,
  };
}

export function parseDanaPaymentNotification(input = {}) {
  const src =
    typeof input === 'string'
      ? { rawText: input }
      : input && typeof input === 'object'
        ? input.data && typeof input.data === 'object' && !Array.isArray(input.data)
          ? { ...input, ...input.data }
          : input
        : {};

  const {
    packageName = '',
    package: pkgAlias = '',
    package_name = '',
    appName = '',
    app = '',
    app_name = '',
    title = '',
    notif_title = '',
    notification_title = '',
    notifTitle = '',
    text = '',
    notif_text = '',
    notification_text = '',
    notifText = '',
    bigText = '',
    big_text = '',
    subText = '',
    sub_text = '',
    ticker = '',
    tickerText = '',
    message = '',
    msg = '',
    content = '',
    body = '',
    rawText = '',
    trustedWebhookSource = false,
  } = src;

  const pkg = String(packageName || pkgAlias || package_name || '').trim().toLowerCase();
  const appLabel = String(appName || app || app_name || '').trim().toLowerCase();
  const joinedText = [
    title,
    notif_title,
    notification_title,
    notifTitle,
    text,
    notif_text,
    notification_text,
    notifText,
    bigText,
    big_text,
    subText,
    sub_text,
    ticker,
    tickerText,
    message,
    msg,
    content,
    body,
    rawText,
  ]
    .map((s) => String(s || '').trim())
    .filter((val, idx, arr) => Boolean(val) && arr.indexOf(val) === idx)
    .join(' | ');

  if (!joinedText) {
    return { valid: false, reason: 'Isi notifikasi DANA kosong.' };
  }

  const lower = joinedText.toLowerCase();

  // Tolak notifikasi keluar / gagal / promo agar tidak salah menandai pembayaran masuk
  const rejectRe =
    /\b(kirim uang|transfer ke |transfer keluar|pembayaran ke |bayar ke |beli pulsa|top up|tagihan|kadaluarsa|expired|dibatalkan|gagal|failed|menunggu pembayaran|pending|cashback|promo|voucher)\b/i;
  if (rejectRe.test(lower)) {
    return {
      valid: false,
      reason: 'Notifikasi terdeteksi bukan pembayaran masuk selesai (transfer keluar/gagal/promo/pending).',
    };
  }

  const isDanaPkg = pkg === 'id.dana' || pkg === 'id.dana.business' || pkg.includes('dana');
  const hasDanaKeyword = /\b(dana|dana bisnis|qris)\b/i.test(`${appLabel} ${lower}`);
  const hasCreditKeyword =
    /(?:pembayaran masuk|diterima|kamu menerima|menerima|terima transfer|terima uang|terima pembayaran|pembayaran berhasil|transaksi berhasil|berhasil diterima|berhasil masuk|saldo masuk|uang masuk|dana masuk|transaksi masuk|saldo bertambah|pembayaran qris|masuk ke|\+rp|\+idr|paid|lunas)/i.test(
      lower
    );

  if (!trustedWebhookSource && !isDanaPkg && !hasDanaKeyword) {
    return { valid: false, reason: 'Notifikasi tidak berasal dari akun/aplikasi DANA atau QRIS.' };
  }
  if (!hasCreditKeyword) {
    return { valid: false, reason: 'Teks notifikasi tidak mengandung konfirmasi uang/pembayaran masuk.' };
  }

  // Prioritaskan pola nominal Rupiah eksplisit (mis. Rp 100, Rp 25.000, Rp25.000, Rp. 25.000,- IDR 25000)
  const rpRegex = /(?:rp\.?|idr)\s*([0-9]{1,3}(?:[.,][0-9]{3})+|[0-9]{1,9})(?:[.,]00)?(?![0-9])/gi;
  const amounts = [];
  let match;
  while ((match = rpRegex.exec(joinedText)) !== null) {
    const digits = match[1].replace(/[.,]/g, '');
    const parsedVal = parseInt(digits, 10);
    if (Number.isInteger(parsedVal) && parsedVal >= 1 && parsedVal <= 100000000) {
      amounts.push(parsedVal);
    }
  }

  if (amounts.length === 0) {
    return {
      valid: false,
      reason: 'Nominal pembayaran Rupiah (Rp ...) tidak ditemukan dalam notifikasi DANA.',
    };
  }

  const amount = amounts[0];
  const senderMatch = /\bdari\s+([A-Za-z0-9 .,'_-]{2,40}?)(?:\s+(?:berhasil|sebesar|via|melalui|dengan|$|\|))/i.exec(
    joinedText
  );
  // Format notifikasi DANA: "Rp 100 diterima di Amanda Cellular."
  const merchantMatch = /\bditerima\s+di\s+([^\n|]+?)(?:\s*\.\s*(?:\||$|\n)|\s*\||\s*$)/i.exec(joinedText);
  let merchantName = merchantMatch ? merchantMatch[1].replace(/\.+$/, '').trim().slice(0, 80) : '';
  if (/^akun\s+dana$/i.test(merchantName)) {
    merchantName = '';
  }

  return {
    valid: true,
    amount,
    sender: senderMatch ? senderMatch[1].trim() : '',
    merchantName,
    summaryText: joinedText.slice(0, 260),
    packageName: pkg || 'id.dana',
  };
}

