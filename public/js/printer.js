import { rupiah, formatDateOnlyId, formatTimeOnlyId, safeImageDataUrl } from './utils.js';

// Common BLE GATT Service UUIDs used by 58mm/80mm ESC/POS thermal printers
const KNOWN_PRINTER_SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb',
  '0000ffe0-0000-1000-8000-00805f9b34fb',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '0000ae30-0000-1000-8000-00805f9b34fb',
];

function sanitizeAscii(str) {
  return String(str ?? '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function wrapText(text, width) {
  const clean = sanitizeAscii(text);
  if (!clean) return [''];
  const words = clean.split(' ');
  const lines = [];
  let line = '';
  for (const w of words) {
    if (!line) {
      if (w.length <= width) {
        line = w;
      } else {
        for (let i = 0; i < w.length; i += width) {
          lines.push(w.slice(i, i + width));
        }
      }
    } else if (line.length + 1 + w.length <= width) {
      line += ' ' + w;
    } else {
      lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function padPair(left, right, width) {
  const l = sanitizeAscii(left);
  const r = sanitizeAscii(right);
  const space = width - l.length - r.length;
  if (space >= 1) return l + ' '.repeat(space) + r;
  const maxL = Math.max(4, width - r.length - 1);
  return l.slice(0, maxL) + ' ' + r;
}

class EscPosBuilder {
  constructor(paperWidth = '58mm') {
    this.cols = paperWidth === '80mm' ? 48 : 32;
    this.chunks = [];
    this.enc = new TextEncoder();
  }

  raw(bytes) {
    this.chunks.push(new Uint8Array(bytes));
    return this;
  }

  init() {
    return this.raw([0x1b, 0x40]);
  }

  align(mode) {
    // 0 = left, 1 = center, 2 = right
    return this.raw([0x1b, 0x61, mode]);
  }

  bold(on) {
    return this.raw([0x1b, 0x45, on ? 1 : 0]);
  }

  size(doubleHeight = false, doubleWidth = false) {
    const val = (doubleWidth ? 0x10 : 0) | (doubleHeight ? 0x01 : 0);
    return this.raw([0x1d, 0x21, val]);
  }

  line(text = '') {
    this.chunks.push(this.enc.encode(sanitizeAscii(text) + '\n'));
    return this;
  }

  wrappedLine(text = '') {
    for (const l of wrapText(text, this.cols)) {
      this.line(l);
    }
    return this;
  }

  pair(left, right) {
    return this.line(padPair(left, right, this.cols));
  }

  divider(char = '-') {
    return this.line(char.repeat(this.cols));
  }

  feed(lines = 3) {
    return this.raw([0x1b, 0x64, lines]);
  }

  cut() {
    return this.raw([0x1d, 0x56, 0x42, 0x00]);
  }

  async addRasterLogo(dataUrl) {
    const safeUrl = safeImageDataUrl(dataUrl);
    if (!safeUrl) return this;
    try {
      const img = await new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = reject;
        image.src = safeUrl;
      });
      const targetWidth = this.cols === 48 ? 224 : 160;
      const ratio = img.height / img.width;
      const targetHeight = Math.min(120, Math.max(24, Math.round(targetWidth * ratio)));
      const widthBytes = Math.ceil(targetWidth / 8);

      const canvas = document.createElement('canvas');
      canvas.width = widthBytes * 8;
      canvas.height = targetHeight;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      const xL = widthBytes & 0xff;
      const xH = (widthBytes >> 8) & 0xff;
      const yL = targetHeight & 0xff;
      const yH = (targetHeight >> 8) & 0xff;

      // GS v 0 0 xL xH yL yH [data]
      const header = [0x1d, 0x76, 0x30, 0x00, xL, xH, yL, yH];
      const raster = new Uint8Array(header.length + widthBytes * targetHeight);
      raster.set(header, 0);

      let offset = header.length;
      for (let y = 0; y < targetHeight; y++) {
        for (let xb = 0; xb < widthBytes; xb++) {
          let byteVal = 0;
          for (let bit = 0; bit < 8; bit++) {
            const x = xb * 8 + bit;
            const idx = (y * canvas.width + x) * 4;
            const lum = 0.299 * imgData[idx] + 0.587 * imgData[idx + 1] + 0.114 * imgData[idx + 2];
            if (lum < 155) {
              byteVal |= 1 << (7 - bit);
            }
          }
          raster[offset++] = byteVal;
        }
      }
      this.align(1).raw(raster).line('');
    } catch {
      // Fallback to text-only header if logo raster conversion fails
    }
    return this;
  }

  toUint8Array() {
    const totalLen = this.chunks.reduce((sum, c) => sum + c.length, 0);
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const c of this.chunks) {
      out.set(c, pos);
      pos += c.length;
    }
    return out;
  }
}

export async function buildReceiptEscPosBytes(tx, settings = {}, logoDataUrl = '') {
  const b = new EscPosBuilder(settings.paperWidth === '80mm' ? '80mm' : '58mm');
  b.init();

  if (settings.showLogo !== false && logoDataUrl) {
    await b.addRasterLogo(logoDataUrl);
  }

  b.align(1).bold(true).size(true, true).wrappedLine(settings.storeName || 'SELLAL');
  b.size(false, false).bold(false);
  if (settings.slogan) b.wrappedLine(settings.slogan);
  if (settings.showAddress !== false && settings.address) b.wrappedLine(settings.address);
  if (settings.showPhone !== false && settings.phone) b.wrappedLine(`Telp/WA: ${settings.phone}`);

  b.align(0).divider('=');
  b.pair('No. Struk', tx.txNumber || tx.id || '-');
  b.pair('Tanggal', formatDateOnlyId(tx.createdAtIso || tx.createdAt));
  b.pair('Jam', `${formatTimeOnlyId(tx.createdAtIso || tx.createdAt)} WIB`);
  b.pair('Kasir', tx.kasir || '-');
  if (tx.pelanggan && tx.pelanggan !== '-') {
    b.pair('Pelanggan', tx.pelanggan);
  }
  b.divider('-');

  for (const item of tx.items || []) {
    b.wrappedLine(item.nama);
    const sub = item.subtotal ?? (item.harga || 0) * (item.qty || 1);
    b.pair(`  ${item.qty} x ${rupiah(item.harga)}`, rupiah(sub));
  }
  b.divider('-');

  b.pair('Subtotal', rupiah(tx.subtotal ?? tx.total));
  if ((tx.diskon || 0) > 0) {
    b.pair('Diskon', `- ${rupiah(tx.diskon)}`);
  }
  b.bold(true).size(true, false).pair('TOTAL', rupiah(tx.total)).size(false, false).bold(false);
  b.divider('-');
  b.pair('Metode', tx.metode || 'Tunai');
  b.pair('Dibayar', rupiah(tx.bayar));
  b.bold(true).pair('Kembalian', rupiah(tx.kembalian)).bold(false);
  b.divider('=');

  b.align(1).bold(true).wrappedLine(settings.thankYouMessage || 'TERIMA KASIH TELAH BERBELANJA').bold(false);
  if (settings.receiptFooter) b.wrappedLine(settings.receiptFooter);
  if (settings.additionalInfo) b.wrappedLine(settings.additionalInfo);
  if (settings.socialMedia) b.wrappedLine(settings.socialMedia);

  b.feed(4).cut();
  return b.toUint8Array();
}

export class WebBluetoothEscPosAdapter {
  constructor() {
    this.id = 'web-bluetooth';
    this.device = null;
    this.server = null;
    this.characteristic = null;
    this.onDisconnectCallback = null;
  }

  getCompatibility() {
    const isSecure = window.isSecureContext;
    const hasBluetooth = typeof navigator !== 'undefined' && 'bluetooth' in navigator;
    return {
      supported: isSecure && hasBluetooth,
      isSecure,
      hasBluetooth,
      reason: !isSecure
        ? 'Web Bluetooth memerlukan koneksi HTTPS (secure context).'
        : !hasBluetooth
          ? 'Browser ini tidak mendukung Web Bluetooth API (gunakan Chrome/Edge di Android, Windows, atau macOS; printer Bluetooth Classic SPP tidak didukung langsung oleh Web Bluetooth).'
          : 'Web Bluetooth BLE tersedia.',
    };
  }

  isConnected() {
    return Boolean(this.device?.gatt?.connected && this.characteristic);
  }

  getDeviceName() {
    return this.device?.name || 'Printer Bluetooth';
  }

  async connect(onDisconnect) {
    const compat = this.getCompatibility();
    if (!compat.supported) {
      throw new Error(compat.reason);
    }
    this.onDisconnectCallback = onDisconnect;

    try {
      const device = await navigator.bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: KNOWN_PRINTER_SERVICES,
      });

      device.addEventListener('gattserverdisconnected', () => {
        this.characteristic = null;
        this.server = null;
        if (typeof this.onDisconnectCallback === 'function') {
          this.onDisconnectCallback(device.name || 'Printer');
        }
      });

      const server = await device.gatt.connect();
      const services = await server.getPrimaryServices();

      let writableChar = null;
      for (const service of services) {
        try {
          const chars = await service.getCharacteristics();
          for (const ch of chars) {
            if (ch.properties.write || ch.properties.writeWithoutResponse) {
              writableChar = ch;
              break;
            }
          }
          if (writableChar) break;
        } catch {
          // Inspect next service
        }
      }

      if (!writableChar) {
        try {
          server.disconnect();
        } catch {}
        throw new Error(
          'Perangkat tersambung namun tidak memiliki layanan BLE GATT printer yang kompatibel. Jika printer Anda menggunakan Bluetooth Classic (SPP/RFCOMM), gunakan Print Browser atau aplikasi bridge Android (mis. RawBT).'
        );
      }

      this.device = device;
      this.server = server;
      this.characteristic = writableChar;
      return { name: this.getDeviceName() };
    } catch (err) {
      if (err?.name === 'NotFoundError') {
        throw new Error('Pemilihan printer dibatalkan atau tidak ada printer BLE yang ditemukan.');
      }
      if (err?.name === 'SecurityError') {
        throw new Error('Akses Bluetooth ditolak oleh browser atau kebijakan iframe.');
      }
      throw new Error(err?.message || 'Gagal menghubungkan ke printer Bluetooth.');
    }
  }

  async disconnect() {
    try {
      if (this.device?.gatt?.connected) {
        this.device.gatt.disconnect();
      }
    } finally {
      this.characteristic = null;
      this.server = null;
      this.device = null;
    }
  }

  async writeBytes(bytes) {
    if (!this.isConnected()) {
      throw new Error('Printer belum terhubung atau koneksi terputus.');
    }
    const ch = this.characteristic;
    const chunkSize = 20;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      if (!this.isConnected()) {
        throw new Error('Koneksi printer terputus saat mencetak.');
      }
      const slice = bytes.slice(i, i + chunkSize);
      if (ch.properties.writeWithoutResponse && typeof ch.writeValueWithoutResponse === 'function') {
        await ch.writeValueWithoutResponse(slice);
      } else {
        await ch.writeValue(slice);
      }
      await new Promise((r) => setTimeout(r, 24));
    }
  }
}

