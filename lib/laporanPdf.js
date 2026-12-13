import PDFDocument from 'pdfkit';
import { createSupabaseUserClient } from './_supabase.js';
import { buildLaporanData } from './laporan.js';

const COLORS = {
  red: '#E31E24',
  redDark: '#991B1B',
  yellow: '#FFC700',
  cream: '#FFF8E1',
  amberBg: '#FFFBEB',
  amberBorder: '#FDE68A',
  redSoft: '#FEF2F2',
  green: '#16A34A',
  greenSoft: '#DCFCE7',
  blue: '#2563EB',
  amber: '#D97706',
  text: '#1F2937',
  muted: '#6B7280',
  border: '#E5E7EB',
  rowAlt: '#FFFDF5',
  white: '#FFFFFF',
};

function formatRupiah(n) {
  const num = Math.round(Number(n) || 0);
  const formatted = Math.abs(num).toLocaleString('id-ID');
  return num < 0 ? `-Rp ${formatted}` : `Rp ${formatted}`;
}

function formatDateTimeId(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function truncateText(text, maxLen) {
  const str = String(text ?? '');
  if (str.length <= maxLen) return str;
  return `${str.slice(0, Math.max(1, maxLen - 1))}…`;
}

function decodeLogoBuffer(asset) {
  if (!asset || typeof asset.dataUrl !== 'string') return null;
  if (asset.mimeType !== 'image/png' && asset.mimeType !== 'image/jpeg') return null;
  const idx = asset.dataUrl.indexOf('base64,');
  if (idx === -1) return null;
  try {
    return Buffer.from(asset.dataUrl.slice(idx + 7), 'base64');
  } catch {
    return null;
  }
}

function renderSectionTitle(doc, y, title, subtitle = '') {
  doc.save();
  doc.fillColor(COLORS.red).rect(36, y + 2, 4, 15).fill();
  doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(11.5).text(title, 46, y + 1);
  if (subtitle) {
    doc.fillColor(COLORS.muted).font('Helvetica').fontSize(8.5).text(subtitle, 46, y + 16);
    doc.restore();
    return y + 30;
  }
  doc.restore();
  return y + 22;
}

function drawTableHeader(doc, y, columns) {
  doc.save();
  doc.roundedRect(36, y, 523, 22, 4).fill(COLORS.yellow);
  doc.fillColor('#111827').font('Helvetica-Bold').fontSize(8.5);
  for (const col of columns) {
    doc.text(col.label, col.x, y + 7, {
      width: col.width,
      align: col.align || 'left',
      lineBreak: false,
    });
  }
  doc.restore();
  return y + 24;
}

function ensureSpace(doc, y, needed, onNewPage) {
  if (y + needed <= doc.page.height - 48) {
    return y;
  }
  doc.addPage();
  const nextY = 36;
  if (typeof onNewPage === 'function') {
    return onNewPage(nextY);
  }
  return nextY;
}

async function generateFinancialPdfBuffer({ report, posUser, logoBuffer }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 36,
      bufferPages: true,
      info: {
        Title: `Laporan Keuangan - ${report.storeSettings?.storeName || 'POS System'}`,
        Author: posUser.displayName || posUser.username,
        Subject: `Laporan Keuangan (${report.periodLabel})`,
        Creator: 'POS System',
      },
    });

    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const store = report.storeSettings || {};
    const storeName = String(store.storeName || 'SELLAL').trim() || 'POS System';
    const slogan = String(store.slogan || 'Sistem Kasir & Manajemen Warung').trim();
    const contactLine = [store.address, store.phone ? `Telp: ${store.phone}` : ''].filter(Boolean).join('  •  ');
    const printedAt = formatDateTimeId(new Date().toISOString());

    // --- HEADER BANNER ---
    doc.save();
    doc.rect(0, 0, doc.page.width, 98).fill(COLORS.red);
    doc.rect(0, 98, doc.page.width, 5).fill(COLORS.yellow);

    // Logo or vector badge
    if (logoBuffer) {
      doc.circle(64, 49, 25).fill(COLORS.white);
      try {
        doc.save();
        doc.circle(64, 49, 23).clip();
        doc.image(logoBuffer, 41, 26, { fit: [46, 46], align: 'center', valign: 'center' });
        doc.restore();
      } catch {
        doc.fillColor(COLORS.red).font('Helvetica-Bold').fontSize(12).text('POS', 44, 43, { width: 40, align: 'center' });
      }
    } else {
      doc.circle(64, 49, 24).fill(COLORS.white);
      doc.circle(64, 49, 21).lineWidth(2).stroke(COLORS.yellow);
      doc.fillColor(COLORS.red).font('Helvetica-Bold').fontSize(13).text('POS', 44, 43, { width: 40, align: 'center' });
    }

    // Store info (left)
    doc.fillColor(COLORS.white).font('Helvetica-Bold').fontSize(17).text(truncateText(storeName, 34), 100, 22, { width: 270 });
    doc.fillColor(COLORS.yellow).font('Helvetica-Bold').fontSize(9.5).text(truncateText(slogan, 48), 100, 44, { width: 270 });
    if (contactLine) {
      doc.fillColor('#FEE2E2').font('Helvetica').fontSize(8.2).text(truncateText(contactLine, 68), 100, 61, { width: 280 });
    }

    // Report badge (right)
    const badgeLabel = report.isAdmin ? 'LAPORAN KEUANGAN TOKO' : 'LAPORAN SHIFT KASIR';
    doc.roundedRect(382, 20, 177, 22, 6).fill(COLORS.yellow);
    doc.fillColor('#111827').font('Helvetica-Bold').fontSize(9).text(badgeLabel, 382, 27, { width: 177, align: 'center' });
    doc.fillColor(COLORS.white).font('Helvetica-Bold').fontSize(9).text(truncateText(report.periodLabel, 34), 372, 49, { width: 187, align: 'right' });
    doc.fillColor('#FEE2E2').font('Helvetica').fontSize(8).text(`Dicetak: ${printedAt} WIB`, 372, 64, { width: 187, align: 'right' });
    doc.restore();

    // --- METADATA STRIP ---
    let y = 116;
    doc.save();
    doc.roundedRect(36, y, 523, 28, 6).fillAndStroke(COLORS.amberBg, COLORS.amberBorder);
    doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(8.5).text(
      `Petugas: ${posUser.displayName || posUser.username} (${posUser.role})`,
      48,
      y + 9,
      { width: 250 }
    );
    doc.fillColor(COLORS.muted).font('Helvetica').fontSize(8.5).text(
      report.isAdmin ? 'Cakupan: Seluruh Transaksi Toko' : `Cakupan: Transaksi Shift Kasir (${posUser.username})`,
      290,
      y + 9,
      { width: 256, align: 'right' }
    );
    doc.restore();
    y += 40;

    // --- 4 KPI SUMMARY CARDS ---
    const kpiW = 124;
    const kpiGap = 9;
    const kpis = [
      {
        label: 'TOTAL PENDAPATAN',
        val: formatRupiah(report.omzet),
        sub: `Rata-rata ${formatRupiah(report.avgOrder)}/trx`,
        accent: COLORS.red,
        bg: COLORS.redSoft,
      },
      {
        label: 'TOTAL TRANSAKSI',
        val: `${report.jml} Transaksi`,
        sub: report.isAdmin ? `${report.byCashier.length || 0} kasir aktif` : 'Shift kasir ini',
        accent: COLORS.green,
        bg: COLORS.greenSoft,
      },
      {
        label: 'ITEM TERJUAL',
        val: `${report.totalItem} Item`,
        sub: `${report.topProducts.length} variasi menu`,
        accent: COLORS.amber,
        bg: COLORS.amberBg,
      },
      {
        label: 'TOTAL DISKON',
        val: formatRupiah(report.totalDiskon),
        sub: report.omzet + report.totalDiskon > 0
          ? `${((report.totalDiskon / (report.omzet + report.totalDiskon)) * 100).toFixed(1)}% dari bruto`
          : '0% potongan',
        accent: COLORS.blue,
        bg: '#EFF6FF',
      },
    ];

    kpis.forEach((k, idx) => {
      const x = 36 + idx * (kpiW + kpiGap);
      doc.save();
      doc.roundedRect(x, y, kpiW, 64, 8).fillAndStroke(k.bg, COLORS.border);
      doc.rect(x, y, kpiW, 4).fill(k.accent);
      doc.fillColor(COLORS.muted).font('Helvetica-Bold').fontSize(7.2).text(k.label, x + 9, y + 11, { width: kpiW - 18 });
      doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(12.5).text(truncateText(k.val, 18), x + 9, y + 25, { width: kpiW - 18 });
      doc.fillColor(COLORS.muted).font('Helvetica').fontSize(7.5).text(truncateText(k.sub, 24), x + 9, y + 46, { width: kpiW - 18 });
      doc.restore();
    });
    y += 78;

    // --- PAYMENT METHOD BREAKDOWN ---
    if (report.byMethod.length > 0) {
      y = ensureSpace(doc, y, 75);
      y = renderSectionTitle(doc, y, 'Ringkasan Metode Pembayaran');

      const methodColors = {
        Tunai: COLORS.green,
        QRIS: COLORS.blue,
        Transfer: COLORS.amber,
        Debit: COLORS.red,
      };
      const totalAmt = Math.max(1, report.omzet);

      for (const m of report.byMethod) {
        y = ensureSpace(doc, y, 24);
        const pct = Math.round((m.total / totalAmt) * 100);
        const barColor = methodColors[m.metode] || COLORS.red;

        doc.save();
        doc.roundedRect(36, y, 523, 21, 5).fillAndStroke(COLORS.white, COLORS.border);
        doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(8.5).text(m.metode, 46, y + 6, { width: 80 });
        doc.fillColor(COLORS.muted).font('Helvetica').fontSize(8.2).text(`${m.transaksi} trx (${pct}%)`, 128, y + 6, { width: 95 });

        // Progress bar
        doc.roundedRect(230, y + 7, 175, 7, 3.5).fill('#F3F4F6');
        const fillW = Math.max(4, Math.round((175 * Math.min(100, pct)) / 100));
        doc.roundedRect(230, y + 7, fillW, 7, 3.5).fill(barColor);

        doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(8.8).text(formatRupiah(m.total), 412, y + 6, { width: 136, align: 'right' });
        doc.restore();
        y += 24;
      }
      y += 8;
    }

    // --- TOP PRODUCTS TABLE ---
    if (report.topProducts.length > 0) {
      const prodCols = [
        { label: '#', x: 44, width: 24, align: 'left' },
        { label: 'Nama Produk', x: 70, width: 240, align: 'left' },
        { label: 'Qty Terjual', x: 316, width: 75, align: 'right' },
        { label: 'Kontribusi', x: 396, width: 65, align: 'right' },
        { label: 'Total Omzet', x: 466, width: 85, align: 'right' },
      ];

      y = ensureSpace(doc, y, 70);
      y = renderSectionTitle(doc, y, 'Produk Terlaris', 'Diurutkan berdasarkan kuantitas & omzet tertinggi');
      y = drawTableHeader(doc, y, prodCols);

      const topList = report.topProducts.slice(0, 15);
      topList.forEach((p, idx) => {
        y = ensureSpace(doc, y, 22, (ny) => drawTableHeader(doc, ny, prodCols));
        doc.save();
        if (idx % 2 === 1) doc.rect(36, y, 523, 20).fill(COLORS.rowAlt);
        doc.moveTo(36, y + 20).lineTo(559, y + 20).lineWidth(0.5).stroke(COLORS.border);

        const share = report.omzet > 0 ? `${((p.omzet / report.omzet) * 100).toFixed(1)}%` : '0%';
        doc.fillColor(COLORS.muted).font('Helvetica-Bold').fontSize(8.5).text(String(idx + 1), 44, y + 6, { width: 24 });
        doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(8.5).text(truncateText(p.nama, 42), 70, y + 6, { width: 240 });
        doc.fillColor(COLORS.text).font('Helvetica').fontSize(8.5).text(`${p.qty} pcs`, 316, y + 6, { width: 75, align: 'right' });
        doc.fillColor(COLORS.muted).font('Helvetica').fontSize(8.5).text(share, 396, y + 6, { width: 65, align: 'right' });
        doc.fillColor(COLORS.redDark).font('Helvetica-Bold').fontSize(8.5).text(formatRupiah(p.omzet), 466, y + 6, { width: 85, align: 'right' });
        doc.restore();
        y += 20;
      });
      y += 12;
    }

    // --- ADMIN ONLY: CASHIER RECAP ---
    if (report.isAdmin && report.byCashier.length > 0) {
      const cashierCols = [
        { label: 'Nama Kasir', x: 44, width: 200, align: 'left' },
        { label: 'Jumlah Transaksi', x: 250, width: 100, align: 'right' },
        { label: 'Item Terjual', x: 355, width: 90, align: 'right' },
        { label: 'Total Omzet', x: 450, width: 100, align: 'right' },
      ];

      y = ensureSpace(doc, y, 65);
      y = renderSectionTitle(doc, y, 'Rekap Penjualan Per Kasir');
      y = drawTableHeader(doc, y, cashierCols);

      report.byCashier.forEach((c, idx) => {
        y = ensureSpace(doc, y, 22, (ny) => drawTableHeader(doc, ny, cashierCols));
        doc.save();
        if (idx % 2 === 1) doc.rect(36, y, 523, 20).fill(COLORS.rowAlt);
        doc.moveTo(36, y + 20).lineTo(559, y + 20).lineWidth(0.5).stroke(COLORS.border);

        doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(8.5).text(truncateText(c.kasir, 34), 44, y + 6, { width: 200 });
        doc.fillColor(COLORS.text).font('Helvetica').fontSize(8.5).text(`${c.transaksi} trx`, 250, y + 6, { width: 100, align: 'right' });
        doc.fillColor(COLORS.text).font('Helvetica').fontSize(8.5).text(`${c.item} pcs`, 355, y + 6, { width: 90, align: 'right' });
        doc.fillColor(COLORS.redDark).font('Helvetica-Bold').fontSize(8.5).text(formatRupiah(c.total), 450, y + 6, { width: 100, align: 'right' });
        doc.restore();
        y += 20;
      });
      y += 12;
    }

    // --- TRANSACTION LEDGER ---
    const txCols = [
      { label: 'No. Struk', x: 44, width: 108, align: 'left' },
      { label: 'Waktu (WIB)', x: 154, width: 88, align: 'left' },
      { label: 'Kasir', x: 244, width: 58, align: 'left' },
      { label: 'Pelanggan', x: 304, width: 78, align: 'left' },
      { label: 'Metode', x: 384, width: 48, align: 'center' },
      { label: 'Diskon', x: 434, width: 52, align: 'right' },
      { label: 'Total', x: 488, width: 64, align: 'right' },
    ];

    y = ensureSpace(doc, y, 75);
    y = renderSectionTitle(doc, y, 'Rincian Transaksi Keuangan', `Menampilkan ${report.data.length} transaksi pada periode terpilih`);

    if (report.data.length === 0) {
      doc.save();
      doc.roundedRect(36, y, 523, 46, 8).fillAndStroke('#F9FAFB', COLORS.border);
      doc.fillColor(COLORS.muted).font('Helvetica').fontSize(9.5).text('Belum ada transaksi penjualan pada periode yang dipilih.', 36, y + 17, { width: 523, align: 'center' });
      doc.restore();
      y += 56;
    } else {
      y = drawTableHeader(doc, y, txCols);
      report.data.forEach((tx, idx) => {
        y = ensureSpace(doc, y, 22, (ny) => drawTableHeader(doc, ny, txCols));
        doc.save();
        if (idx % 2 === 1) doc.rect(36, y, 523, 20).fill(COLORS.rowAlt);
        doc.moveTo(36, y + 20).lineTo(559, y + 20).lineWidth(0.5).stroke(COLORS.border);

        doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(8).text(truncateText(tx.txNumber || tx.id, 18), 44, y + 6, { width: 108 });
        doc.fillColor(COLORS.muted).font('Helvetica').fontSize(7.8).text(formatDateTimeId(tx.createdAtIso), 154, y + 6, { width: 88 });
        doc.fillColor(COLORS.text).font('Helvetica').fontSize(8).text(truncateText(tx.kasir || '-', 10), 244, y + 6, { width: 58 });
        doc.fillColor(COLORS.text).font('Helvetica').fontSize(8).text(truncateText(tx.pelanggan || '-', 14), 304, y + 6, { width: 78 });
        doc.fillColor(COLORS.green).font('Helvetica-Bold').fontSize(7.8).text(tx.metode || 'Tunai', 384, y + 6, { width: 48, align: 'center' });
        doc.fillColor(COLORS.muted).font('Helvetica').fontSize(8).text(tx.diskon ? formatRupiah(tx.diskon) : '-', 434, y + 6, { width: 52, align: 'right' });
        doc.fillColor(COLORS.text).font('Helvetica-Bold').fontSize(8.2).text(formatRupiah(tx.total), 488, y + 6, { width: 64, align: 'right' });
        doc.restore();
        y += 20;
      });

      // Grand Total Footer Row
      y = ensureSpace(doc, y, 26);
      doc.save();
      doc.roundedRect(36, y + 2, 523, 24, 5).fill(COLORS.redSoft);
      doc.fillColor(COLORS.redDark).font('Helvetica-Bold').fontSize(9).text('GRAND TOTAL PENDAPATAN BERSIH', 46, y + 9, { width: 320 });
      doc.fillColor(COLORS.muted).font('Helvetica-Bold').fontSize(8.5).text(formatRupiah(report.totalDiskon), 434, y + 9, { width: 52, align: 'right' });
      doc.fillColor(COLORS.red).font('Helvetica-Bold').fontSize(10).text(formatRupiah(report.omzet), 484, y + 8, { width: 68, align: 'right' });
      doc.restore();
      y += 32;
    }

    // --- PAGE NUMBERS & FOOTERS ---
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const footerY = doc.page.height - 28;
      doc.save();
      doc.moveTo(36, footerY - 6).lineTo(559, footerY - 6).lineWidth(0.5).stroke(COLORS.border);
      doc.fillColor(COLORS.muted).font('Helvetica').fontSize(7.8).text(
        `${storeName} • Laporan Keuangan POS`,
        36,
        footerY,
        { width: 320 }
      );
      doc.text(
        `Halaman ${i + 1} dari ${range.count}`,
        360,
        footerY,
        { width: 199, align: 'right' }
      );
      doc.restore();
    }

    doc.end();
  });
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method tidak diizinkan' });
  }
  try {
    const filter = String(req.query?.filter || 'hari');
    const startDate = String(req.query?.startDate || '').trim();
    const endDate = String(req.query?.endDate || '').trim();

    const report = await buildLaporanData({
      posUser: req.posUser,
      accessToken: req.posAccessToken,
      filter,
      startDate,
      endDate,
    });

    let logoBuffer = null;
    if (report.storeSettings?.logoAssetId) {
      const userClient = createSupabaseUserClient(req.posAccessToken);
      const { data: asset } = await userClient
        .from('media_assets')
        .select('mime_type, data_url')
        .eq('asset_id', report.storeSettings.logoAssetId)
        .maybeSingle();
      if (asset) {
        logoBuffer = decodeLogoBuffer({ mimeType: asset.mime_type, dataUrl: asset.data_url });
      }
    }

    const pdfBuffer = await generateFinancialPdfBuffer({
      report,
      posUser: req.posUser,
      logoBuffer,
    });

    const storeSlug = String(report.storeSettings?.storeName || 'pos')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'pos';
    const roleSlug = report.isAdmin ? 'admin' : `kasir-${req.posUser.username}`;
    const filename = `laporan-keuangan-${storeSlug}-${roleSlug}-${report.todayKey}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', String(pdfBuffer.length));
    return res.send(pdfBuffer);
  } catch (err) {
    return res.status(err.status || 500).json({ message: err.message || 'Gagal membuat laporan PDF.' });
  }
}
