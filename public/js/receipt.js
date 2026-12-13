import { rupiah, formatDateOnlyId, formatTimeOnlyId, safeImageDataUrl } from './utils.js';

export const DEFAULT_SELLAL_LOGO_SVG =
  '<svg viewBox="0 0 80 80" width="54" height="54" xmlns="http://www.w3.org/2000/svg">' +
  '<circle cx="40" cy="40" r="38" fill="#E31E24" stroke="#FFC700" stroke-width="4"/>' +
  '<text x="40" y="37" text-anchor="middle" fill="#FFC700" font-family="Arial,sans-serif" font-weight="900" font-size="16">SELLAL</text>' +
  '<text x="40" y="54" text-anchor="middle" fill="#FFFFFF" font-family="Arial,sans-serif" font-weight="700" font-size="10">CRISPY &amp; GEPREK</text>' +
  '</svg>';

function makeRow(leftText, rightText, bold = false, large = false) {
  const row = document.createElement('div');
  row.className = 'rcpt-row' + (bold ? ' rcpt-bold' : '') + (large ? ' rcpt-total' : '');
  const left = document.createElement('span');
  left.textContent = leftText;
  const right = document.createElement('span');
  right.className = 'rcpt-right';
  right.textContent = rightText;
  row.appendChild(left);
  row.appendChild(right);
  return row;
}

function makeDivider() {
  const hr = document.createElement('div');
  hr.className = 'rcpt-divider';
  return hr;
}

export function appendSvgMarkupSafe(container, svgMarkup) {
  if (!container || !svgMarkup) return;
  try {
    const doc = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml');
    const svgEl = doc?.documentElement;
    if (svgEl && svgEl.nodeName.toLowerCase() === 'svg') {
      container.appendChild(document.importNode(svgEl, true));
    }
  } catch {
    // Ignore malformed SVG fallback
  }
}

export function renderReceiptElement(tx, settings = {}, logoDataUrl = '') {
  const widthMode = settings.paperWidth === '80mm' ? '80mm' : '58mm';
  const root = document.createElement('div');
  root.className = `receipt-paper paper-${widthMode}`;

  // HEADER
  const header = document.createElement('div');
  header.className = 'rcpt-center';

  if (settings.showLogo !== false) {
    const logoWrap = document.createElement('div');
    logoWrap.className = 'rcpt-logo-wrap';
    const safeUrl = safeImageDataUrl(logoDataUrl);
    if (safeUrl) {
      const img = document.createElement('img');
      img.src = safeUrl;
      img.alt = settings.storeName || 'SELLAL';
      img.className = 'rcpt-logo-img';
      logoWrap.appendChild(img);
    } else {
      appendSvgMarkupSafe(logoWrap, DEFAULT_SELLAL_LOGO_SVG);
    }
    header.appendChild(logoWrap);
  }

  const title = document.createElement('div');
  title.className = 'rcpt-store-name';
  title.textContent = settings.storeName || 'SELLAL';
  header.appendChild(title);

  if (settings.slogan) {
    const slogan = document.createElement('div');
    slogan.className = 'rcpt-muted';
    slogan.textContent = settings.slogan;
    header.appendChild(slogan);
  }
  if (settings.showAddress !== false && settings.address) {
    const addr = document.createElement('div');
    addr.className = 'rcpt-muted';
    addr.textContent = settings.address;
    header.appendChild(addr);
  }
  if (settings.showPhone !== false && settings.phone) {
    const phone = document.createElement('div');
    phone.className = 'rcpt-muted';
    phone.textContent = `Telp/WA: ${settings.phone}`;
    header.appendChild(phone);
  }
  root.appendChild(header);
  root.appendChild(makeDivider());

  // TRANSACTION INFO
  const info = document.createElement('div');
  info.className = 'rcpt-meta';
  info.appendChild(makeRow('No. Struk', tx.txNumber || tx.id || '-'));
  info.appendChild(makeRow('Tanggal', formatDateOnlyId(tx.createdAtIso || tx.createdAt)));
  info.appendChild(makeRow('Jam', `${formatTimeOnlyId(tx.createdAtIso || tx.createdAt)} WIB`));
  info.appendChild(makeRow('Kasir', tx.kasir || '-'));
  if (tx.pelanggan && tx.pelanggan !== '-') {
    info.appendChild(makeRow('Pelanggan', tx.pelanggan));
  }
  root.appendChild(info);
  root.appendChild(makeDivider());

  // ITEMS
  const itemsWrap = document.createElement('div');
  itemsWrap.className = 'rcpt-items';
  for (const item of tx.items || []) {
    const itemBlock = document.createElement('div');
    itemBlock.className = 'rcpt-item';

    const nameEl = document.createElement('div');
    nameEl.className = 'rcpt-item-name';
    nameEl.textContent = item.nama;
    itemBlock.appendChild(nameEl);

    const lineSubtotal = item.subtotal ?? (item.harga || 0) * (item.qty || 1);
    itemBlock.appendChild(
      makeRow(`${item.qty} x ${rupiah(item.harga)}`, rupiah(lineSubtotal))
    );
    itemsWrap.appendChild(itemBlock);
  }
  root.appendChild(itemsWrap);
  root.appendChild(makeDivider());

  // SUMMARY
  const summary = document.createElement('div');
  summary.className = 'rcpt-summary';
  summary.appendChild(makeRow('Subtotal', rupiah(tx.subtotal ?? tx.total)));
  if ((tx.diskon || 0) > 0) {
    summary.appendChild(makeRow('Diskon', `- ${rupiah(tx.diskon)}`));
  }
  summary.appendChild(makeRow('TOTAL', rupiah(tx.total), true, true));
  summary.appendChild(makeDivider());
  summary.appendChild(makeRow('Metode Bayar', tx.metode || 'Tunai'));
  if (tx.paymentProof?.source) {
    const label =
      tx.paymentProof.source === 'manual-kasir' ? 'Lunas (Manual Kasir)' : 'Lunas (Notif DANA)';
    summary.appendChild(makeRow('Verifikasi', label));
  }
  summary.appendChild(makeRow('Dibayar', rupiah(tx.bayar)));
  summary.appendChild(makeRow('Kembalian', rupiah(tx.kembalian), true));
  root.appendChild(summary);
  root.appendChild(makeDivider());

  // FOOTER
  const footer = document.createElement('div');
  footer.className = 'rcpt-center rcpt-footer';

  const thanks = document.createElement('div');
  thanks.className = 'rcpt-bold';
  thanks.textContent = settings.thankYouMessage || 'TERIMA KASIH TELAH BERBELANJA';
  footer.appendChild(thanks);

  if (settings.receiptFooter) {
    const rf = document.createElement('div');
    rf.textContent = settings.receiptFooter;
    footer.appendChild(rf);
  }
  if (settings.additionalInfo) {
    const add = document.createElement('div');
    add.className = 'rcpt-muted';
    add.textContent = settings.additionalInfo;
    footer.appendChild(add);
  }
  if (settings.socialMedia) {
    const soc = document.createElement('div');
    soc.className = 'rcpt-muted';
    soc.textContent = settings.socialMedia;
    footer.appendChild(soc);
  }
  root.appendChild(footer);

  return root;
}