export class PrinterService {
  constructor() {
    this.adapter = new WebBluetoothEscPosAdapter();
    this.listeners = new Set();
  }

  onStatusChange(cb) {
    this.listeners.add(cb);
    cb(this.getStatus());
    return () => this.listeners.delete(cb);
  }

  emitStatus(extra = {}) {
    const status = this.getStatus(extra);
    for (const cb of this.listeners) cb(status);
  }

  getCompatibility() {
    return this.adapter.getCompatibility();
  }

  getStatus(extra = {}) {
    const compat = this.getCompatibility();
    return {
      connected: this.adapter.isConnected(),
      deviceName: this.adapter.isConnected() ? this.adapter.getDeviceName() : '',
      supported: compat.supported,
      reason: compat.reason,
      ...extra,
    };
  }

  async connect() {
    const res = await this.adapter.connect((droppedName) => {
      this.emitStatus({ dropped: true, droppedName });
    });
    this.emitStatus({ dropped: false });
    return res;
  }

  async disconnect() {
    await this.adapter.disconnect();
    this.emitStatus({ dropped: false });
  }

  async printReceipt(tx, settings = {}, logoDataUrl = '') {
    if (!this.adapter.isConnected()) {
      throw new Error('Printer Bluetooth belum terhubung.');
    }
    const bytes = await buildReceiptEscPosBytes(tx, settings, logoDataUrl);
    await this.adapter.writeBytes(bytes);
    return true;
  }

  async testPrint(settings = {}, logoDataUrl = '') {
    const sampleTx = {
      txNumber: 'TEST-PRINT-001',
      createdAtIso: new Date().toISOString(),
      kasir: 'Test Printer',
      pelanggan: 'Uji Coba Koneksi',
      items: [
        { nama: 'Fried Chicken Original', qty: 1, harga: 12000, subtotal: 12000 },
        { nama: 'Es Teh Manis', qty: 1, harga: 5000, subtotal: 5000 },
      ],
      subtotal: 17000,
      diskon: 0,
      total: 17000,
      metode: 'Tunai',
      bayar: 20000,
      kembalian: 3000,
    };
    return this.printReceipt(sampleTx, settings, logoDataUrl);
  }
}

export const printerService = new PrinterService();
