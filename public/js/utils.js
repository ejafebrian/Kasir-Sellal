export function rupiah(n) {
  return 'Rp ' + (Math.round(Number(n) || 0)).toLocaleString('id-ID');
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeImageDataUrl(url) {
  if (typeof url !== 'string') return '';
  if (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(url)) {
    return url;
  }
  return '';
}

export function formatDateTimeId(iso) {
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

export function formatDateOnlyId(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export function formatTimeOnlyId(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleTimeString('id-ID', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function emojiFor(nama = '') {
  const n = nama.toLowerCase();
  if (n.includes('geprek')) return '🌶️🍗';
  if (n.includes('paket')) return '🍱';
  if (n.includes('teh') || n.includes('minum') || n.includes('jeruk') || n.includes('kopi')) return '🧋';
  if (n.includes('nasi')) return '🍚';
  if (n.includes('sambal') || n.includes('keju')) return '🧀';
  return '🍗';
}

export function showToast(message, type = 'info', durationMs = 3600) {
  let container = document.getElementById('toastContainer');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toastContainer';
    container.className = 'toast-container';
    document.body.appendChild(container);
  }
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  const iconMap = {
    success: '✅',
    error: '❌',
    warning: '⚠️',
    info: 'ℹ️',
  };
  const iconSpan = document.createElement('span');
  iconSpan.textContent = iconMap[type] || 'ℹ️';
  const msgSpan = document.createElement('span');
  msgSpan.textContent = String(message || '');
  toast.appendChild(iconSpan);
  toast.appendChild(msgSpan);
  container.appendChild(toast);

  requestAnimationFrame(() => toast.classList.add('show'));
  setTimeout(() => {
    toast.classList.remove('show');
    setTimeout(() => toast.remove(), 250);
  }, durationMs);
}

export function showConfirm({
  title = 'Konfirmasi',
  message = 'Apakah Anda yakin?',
  confirmText = 'Ya, Lanjutkan',
  cancelText = 'Batal',
  danger = false,
} = {}) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';

    const box = document.createElement('div');
    box.className = 'modal-card confirm-card';

    const h3 = document.createElement('h3');
    h3.textContent = title;
    h3.style.margin = '0 0 8px';

    const p = document.createElement('p');
    p.textContent = message;
    p.style.margin = '0 0 18px';
    p.style.color = '#444';
    p.style.lineHeight = '1.5';

    const actions = document.createElement('div');
    actions.className = 'flex';

    const btnCancel = document.createElement('button');
    btnCancel.type = 'button';
    btnCancel.className = 'btn-gray';
    btnCancel.textContent = cancelText;

    const btnOk = document.createElement('button');
    btnOk.type = 'button';
    btnOk.className = danger ? 'btn-red' : 'btn-green';
    btnOk.textContent = confirmText;

    const close = (val) => {
      overlay.remove();
      resolve(val);
    };

    btnCancel.addEventListener('click', () => close(false));
    btnOk.addEventListener('click', () => close(true));
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close(false);
    });

    actions.appendChild(btnCancel);
    actions.appendChild(btnOk);
    box.appendChild(h3);
    box.appendChild(p);
    box.appendChild(actions);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
  });
}

export async function compressImageFile(file, maxDimension = 420, maxBytes = 220000) {
  const allowed = new Set(['image/png', 'image/jpeg', 'image/webp']);
  if (!file || !allowed.has(file.type)) {
    throw new Error('Format file harus PNG, JPG, atau WebP.');
  }
  if (file.size > 5 * 1024 * 1024) {
    throw new Error('Ukuran file gambar maksimal 5 MB.');
  }

  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Gagal membaca file gambar.'));
    reader.readAsDataURL(file);
  });

  const img = await new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('File bukan gambar yang valid.'));
    image.src = dataUrl;
  });

  let width = img.naturalWidth || img.width;
  let height = img.naturalHeight || img.height;
  if (width > maxDimension || height > maxDimension) {
    if (width >= height) {
      height = Math.round((height * maxDimension) / width);
      width = maxDimension;
    } else {
      width = Math.round((width * maxDimension) / height);
      height = maxDimension;
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  // Preserve transparency for PNG logos if small enough, otherwise try WebP / JPEG
  const targetMime = file.type === 'image/png' ? 'image/png' : 'image/webp';
  let quality = 0.85;
  let outUrl = canvas.toDataURL(targetMime, quality);

  // If PNG exceeds maxBytes, switch to WebP with transparency support
  if (outUrl.length * 0.75 > maxBytes && targetMime === 'image/png') {
    outUrl = canvas.toDataURL('image/webp', 0.85);
  }

  let effectiveMime = outUrl.startsWith('data:image/webp')
    ? 'image/webp'
    : outUrl.startsWith('data:image/png')
      ? 'image/png'
      : 'image/jpeg';

  while (outUrl.length * 0.75 > maxBytes && quality > 0.35) {
    quality -= 0.12;
    effectiveMime = 'image/jpeg';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    outUrl = canvas.toDataURL('image/jpeg', quality);
  }

  if (outUrl.length * 0.75 > maxBytes) {
    throw new Error('Gambar terlalu besar setelah kompresi. Gunakan gambar lebih kecil.');
  }

  return { dataUrl: outUrl, mimeType: effectiveMime };
}
