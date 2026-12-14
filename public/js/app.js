import {
  rupiah,
  formatDateTimeId,
  formatTimeOnlyId,
  emojiFor,
  showToast,
  showConfirm,
  compressImageFile,
  safeImageDataUrl,
} from './utils.js';
import { renderReceiptElement, DEFAULT_SELLAL_LOGO_SVG, appendSvgMarkupSafe } from './receipt.js';
import { printerService } from './printer.js';

const POS_TAB_STORAGE_KEY = 'sellal_active_tab';
const LEGACY_POS_TOKEN_KEY = 'sellal_pos_token';
const POS_SW_RELOAD_GUARD_KEY = 'sellal_sw_reloaded_at';
const VALID_TABS = new Set(['kasir', 'produk', 'laporan', 'pengaturan']);

let supabaseClient = null;
let supabaseConfig = { url: '', anonKey: '' };
let supabaseAuthSubscription = null;

function debounce(fn, delayMs = 120) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delayMs);
  };
}

function cleanupLegacyPosTokenStorage() {
  try {
    window.localStorage?.removeItem(LEGACY_POS_TOKEN_KEY);
  } catch {
    // Ignore storage restriction
  }
  try {
    window.sessionStorage?.removeItem(LEGACY_POS_TOKEN_KEY);
  } catch {
    // Ignore storage restriction
  }
}

function getSupabaseProjectStorageKey() {
  if (!supabaseConfig.url) return '';
  try {
    const host = new URL(supabaseConfig.url).hostname.split('.')[0];
    return host ? `sb-${host}-auth-token` : '';
  } catch {
    return '';
  }
}

function ensureSupabaseClient(url, anonKey) {
  const cleanUrl = String(url || '').trim();
  const cleanKey = String(anonKey || '').trim();
  if (!cleanUrl || !cleanKey) return supabaseClient;
  if (supabaseClient && supabaseConfig.url === cleanUrl && supabaseConfig.anonKey === cleanKey) {
    return supabaseClient;
  }
  if (!window.supabase || typeof window.supabase.createClient !== 'function') {
    return null;
  }
  if (supabaseAuthSubscription) {
    try {
      supabaseAuthSubscription.unsubscribe();
    } catch {
      // Ignore cleanup
    }
    supabaseAuthSubscription = null;
  }

  supabaseConfig = { url: cleanUrl, anonKey: cleanKey };
  supabaseClient = window.supabase.createClient(cleanUrl, cleanKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    },
  });

  const { data } = supabaseClient.auth.onAuthStateChange((event, session) => {
    if (session?.access_token) {
      state.posToken = session.access_token;
    } else if (event === 'SIGNED_OUT') {
      state.posToken = null;
      if (state.authStatus === 'authenticated' && !state.isManualLoggingOut && !state.isRestoringSession) {
        resetToLoginScreen({ skipBrandingReload: false, sessionExpiredNotice: false });
      }
    }
  });
  supabaseAuthSubscription = data?.subscription || null;
  return supabaseClient;
}

async function getFreshAccessToken({ forceRefresh = false } = {}) {
  if (!supabaseClient) {
    return { token: state.posToken || '', error: null, isTransientError: false };
  }
  try {
    if (forceRefresh) {
      const { data, error } = await supabaseClient.auth.refreshSession();
      if (error || !data?.session?.access_token) {
        const errStatus = Number(error?.status || 0);
        const msg = String(error?.message || '').toLowerCase();
        const isTransientError =
          errStatus === 0 ||
          errStatus >= 500 ||
          msg.includes('fetch') ||
          msg.includes('network') ||
          msg.includes('timeout');
        return { token: '', error, isTransientError };
      }
      state.posToken = data.session.access_token;
      return { token: data.session.access_token, error: null, isTransientError: false };
    }

    const { data, error } = await supabaseClient.auth.getSession();
    if (error) {
      return { token: state.posToken || '', error, isTransientError: false };
    }
    const session = data?.session;
    if (!session?.access_token) {
      return { token: '', error: null, isTransientError: false };
    }

    const expiresAtMs = Number(session.expires_at || 0) * 1000;
    if (expiresAtMs > 0 && expiresAtMs - Date.now() < 45_000) {
      const { data: refreshed, error: refErr } = await supabaseClient.auth.refreshSession();
      if (!refErr && refreshed?.session?.access_token) {
        state.posToken = refreshed.session.access_token;
        return { token: refreshed.session.access_token, error: null, isTransientError: false };
      }
    }

    state.posToken = session.access_token;
    return { token: session.access_token, error: null, isTransientError: false };
  } catch (err) {
    return { token: '', error: err, isTransientError: true };
  }
}

function getSavedActiveTab() {
  try {
    const val = window.sessionStorage?.getItem(POS_TAB_STORAGE_KEY) || '';
    return VALID_TABS.has(val) ? val : 'kasir';
  } catch {
    return 'kasir';
  }
}

function saveActiveTab(tab) {
  if (!VALID_TABS.has(tab)) return;
  try {
    window.sessionStorage?.setItem(POS_TAB_STORAGE_KEY, tab);
  } catch {
    // Ignore storage restriction
  }
}

function clearSavedActiveTab() {
  try {
    window.sessionStorage?.removeItem(POS_TAB_STORAGE_KEY);
  } catch {
    // Ignore storage restriction
  }
}

const state = {
  authStatus: 'loading', // 'loading' | 'authenticated' | 'unauthenticated'
  activeTab: 'kasir',
  posUser: null,
  posToken: null,
  isManualLoggingOut: false,
  isHandlingLoginTransition: false,
  isRestoringSession: false,
  turnstileEnabled: false,
  turnstileSiteKey: '',
  turnstileWidgetId: null,
  turnstileToken: '',
  storeSettings: {},
  logoDataUrl: '',
  mediaCache: new Map(),
  products: [],
  cart: [],
  editProductId: null,
  pendingProductImage: null,
  removeProductImage: false,
  pendingLogoImage: null,
  removeLogoImage: false,
  laporan: null,
  stockLogs: [],
  stockAdjustProduct: null,
  editStaffUser: null,
  currentReceiptTx: null,
  currentDetailTx: null,
  isCheckingOut: false,
  activeCheckoutClientTxId: null,
  needsAdminSetup: false,
  adminSetupStatus: 'unknown', // 'unknown' | 'needed' | 'exists' | 'error'
  activeQrisIntent: null,
  qrisEventSource: null,
  qrisPollTimer: null,
  qrisSettledHandled: false,
  lastSandboxDynamicQris: '',
  deferredInstallPrompt: null,
  isPwaStandalone: false,
  swRegistration: null,
  waitingSw: null,
  manualSwUpdateRequested: false,
  displayChannel: 'main',
  displayToken: '',
  displayPath: '',
  displayConnectedCount: 0,
};

function isAdminUser(user = state.posUser) {
  const clean = String(user?.role || '').trim().toLowerCase();
  return clean === 'admin' || clean === 'administrator';
}

const el = (id) => document.getElementById(id);

function setLoading(active) {
  el('globalLoadingBar').classList.toggle('hidden', !active);
}

function sanitizeHttpErrorMessage(status, text, parsedJson) {
  if (parsedJson && typeof parsedJson.message === 'string' && parsedJson.message.trim()) {
    return parsedJson.message;
  }
  const trimmed = String(text || '').trim();
  const looksLikeHtml = trimmed.startsWith('<') || /<html|<!doctype/i.test(trimmed);
  if (looksLikeHtml) {
    if (status === 404) return 'Layanan API tidak ditemukan (404).';
    if (status === 403) return 'Akses ke layanan ditolak (403).';
    return `Terjadi gangguan layanan server (${status}).`;
  }
  return trimmed ? trimmed.slice(0, 180) : `Permintaan gagal (${status}).`;
}

let activeSessionRefreshPromise = null;
let lastSessionNoticeAt = 0;

async function refreshActiveSession({ force = false } = {}) {
  if (activeSessionRefreshPromise) return activeSessionRefreshPromise;
  activeSessionRefreshPromise = (async () => {
    const endpoint = '/api/session';
    try {
      const tokenRes = await getFreshAccessToken({ forceRefresh: force });
      if (force && tokenRes.isTransientError) {
        return {
          status: 'error',
          httpStatus: 0,
          message: 'Gangguan koneksi saat menyegarkan sesi Supabase.',
        };
      }
      const activeToken = tokenRes.token;
      if (!activeToken) {
        return { status: 'unauthenticated', reason: 'MISSING_TOKEN' };
      }

      let res = await fetch(endpoint, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${activeToken}`,
        },
      });

      let data = await res.json().catch(() => null);
      if (res.status === 401 || (res.ok && data && !data.authenticated)) {
        if (!force && supabaseClient) {
          const retryTok = await getFreshAccessToken({ forceRefresh: true });
          if (retryTok.isTransientError) {
            return {
              status: 'error',
              httpStatus: 0,
              message: 'Gangguan koneksi saat menyegarkan sesi.',
            };
          }
          if (retryTok.token) {
            res = await fetch(endpoint, {
              method: 'GET',
              credentials: 'same-origin',
              cache: 'no-store',
              headers: {
                'X-Requested-With': 'XMLHttpRequest',
                Authorization: `Bearer ${retryTok.token}`,
              },
            });
            data = await res.json().catch(() => null);
          }
        }
      }

      if (res.status === 401) {
        return { status: 'unauthenticated', reason: data?.reason || 'HTTP_401' };
      }
      if (!res.ok) {
        return {
          status: 'error',
          httpStatus: res.status,
          message: data?.message || `Gangguan server (${res.status}) saat memeriksa sesi.`,
        };
      }

      if (data && data.authenticated) {
        const canonicalRole = isAdminUser(data) ? 'Admin' : 'Kasir';
        state.posUser = {
          id: data.id,
          username: data.username,
          displayName: data.displayName,
          role: canonicalRole,
        };
        if (data.storeSettings) state.storeSettings = data.storeSettings;
        return { status: 'authenticated', data: { ...data, role: canonicalRole } };
      }

      return { status: 'unauthenticated', reason: data?.reason || 'UNAUTHENTICATED' };
    } catch {
      return {
        status: 'error',
        httpStatus: 0,
        message: 'Gangguan koneksi internet/server.',
      };
    } finally {
      activeSessionRefreshPromise = null;
    }
  })();
  return activeSessionRefreshPromise;
}

async function apiFetch(url, options = {}, hasRetriedAuth = false) {
  const isPublicAuthRoute =
    url.startsWith('/api/store-public') ||
    url.startsWith('/api/login') ||
    url.startsWith('/api/setup-admin') ||
    url.startsWith('/api/session') ||
    url.startsWith('/api/refresh');

  let activeToken = '';
  if (!isPublicAuthRoute) {
    const tokenRes = await getFreshAccessToken();
    activeToken = tokenRes.token || '';
  }

  const headers = {
    'X-Requested-With': 'XMLHttpRequest',
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(activeToken ? { Authorization: `Bearer ${activeToken}` } : {}),
    ...(options.headers || {}),
  };

  let res;
  try {
    res = await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
      headers,
    });
  } catch {
    const netErr = new Error('Gangguan koneksi internet atau server tidak terjangkau. Periksa koneksi Anda.');
    netErr.status = 0;
    netErr.isNetworkError = true;
    throw netErr;
  }

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!res.ok) {
    const isAuthRoute = isPublicAuthRoute || url.startsWith('/api/logout');

    let authRedirected = false;
    if (res.status === 401 && !isAuthRoute) {
      if (state.authStatus === 'authenticated' && !hasRetriedAuth) {
        const refreshed = await refreshActiveSession({ force: true });
        if (refreshed.status === 'authenticated') {
          return apiFetch(url, options, true);
        }
        if (refreshed.status === 'error') {
          const srvErr = new Error(refreshed.message || 'Gagal memverifikasi sesi karena gangguan server.');
          srvErr.status = refreshed.httpStatus || 503;
          srvErr.isServerError = true;
          throw srvErr;
        }
      }
      authRedirected = true;
      if (state.posUser || state.authStatus === 'authenticated') {
        await supabaseClient?.auth.signOut({ scope: 'local' }).catch(() => {});
        resetToLoginScreen({ sessionExpiredNotice: true });
      }
    }

    const err = new Error(sanitizeHttpErrorMessage(res.status, text, data));
    err.status = res.status;
    if (res.status === 403) err.isForbidden = true;
    if (res.status >= 500) err.isServerError = true;
    if (authRedirected) err.authRedirected = true;
    throw err;
  }

  if (data === null && text.trim().startsWith('<')) {
    throw new Error('Respon server tidak valid (HTML diterima bukan JSON).');
  }
  return data;
}

async function loadMediaAsset(assetId) {
  if (!assetId) return '';
  if (state.mediaCache.has(assetId)) return state.mediaCache.get(assetId);
  try {
    const data = await apiFetch(`/api/media/${encodeURIComponent(assetId)}`);
    const safe = safeImageDataUrl(data?.dataUrl);
    if (safe) {
      state.mediaCache.set(assetId, safe);
      return safe;
    }
  } catch {
    // Ignore missing asset
  }
  return '';
}

const DEFAULT_LOGIN_LOGO_SVG =
  '<svg viewBox="0 0 80 80" width="72" height="72" xmlns="http://www.w3.org/2000/svg">' +
  '<circle cx="40" cy="40" r="38" fill="#E31E24" stroke="#FFC700" stroke-width="4"/>' +
  '<rect x="22" y="28" width="36" height="24" rx="4" fill="#FFFFFF"/>' +
  '<rect x="26" y="21" width="28" height="9" rx="2" fill="#FFC700"/>' +
  '<circle cx="32" cy="40" r="3" fill="#E31E24"/>' +
  '<circle cx="40" cy="40" r="3" fill="#E31E24"/>' +
  '<circle cx="48" cy="40" r="3" fill="#E31E24"/>' +
  '<rect x="28" y="46" width="24" height="3" rx="1.5" fill="#E31E24"/>' +
  '</svg>';

function renderBrandLogoInto(container, dataUrl, fallbackSvg = DEFAULT_SELLAL_LOGO_SVG, altText = 'Logo Toko') {
  if (!container) return;
  container.textContent = '';
  const safe = safeImageDataUrl(dataUrl);
  if (safe) {
    const img = document.createElement('img');
    img.src = safe;
    img.alt = altText;
    container.appendChild(img);
  } else {
    appendSvgMarkupSafe(container, fallbackSvg);
  }
}

function getSafeLoginBrand(storeName, slogan) {
  const rawName = String(storeName || '').trim();
  const rawSlogan = String(slogan || '').trim();
  const isDefaultBrand = !rawName || /sellal|kasir\s*pro/i.test(rawName);
  return {
    title: isDefaultBrand ? 'Sistem Kasir & Manajemen Warung' : rawName,
    slogan: isDefaultBrand
      ? 'Silakan masuk untuk melanjutkan'
      : rawSlogan.replace(/sellal|kasir\s*pro/gi, '').trim() || 'Sistem Kasir & Manajemen Warung',
  };
}

function applyStoreBranding() {
  const s = state.storeSettings || {};
  el('headerStoreName').textContent = s.storeName || 'SELLAL';
  el('headerStoreSlogan').textContent = s.slogan || 'Fried Chicken & Ayam Geprek';
  const loginBrand = getSafeLoginBrand(s.storeName, s.slogan);
  el('loginStoreTitle').textContent = loginBrand.title;
  el('loginStoreSlogan').textContent = loginBrand.slogan;

  const renderNow = (logoUrl) => {
    renderBrandLogoInto(el('headerLogoWrap'), logoUrl, DEFAULT_SELLAL_LOGO_SVG, s.storeName || 'Logo Toko');
    renderBrandLogoInto(el('loginLogoBox'), logoUrl, DEFAULT_LOGIN_LOGO_SVG, loginBrand.title);
  };

  if (s.logoAssetId && state.posUser) {
    if (state.mediaCache.has(s.logoAssetId)) {
      state.logoDataUrl = state.mediaCache.get(s.logoAssetId) || '';
      renderNow(state.logoDataUrl);
    } else {
      renderNow(state.logoDataUrl || '');
      loadMediaAsset(s.logoAssetId).then((loaded) => {
        if (loaded && loaded !== state.logoDataUrl && state.posUser) {
          state.logoDataUrl = loaded;
          renderNow(loaded);
        }
      });
    }
  } else if (!s.logoAssetId) {
    state.logoDataUrl = '';
    renderNow('');
  }

  el('printerModalPaper').textContent = s.paperWidth === '80mm' ? '80 mm' : '58 mm';
}

async function loadPublicStoreBranding({ deferTurnstile = false } = {}) {
  if (!state.posUser) {
    renderBrandLogoInto(el('loginLogoBox'), '', DEFAULT_LOGIN_LOGO_SVG, 'Sistem Kasir & Manajemen Warung');
    el('loginStoreTitle').textContent = 'Sistem Kasir & Manajemen Warung';
    el('loginStoreSlogan').textContent = 'Silakan masuk untuk melanjutkan';
  }
  try {
    const pub = await apiFetch('/api/store-public');
    const checked = Boolean(pub && pub.adminSetupChecked !== false && typeof pub.needsAdminSetup === 'boolean');
    if (pub) {
      if (pub.supabaseUrl && pub.supabaseAnonKey) {
        ensureSupabaseClient(pub.supabaseUrl, pub.supabaseAnonKey);
      }
      state.turnstileEnabled = Boolean(pub.turnstileEnabled && pub.turnstileSiteKey);
      state.turnstileSiteKey = pub.turnstileSiteKey || '';
      if (checked) {
        state.adminSetupStatus = pub.needsAdminSetup ? 'needed' : 'exists';
        state.needsAdminSetup = Boolean(pub.needsAdminSetup);
      } else {
        state.adminSetupStatus = 'error';
        state.needsAdminSetup = false;
      }
      syncLoginModeForms();

      const safeLogo = safeImageDataUrl(pub.logoDataUrl);
      if (safeLogo) {
        state.logoDataUrl = safeLogo;
        if (pub.logoAssetId) {
          state.mediaCache.set(pub.logoAssetId, safeLogo);
        }
      }

      if (!state.posUser) {
        const loginBrand = getSafeLoginBrand(pub.storeName, pub.slogan);
        el('loginStoreTitle').textContent = loginBrand.title;
        el('loginStoreSlogan').textContent = loginBrand.slogan;
        if (safeLogo) {
          renderBrandLogoInto(el('loginLogoBox'), safeLogo, DEFAULT_LOGIN_LOGO_SVG, loginBrand.title);
        }
        if (!deferTurnstile) {
          if (state.turnstileEnabled) {
            initLoginTurnstile();
          } else {
            clearTurnstileTimers();
            el('loginTurnstileContainer')?.classList.add('hidden');
          }
        }
      } else if (state.turnstileEnabled) {
        ensureTurnstileScript();
      }
    }
    return { ok: checked, needsAdminSetup: state.needsAdminSetup };
  } catch (err) {
    state.adminSetupStatus = 'error';
    state.needsAdminSetup = false;
    syncLoginModeForms();
    if (!state.turnstileEnabled) {
      el('loginTurnstileContainer')?.classList.add('hidden');
    }
    if (!state.posUser && !deferTurnstile) {
      showToast(
        err?.message || 'Gagal terhubung ke server/database. Silakan muat ulang halaman.',
        'warning',
        5000
      );
    }
    return { ok: false, error: err };
  }
}

function syncLoginModeForms() {
  const showSetup = state.adminSetupStatus === 'needed' && Boolean(state.needsAdminSetup);
  el('loginForm')?.classList.toggle('hidden', showSetup);
  el('adminSetupForm')?.classList.toggle('hidden', !showSetup);
}

// --- TURNSTILE WIDGET LIFECYCLE ---
let turnstilePollTimer = null;
let turnstileVerifyWatchdog = null;

function clearTurnstileVerifyWatchdog() {
  if (turnstileVerifyWatchdog) {
    clearTimeout(turnstileVerifyWatchdog);
    turnstileVerifyWatchdog = null;
  }
}

function clearTurnstileTimers() {
  if (turnstilePollTimer) {
    clearInterval(turnstilePollTimer);
    turnstilePollTimer = null;
  }
  clearTurnstileVerifyWatchdog();
}

function getOrCreateTurnstileDom(container) {
  let mount = container.querySelector('#loginTurnstileMount');
  let feedback = container.querySelector('#loginTurnstileFeedback');
  if (!mount || !feedback) {
    container.textContent = '';
    mount = document.createElement('div');
    mount.id = 'loginTurnstileMount';
    mount.style.display = 'flex';
    mount.style.justifyContent = 'center';
    feedback = document.createElement('div');
    feedback.id = 'loginTurnstileFeedback';
    feedback.className = 'hidden';
    feedback.style.display = 'flex';
    feedback.style.alignItems = 'center';
    feedback.style.justifyContent = 'center';
    feedback.style.flexWrap = 'wrap';
    feedback.style.gap = '6px';
    feedback.style.marginTop = '4px';
    container.append(mount, feedback);
  }
  return { mount, feedback };
}

function hideTurnstileFeedback() {
  const container = el('loginTurnstileContainer');
  const feedback = container?.querySelector('#loginTurnstileFeedback');
  if (feedback) {
    feedback.classList.add('hidden');
    feedback.textContent = '';
  }
}

function showTurnstileFallbackHint(msg, { clearMount = true, tone = 'error' } = {}) {
  const container = el('loginTurnstileContainer');
  if (!container || !state.turnstileEnabled) return;
  container.classList.remove('hidden');
  const { mount, feedback } = getOrCreateTurnstileDom(container);
  if (clearMount) {
    if (window.turnstile && state.turnstileWidgetId != null && typeof window.turnstile.remove === 'function') {
      try {
        window.turnstile.remove(state.turnstileWidgetId);
      } catch {
        // Ignore widget removal error
      }
    }
    state.turnstileWidgetId = null;
    mount.textContent = '';
  }

  feedback.classList.remove('hidden');
  feedback.textContent = '';

  const text = document.createElement('span');
  text.style.fontSize = '12px';
  text.style.color = tone === 'error' ? '#991B1B' : '#6B7280';
  text.textContent = msg;

  const btnRetry = document.createElement('button');
  btnRetry.type = 'button';
  btnRetry.className = 'btn-outline btn-sm';
  btnRetry.textContent = 'Muat Ulang Verifikasi';
  btnRetry.addEventListener('click', () => {
    clearTurnstileTimers();
    if (window.turnstile && state.turnstileWidgetId != null && typeof window.turnstile.remove === 'function') {
      try {
        window.turnstile.remove(state.turnstileWidgetId);
      } catch {
        // Ignore widget removal error
      }
    }
    state.turnstileWidgetId = null;
    state.turnstileToken = '';
    mount.textContent = '';
    hideTurnstileFeedback();
    if (!window.turnstile || typeof window.turnstile.render !== 'function') {
      document.querySelector('script[data-turnstile-sdk="1"]')?.remove();
    }
    initLoginTurnstile();
  });

  feedback.append(text, btnRetry);
}

window.__posTurnstileLoaded = () => {
  renderLoginTurnstileWidget();
};

function ensureTurnstileScript() {
  if (window.turnstile && typeof window.turnstile.render === 'function') return;
  if (document.querySelector('script[data-turnstile-sdk="1"]')) return;
  const s = document.createElement('script');
  s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=__posTurnstileLoaded';
  s.async = true;
  s.defer = true;
  s.dataset.turnstileSdk = '1';
  s.addEventListener('load', () => {
    renderLoginTurnstileWidget();
  });
  s.addEventListener('error', () => {
    showTurnstileFallbackHint('Widget keamanan Cloudflare gagal dimuat.');
  });
  document.head.appendChild(s);
}

function renderLoginTurnstileWidget() {
  const container = el('loginTurnstileContainer');
  if (!state.turnstileEnabled || !state.turnstileSiteKey) {
    container?.classList.add('hidden');
    return false;
  }
  if (!container) return false;
  container.classList.remove('hidden');
  const { mount } = getOrCreateTurnstileDom(container);

  const hasWidget =
    mount.querySelector('iframe') !== null ||
    mount.querySelector('input[name="cf-turnstile-response"]') !== null;
  if (state.turnstileWidgetId != null && hasWidget) {
    return true;
  }

  if (!window.turnstile || typeof window.turnstile.render !== 'function') {
    if (mount.childElementCount === 0) {
      const loadingHint = document.createElement('span');
      loadingHint.style.fontSize = '12px';
      loadingHint.style.color = '#6B7280';
      loadingHint.textContent = 'Menyiapkan verifikasi keamanan...';
      mount.appendChild(loadingHint);
    }
    return false;
  }

  if (state.posUser || el('loginPage')?.classList.contains('hidden')) {
    return false;
  }

  try {
    mount.textContent = '';
    hideTurnstileFeedback();
    state.turnstileToken = '';
    clearTurnstileVerifyWatchdog();

    const widgetId = window.turnstile.render(mount, {
      sitekey: state.turnstileSiteKey,
      action: 'login',
      theme: 'light',
      appearance: 'always',
      retry: 'auto',
      callback: (token) => {
        state.turnstileToken = token || '';
        clearTurnstileVerifyWatchdog();
        hideTurnstileFeedback();
      },
      'expired-callback': () => {
        state.turnstileToken = '';
        clearTurnstileVerifyWatchdog();
        showTurnstileFallbackHint('Sesi verifikasi kedaluwarsa. Muat ulang verifikasi.', {
          clearMount: false,
          tone: 'muted',
        });
      },
      'timeout-callback': () => {
        state.turnstileToken = '';
        clearTurnstileVerifyWatchdog();
        showTurnstileFallbackHint('Verifikasi keamanan habis waktu. Silakan muat ulang.', {
          clearMount: true,
          tone: 'error',
        });
      },
      'error-callback': (errorCode) => {
        state.turnstileToken = '';
        state.turnstileWidgetId = null;
        clearTurnstileVerifyWatchdog();
        const codeHint = errorCode ? ` (${errorCode})` : '';
        showTurnstileFallbackHint(`Verifikasi Cloudflare tidak dapat dimuat${codeHint}.`, {
          clearMount: true,
          tone: 'error',
        });
      },
    });
    state.turnstileWidgetId = widgetId ?? null;
    if (state.turnstileWidgetId != null) {
      turnstileVerifyWatchdog = setTimeout(() => {
        if (
          !state.turnstileToken &&
          !state.posUser &&
          !el('loginPage')?.classList.contains('hidden')
        ) {
          showTurnstileFallbackHint('Verifikasi berlangsung lama?', {
            clearMount: false,
            tone: 'muted',
          });
        }
      }, 15_000);
    }
    return state.turnstileWidgetId != null;
  } catch {
    state.turnstileWidgetId = null;
    clearTurnstileVerifyWatchdog();
    showTurnstileFallbackHint('Gagal menampilkan widget keamanan.');
    return false;
  }
}

function initLoginTurnstile() {
  clearTurnstileTimers();
  if (!state.turnstileEnabled || !state.turnstileSiteKey) {
    el('loginTurnstileContainer')?.classList.add('hidden');
    return;
  }
  ensureTurnstileScript();
  if (renderLoginTurnstileWidget()) return;

  let attempts = 0;
  turnstilePollTimer = setInterval(() => {
    attempts += 1;
    if (renderLoginTurnstileWidget() || attempts >= 75) {
      clearInterval(turnstilePollTimer);
      turnstilePollTimer = null;
      if (attempts >= 75 && state.turnstileWidgetId == null && (!window.turnstile || typeof window.turnstile.render !== 'function')) {
        showTurnstileFallbackHint('Koneksi ke widget keamanan lambat atau terblokir.');
      }
    }
  }, 200);
}

function resetLoginTurnstile() {
  state.turnstileToken = '';
  clearTurnstileTimers();
  hideTurnstileFeedback();
  if (!state.turnstileEnabled) return;
  const container = el('loginTurnstileContainer');
  const mount = container?.querySelector('#loginTurnstileMount');
  if (window.turnstile && state.turnstileWidgetId != null) {
    try {
      if (typeof window.turnstile.remove === 'function') {
        window.turnstile.remove(state.turnstileWidgetId);
      } else {
        window.turnstile.reset(state.turnstileWidgetId);
        return;
      }
    } catch {
      // Fall through to clean re-render below
    }
  }
  state.turnstileWidgetId = null;
  if (mount) mount.textContent = '';
  if (!state.posUser && !el('loginPage')?.classList.contains('hidden')) {
    initLoginTurnstile();
  }
}

function closeAllAppModals() {
  [
    'productModal',
    'userEditModal',
    'receiptModal',
    'stockModal',
    'printerModal',
    'txDetailModal',
    'pwaInstallModal',
    'qrisPaymentModal',
  ].forEach((mId) => el(mId)?.classList.add('hidden'));
}

async function resetToLoginScreen({
  skipBrandingReload = false,
  sessionExpiredNotice = false,
  preserveSavedToken = false,
} = {}) {
  const wasAuthenticated = state.authStatus === 'authenticated' || Boolean(state.posUser);
  stopQrisPaymentListeners();
  closeAllAppModals();
  clearTurnstileTimers();

  state.authStatus = 'unauthenticated';
  state.posUser = null;
  if (!preserveSavedToken) {
    state.posToken = null;
    clearSavedActiveTab();
  }
  state.activeTab = 'kasir';
  state.cart = [];
  state.products = [];
  state.laporan = null;
  state.stockLogs = [];
  state.isCheckingOut = false;
  state.activeCheckoutClientTxId = null;
  state.activeQrisIntent = null;
  state.qrisSettledHandled = false;
  state.editProductId = null;
  state.pendingProductImage = null;
  state.removeProductImage = false;
  state.pendingLogoImage = null;
  state.removeLogoImage = false;
  state.stockAdjustProduct = null;
  state.editStaffUser = null;
  state.currentReceiptTx = null;
  state.currentDetailTx = null;
  state.turnstileToken = '';

  if (el('loginUsername')) el('loginUsername').value = '';
  if (el('loginPassword')) {
    el('loginPassword').value = '';
    el('loginPassword').type = 'password';
  }
  if (el('btnTogglePass')) el('btnTogglePass').textContent = 'Lihat';
  if (el('btnCheckout')) {
    el('btnCheckout').disabled = false;
    el('btnCheckout').textContent = 'Bayar & Cetak';
  }
  if (el('btnLoginSubmit')) {
    el('btnLoginSubmit').disabled = false;
    el('btnLoginSubmit').textContent = 'Masuk Kasir';
  }
  if (el('diskon')) el('diskon').value = '0';
  if (el('bayar')) el('bayar').value = '';
  if (el('pelanggan')) el('pelanggan').value = '';

  renderCart();
  el('app').classList.add('hidden');
  el('mobileCartBar').classList.add('hidden');
  syncLoginModeForms();
  el('loginPage').classList.remove('hidden');

  if (!skipBrandingReload) {
    if (window.turnstile && state.turnstileWidgetId != null && typeof window.turnstile.remove === 'function') {
      try {
        window.turnstile.remove(state.turnstileWidgetId);
      } catch {
        // Ignore cleanup error
      }
      state.turnstileWidgetId = null;
    }
    await loadPublicStoreBranding();
  } else if (state.turnstileEnabled && state.turnstileSiteKey) {
    resetLoginTurnstile();
  }

  if (sessionExpiredNotice && wasAuthenticated && state.adminSetupStatus === 'exists') {
    const now = Date.now();
    if (now - lastSessionNoticeAt > 3000) {
      lastSessionNoticeAt = now;
      showToast('Sesi login telah berakhir. Silakan masuk kembali.', 'warning');
    }
  }
}

async function enterAuthenticatedApp(data, preferredTab = 'kasir') {
  const canonicalRole = isAdminUser(data) ? 'Admin' : 'Kasir';
  state.authStatus = 'authenticated';
  state.posUser = {
    id: data.id,
    username: data.username,
    displayName: data.displayName,
    role: canonicalRole,
  };
  if (data?.session?.access_token) {
    state.posToken = data.session.access_token;
  }
  state.storeSettings = data.storeSettings || {};
  state.turnstileToken = '';

  el('loginPassword').value = '';
  el('loginPage').classList.add('hidden');
  el('app').classList.remove('hidden');
  el('infoUser').textContent = data.displayName || data.username;
  el('infoRolePill').textContent = canonicalRole;
  el('infoRolePill').classList.toggle('kasir', canonicalRole !== 'Admin');
  el('namaKasir').textContent = `Kasir: ${data.username}`;

  const isAdmin = canonicalRole === 'Admin';
  el('tabProduk').classList.toggle('hidden', !isAdmin);
  el('tabPengaturan').classList.toggle('hidden', !isAdmin);
  el('tabLaporan').textContent = isAdmin ? '📊 Laporan Keuangan' : '📊 Laporan Shift';

  // Differentiate Admin vs Kasir Dashboard Banner & Report Subtabs
  const banner = el('roleWorkspaceBanner');
  if (banner) {
    banner.classList.remove('hidden');
    banner.classList.toggle('kasir-mode', !isAdmin);
    el('roleWorkspaceTitle').textContent = isAdmin ? '👑 Dashboard Admin' : '🧾 Dashboard Kasir';
    el('roleWorkspaceSub').textContent = isAdmin
      ? 'Akses lengkap: Kasir, Produk & Stok, Laporan Keuangan Toko, dan Pengaturan Akun & Toko.'
      : `Mode Kasir (${data.displayName || data.username}): Fokus transaksi penjualan & laporan keuangan shift Anda.`;
    const badge = el('roleWorkspaceBadge');
    badge.className = isAdmin ? 'status-chip chip-amber' : 'status-chip chip-green';
    badge.textContent = isAdmin ? '4 Modul Aktif' : '2 Modul Kasir';
  }

  // Kasir sees only own shift transactions & top products in Laporan
  el('subTabRekapKasir')?.classList.toggle('hidden', !isAdmin);
  el('subTabStokRendah')?.classList.toggle('hidden', !isAdmin);
  el('subTabTxList').textContent = isAdmin ? 'Riwayat Transaksi' : 'Riwayat Transaksi Saya';
  if (!isAdmin) {
    el('subTabTxList').classList.add('active');
    el('subTabRekapProduk').classList.remove('active');
    el('subTabRekapKasir').classList.remove('active');
    el('subTabStokRendah').classList.remove('active');
    el('tabelLaporan').classList.remove('hidden');
    el('tabelRekapProduk').classList.add('hidden');
    el('tabelRekapKasir').classList.add('hidden');
    el('tabelStokRendah').classList.add('hidden');
  }
  el('laporanScopeNote').textContent = isAdmin
    ? '📊 Menampilkan laporan keuangan seluruh transaksi toko & semua kasir.'
    : `🧾 Menampilkan laporan keuangan khusus shift akun kasir: ${data.displayName || data.username} (${data.username}).`;

  const canAccessTab =
    VALID_TABS.has(preferredTab) &&
    (isAdmin || (preferredTab !== 'produk' && preferredTab !== 'pengaturan'));
  const targetTab = canAccessTab ? preferredTab : 'kasir';

  applyStoreBranding();
  refreshCustomerDisplayPairing().catch(() => {});
  await Promise.all([
    loadProduk(isAdmin),
    targetTab === 'laporan' ? loadLaporan() : Promise.resolve(),
  ]);

  gantiTab(targetTab, {
    skipProdukFetch: true,
    skipLaporanFetch: targetTab === 'laporan',
  });
}

async function restoreSession(skipBrandingReload = false) {
  state.authStatus = 'loading';
  state.isRestoringSession = true;
  try {
    setLoading(true);
    if (!supabaseClient) {
      await loadPublicStoreBranding({ deferTurnstile: true });
    }
    const tokenRes = await getFreshAccessToken();
    if (!tokenRes.token) {
      resetToLoginScreen({ skipBrandingReload });
      return false;
    }

    let sessionResult = await refreshActiveSession();
    if (sessionResult.status === 'error') {
      await new Promise((r) => setTimeout(r, 500));
      sessionResult = await refreshActiveSession();
    }
    if (sessionResult.status === 'authenticated') {
      const savedTab = getSavedActiveTab();
      await enterAuthenticatedApp(sessionResult.data, savedTab);
      return true;
    }
    if (sessionResult.status === 'error') {
      resetToLoginScreen({ skipBrandingReload, preserveSavedToken: true });
      showToast('Gagal memeriksa sesi karena gangguan koneksi/server. Muat ulang halaman bila koneksi sudah stabil.', 'warning', 5000);
      return false;
    }
    await supabaseClient?.auth.signOut({ scope: 'local' }).catch(() => {});
    resetToLoginScreen({ skipBrandingReload });
    return false;
  } catch {
    resetToLoginScreen({ skipBrandingReload, preserveSavedToken: true });
    return false;
  } finally {
    state.isRestoringSession = false;
    setLoading(false);
  }
}

// --- LOGIN / LOGOUT ---
async function handlePosLogin(e) {
  e.preventDefault();
  const username = el('loginUsername').value.trim();
  const password = el('loginPassword').value;
  if (!username || !password) {
    showToast('Username dan password wajib diisi.', 'warning');
    return;
  }

  const hiddenInput = el('loginPage')?.querySelector('input[name="cf-turnstile-response"]');
  const turnstileToken = state.turnstileToken || hiddenInput?.value || '';
  if (state.turnstileEnabled && !turnstileToken) {
    showToast('Silakan selesaikan verifikasi keamanan terlebih dahulu.', 'warning');
    return;
  }

  const btn = el('btnLoginSubmit');
  btn.disabled = true;
  btn.textContent = 'Memeriksa...';
  state.isHandlingLoginTransition = true;
  try {
    setLoading(true);
    if (!supabaseClient) {
      await loadPublicStoreBranding({ deferTurnstile: true });
    }
    const data = await apiFetch('/api/login', {
      method: 'POST',
      body: JSON.stringify({
        username,
        password,
        'cf-turnstile-response': turnstileToken,
      }),
    });
    if (supabaseClient && data?.session?.access_token && data?.session?.refresh_token) {
      await supabaseClient.auth.setSession({
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
      });
    }
    el('loginUsername').value = '';
    el('loginPassword').value = '';
    await enterAuthenticatedApp(data, 'kasir');
    showToast(`Selamat datang, ${data.displayName || data.username}!`, 'success');
  } catch (err) {
    resetLoginTurnstile();
    showToast(err.message, 'error');
  } finally {
    state.isHandlingLoginTransition = false;
    btn.disabled = false;
    btn.textContent = 'Masuk Kasir';
    setLoading(false);
  }
}

async function handleAdminSetup(e) {
  e.preventDefault();
  const username = el('setupUsername').value.trim();
  const displayName = el('setupDisplayName').value.trim();
  const password = el('setupPassword').value;
  const confirm = el('setupConfirmPassword').value;

  if (!username || !displayName || password.length < 6) {
    showToast('Isi username, nama lengkap, dan password (minimal 6 karakter).', 'warning');
    return;
  }
  if (password !== confirm) {
    showToast('Konfirmasi password tidak cocok.', 'error');
    return;
  }

  const hiddenInput = el('loginPage')?.querySelector('input[name="cf-turnstile-response"]');
  const turnstileToken = state.turnstileToken || hiddenInput?.value || '';
  if (state.turnstileEnabled && !turnstileToken) {
    showToast('Silakan selesaikan verifikasi keamanan terlebih dahulu.', 'warning');
    return;
  }

  const btn = el('btnAdminSetupSubmit');
  btn.disabled = true;
  state.isHandlingLoginTransition = true;
  try {
    setLoading(true);
    if (!supabaseClient) {
      await loadPublicStoreBranding({ deferTurnstile: true });
    }
    const data = await apiFetch('/api/setup-admin', {
      method: 'POST',
      body: JSON.stringify({
        username,
        displayName,
        password,
        'cf-turnstile-response': turnstileToken,
      }),
    });
    if (supabaseClient && data?.session?.access_token && data?.session?.refresh_token) {
      await supabaseClient.auth.setSession({
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
      });
    }
    state.adminSetupStatus = 'exists';
    state.needsAdminSetup = false;
    syncLoginModeForms();
    el('adminSetupForm').reset();
    await enterAuthenticatedApp(data, 'kasir');
    showToast(`Akun Admin "${data.username}" berhasil dibuat & siap digunakan!`, 'success');
  } catch (err) {
    resetLoginTurnstile();
    showToast(err.message, 'error');
  } finally {
    state.isHandlingLoginTransition = false;
    btn.disabled = false;
    setLoading(false);
  }
}

async function logoutPos() {
  const ok = await showConfirm({
    title: 'Keluar dari Sesi Kasir?',
    message: 'Sesi kasir akan ditutup dan keranjang yang belum dibayar akan dikosongkan.',
    confirmText: 'Ya, Logout',
  });
  if (!ok) return;
  stopQrisPaymentListeners();
  state.isManualLoggingOut = true;
  try {
    await apiFetch('/api/logout', { method: 'POST' });
  } catch {
    // Tetap bersihkan sesi client meskipun server tidak merespon
  }
  try {
    await supabaseClient?.auth.signOut({ scope: 'local' });
  } catch {
    // Ignore local signOut errors
  }
  resetToLoginScreen();
  state.isManualLoggingOut = false;
  showToast('Anda telah keluar dari sesi kasir.', 'info');
}

// --- NAVIGATION (FULL-WIDTH ADMIN WORKSPACE WHEN NOT ON KASIR) ---
function gantiTab(tab, { skipProdukFetch = false, skipLaporanFetch = false } = {}) {
  if (state.authStatus !== 'authenticated') return;
  if ((tab === 'produk' || tab === 'pengaturan') && !isAdminUser()) {
    showToast('Akses ditolak: fitur ini khusus Admin.', 'error');
    return;
  }
  state.activeTab = tab;
  saveActiveTab(tab);
  const map = {
    kasir: ['tabKasir', 'panelKasir'],
    produk: ['tabProduk', 'panelProduk'],
    laporan: ['tabLaporan', 'panelLaporan'],
    pengaturan: ['tabPengaturan', 'panelPengaturan'],
  };
  for (const [k, [tId, pId]] of Object.entries(map)) {
    el(tId).classList.toggle('active', k === tab);
    el(pId).classList.toggle('hidden', k !== tab);
  }

  const isKasirTab = tab === 'kasir';
  el('cartSection').classList.toggle('hidden', !isKasirTab);
  el('mainWrap').classList.toggle('full-width', !isKasirTab);
  renderCart();

  if (tab === 'produk') {
    if (!skipProdukFetch) loadProduk(true);
    loadStockLogs();
  } else if (tab === 'laporan') {
    if (!skipLaporanFetch) loadLaporan();
  } else if (tab === 'pengaturan') {
    populateSettingsForm();
    loadUsers();
    loadDanaNotifications();
  }
}

function syncCategoryFilterOptions() {
  const baseCats = ['Fried Chicken', 'Ayam Geprek', 'Paket Hemat', 'Minuman', 'Pelengkap'];
  const allCats = [...baseCats];
  for (const p of state.products) {
    const k = String(p.kategori || '').trim();
    if (k && !allCats.includes(k)) allCats.push(k);
  }
  for (const selId of ['kategori', 'filterAdminKat']) {
    const sel = el(selId);
    if (!sel) continue;
    const prev = sel.value || 'Semua';
    sel.textContent = '';
    const optAll = document.createElement('option');
    optAll.value = 'Semua';
    optAll.textContent = 'Semua Kategori';
    sel.appendChild(optAll);
    for (const c of allCats) {
      const opt = document.createElement('option');
      opt.value = c;
      opt.textContent = c;
      sel.appendChild(opt);
    }
    sel.value = allCats.includes(prev) ? prev : 'Semua';
  }
}

function reconcileCartWithProducts() {
  if (state.cart.length === 0) return;
  const byId = new Map(state.products.map((p) => [p.id, p]));
  const nextCart = [];
  let changed = false;
  for (const item of state.cart) {
    const prod = byId.get(item.id);
    if (!prod || prod.aktif === false || prod.stok <= 0) {
      changed = true;
      continue;
    }
    const clampedQty = Math.min(item.qty, prod.stok);
    if (clampedQty !== item.qty || item.harga !== prod.harga || item.nama !== prod.nama) {
      changed = true;
    }
    nextCart.push({
      id: prod.id,
      nama: prod.nama,
      harga: prod.harga,
      qty: clampedQty,
    });
  }
  if (changed) {
    state.cart = nextCart;
    state.activeCheckoutClientTxId = null;
    renderCart();
  }
}

// --- PRODUCTS & KASIR GRID ---
async function loadProduk(forceAll = false) {
  if (state.authStatus !== 'authenticated') return;
  try {
    setLoading(true);
    const admin = isAdminUser();
    const activeOnly = !forceAll && !admin ? '?activeOnly=1' : '';
    const items = await apiFetch(`/api/produk${activeOnly}`);
    state.products = Array.isArray(items) ? items : [];
    syncCategoryFilterOptions();
    reconcileCartWithProducts();
    renderKasirGrid();
    if (admin) {
      renderInventoryStats();
      renderAdminProductsTable();
      populateStockFilterOptions();
      renderLowStockBanner();
    }
    const uncachedAssetIds = [
      ...new Set(state.products.map((p) => p.imageAssetId).filter((id) => id && !state.mediaCache.has(id))),
    ];
    if (uncachedAssetIds.length > 0) {
      // Load product thumbnails asynchronously so the POS grid & splash screen render immediately
      Promise.all(uncachedAssetIds.map((id) => loadMediaAsset(id)))
        .then((results) => {
          if (results.some(Boolean) && state.authStatus === 'authenticated') {
            renderKasirGrid();
            if (admin) renderAdminProductsTable();
          }
        })
        .catch(() => {});
    }
  } catch (err) {
    if (!err?.authRedirected && state.authStatus === 'authenticated') {
      showToast(err.message, 'error');
    }
  } finally {
    setLoading(false);
  }
}

function renderInventoryStats() {
  const total = state.products.length;
  const active = state.products.filter((p) => p.aktif !== false).length;
  const low = state.products.filter((p) => p.stok > 0 && p.stok <= (p.minStok ?? 5)).length;
  const out = state.products.filter((p) => p.stok <= 0).length;
  el('invTotalMenu').textContent = String(total);
  el('invActiveMenu').textContent = String(active);
  el('invLowStock').textContent = String(low);
  el('invOutStock').textContent = String(out);
}

function renderKasirGrid() {
  const container = el('listProduk');
  container.textContent = '';

  const q = el('cari').value.trim().toLowerCase();
  const kat = el('kategori').value;

  const visible = state.products.filter(
    (p) =>
      p.aktif !== false &&
      (p.nama || '').toLowerCase().includes(q) &&
      (kat === 'Semua' || p.kategori === kat)
  );

  if (visible.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.style.gridColumn = '1 / -1';
    empty.textContent = q || kat !== 'Semua'
      ? 'Tidak ada menu yang sesuai dengan pencarian/kategori.'
      : 'Belum ada menu aktif yang tersedia.';
    container.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const p of visible) {
    const card = document.createElement('div');
    const isOut = p.stok <= 0;
    const isLow = !isOut && p.stok <= (p.minStok ?? 5);
    card.className = 'product' + (isOut ? ' out-of-stock' : '');

    const badge = document.createElement('span');
    badge.className = isOut ? 'badge' : isLow ? 'badge warn' : 'badge ok';
    badge.textContent = isOut ? 'HABIS' : isLow ? `Menipis: ${p.stok}` : `Stok: ${p.stok}`;
    card.appendChild(badge);

    const cachedUrl = p.imageAssetId ? safeImageDataUrl(state.mediaCache.get(p.imageAssetId)) : '';
    if (cachedUrl) {
      const img = document.createElement('img');
      img.className = 'product-thumb';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.src = cachedUrl;
      img.alt = p.nama;
      card.appendChild(img);
    } else {
      const emoji = document.createElement('div');
      emoji.className = 'emoji';
      emoji.textContent = emojiFor(p.nama);
      card.appendChild(emoji);
    }

    const title = document.createElement('b');
    title.textContent = p.nama;
    card.appendChild(title);

    const cat = document.createElement('small');
    cat.style.color = '#6B7280';
    cat.textContent = p.kategori;
    card.appendChild(cat);

    const price = document.createElement('b');
    price.style.color = 'var(--red)';
    price.style.marginTop = '4px';
    price.textContent = rupiah(p.harga);
    card.appendChild(price);

    card.addEventListener('click', () => addToCart(p.id));
    frag.appendChild(card);
  }
  container.appendChild(frag);
}

function renderLowStockBanner() {
  const banner = el('lowStockBanner');
  banner.textContent = '';
  const low = state.products.filter((p) => p.aktif !== false && p.stok <= (p.minStok ?? 5));
  if (low.length === 0) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');
  const txt = document.createElement('span');
  txt.textContent = `⚠️ ${low.length} produk stok menipis/habis: ${low
    .slice(0, 4)
    .map((p) => `${p.nama} (${p.stok})`)
    .join(', ')}${low.length > 4 ? ', ...' : ''}`;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-yellow btn-sm';
  btn.textContent = `Restok ${low[0].nama}`;
  btn.addEventListener('click', () => openStockModal(low[0]));
  banner.append(txt, btn);
}

// --- CART & CHECKOUT ---
function addToCart(productId) {
  const p = state.products.find((x) => x.id === productId);
  if (!p) return;
  if (!p.aktif) {
    showToast('Produk sedang nonaktif.', 'warning');
    return;
  }
  if (p.stok <= 0) {
    showToast(`Stok "${p.nama}" habis!`, 'error');
    return;
  }
  const existing = state.cart.find((c) => c.id === productId);
  if (existing) {
    if (existing.qty >= p.stok) {
      showToast(`Maksimal stok tersedia untuk "${p.nama}" adalah ${p.stok}.`, 'warning');
      return;
    }
    existing.qty += 1;
  } else {
    state.cart.push({ id: p.id, nama: p.nama, harga: p.harga, qty: 1 });
  }
  state.activeCheckoutClientTxId = null;
  renderCart();
}

function updateCartQty(idx, delta) {
  const item = state.cart[idx];
  if (!item) return;
  const prod = state.products.find((p) => p.id === item.id);
  const nextQty = item.qty + delta;
  if (nextQty <= 0) {
    state.cart.splice(idx, 1);
  } else if (prod && nextQty > prod.stok) {
    showToast(`Stok "${item.nama}" tersisa ${prod.stok}.`, 'warning');
    return;
  } else {
    item.qty = nextQty;
  }
  state.activeCheckoutClientTxId = null;
  renderCart();
}

function removeCartItem(idx) {
  state.cart.splice(idx, 1);
  state.activeCheckoutClientTxId = null;
  renderCart();
}

function getCartTotals() {
  const subtotal = state.cart.reduce((sum, c) => sum + c.harga * c.qty, 0);
  const rawDiskon = Math.max(0, Math.round(Number(el('diskon').value) || 0));
  const diskon = Math.min(rawDiskon, subtotal);
  const total = Math.max(0, subtotal - diskon);
  const metode = el('metode').value;
  const rawBayar = Math.max(0, Math.round(Number(el('bayar').value) || 0));
  const bayar = metode === 'Tunai' ? rawBayar : Math.max(rawBayar, total);
  const kembalian = Math.max(0, bayar - total);
  return { subtotal, rawDiskon, diskon, total, metode, rawBayar, bayar, kembalian };
}

function sanitizeDisplayChannelInput(raw) {
  const clean = String(raw || '').trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(clean) ? clean : 'main';
}

function getSavedDisplayChannel() {
  try {
    return sanitizeDisplayChannelInput(window.localStorage?.getItem('sellal_display_channel') || 'main');
  } catch {
    return 'main';
  }
}

function saveDisplayChannel(channel) {
  try {
    window.localStorage?.setItem('sellal_display_channel', channel);
  } catch {
    // Ignore storage restriction
  }
}

function syncCustomerDisplayModalUi() {
  const channel = sanitizeDisplayChannelInput(state.displayChannel || 'main');
  const path =
    state.displayPath ||
    (state.displayToken
      ? `/customer-display?channel=${encodeURIComponent(channel)}&token=${encodeURIComponent(state.displayToken)}`
      : `/customer-display?channel=${encodeURIComponent(channel)}`);
  const fullUrl = `${window.location.origin}${path}`;

  const chInput = el('cdChannelInput');
  if (chInput && document.activeElement !== chInput) {
    chInput.value = channel;
  }
  if (el('cdShareUrlInput')) {
    el('cdShareUrlInput').value = fullUrl;
  }
  const openTabLink = el('btnOpenCustomerDisplayTab');
  if (openTabLink) {
    openTabLink.href = path;
  }
  const badge = el('cdLiveCountBadge');
  if (badge) {
    const count = Number(state.displayConnectedCount) || 0;
    badge.className = count > 0 ? 'status-chip chip-green' : 'status-chip chip-amber';
    badge.textContent = count > 0 ? `${count} Layar Terhubung` : '0 Layar Terhubung';
  }
  const presBtn = el('btnLaunchSecondScreen');
  if (presBtn) {
    presBtn.classList.toggle('hidden', typeof window.PresentationRequest !== 'function');
  }
}

async function refreshCustomerDisplayPairing() {
  const channel = sanitizeDisplayChannelInput(state.displayChannel || 'main');
  state.displayChannel = channel;
  const data = await apiFetch(`/api/customer-display/pairing?channel=${encodeURIComponent(channel)}`);
  state.displayChannel = data.channel || channel;
  state.displayToken = data.displayToken || '';
  state.displayPath = data.displayPath || '';
  state.displayConnectedCount = Number(data.connectedDisplays) || 0;
  syncCustomerDisplayModalUi();
  return data;
}

const syncCartToCustomerDisplay = debounce(async () => {
  if (state.authStatus !== 'authenticated') return;
  try {
    const t = getCartTotals();
    const res = await apiFetch('/api/customer-display/mirror', {
      method: 'POST',
      body: JSON.stringify({
        channel: sanitizeDisplayChannelInput(state.displayChannel || 'main'),
        clientTxId: state.activeCheckoutClientTxId || '',
        diskon: t.diskon,
        items: state.cart.map((c) => ({ id: c.id, qty: c.qty })),
      }),
    });
    if (res && typeof res.connectedDisplays === 'number') {
      state.displayConnectedCount = res.connectedDisplays;
      syncCustomerDisplayModalUi();
    }
  } catch {
    // Non-blocking background sync to customer display
  }
}, 80);

function renderCart() {
  const container = el('keranjang');
  container.textContent = '';

  if (state.cart.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.style.padding = '16px';
    empty.textContent = 'Keranjang kosong. Klik menu untuk menambahkan pesanan.';
    container.appendChild(empty);
  } else {
    state.cart.forEach((c, idx) => {
      const row = document.createElement('div');
      row.className = 'cart-item';

      const info = document.createElement('div');
      info.style.minWidth = '0';
      const title = document.createElement('b');
      title.style.fontSize = '13.5px';
      title.textContent = `${emojiFor(c.nama)} ${c.nama}`;
      const sub = document.createElement('div');
      sub.style.fontSize = '12px';
      sub.style.color = '#6B7280';
      sub.textContent = `${rupiah(c.harga)} x ${c.qty}`;
      info.append(title, sub);

      const controls = document.createElement('div');
      controls.className = 'qty';

      const btnMinus = document.createElement('button');
      btnMinus.type = 'button';
      btnMinus.textContent = '-';
      btnMinus.addEventListener('click', () => updateCartQty(idx, -1));

      const qtyVal = document.createElement('b');
      qtyVal.textContent = String(c.qty);
      qtyVal.style.minWidth = '18px';
      qtyVal.style.textAlign = 'center';

      const btnPlus = document.createElement('button');
      btnPlus.type = 'button';
      btnPlus.textContent = '+';
      btnPlus.addEventListener('click', () => updateCartQty(idx, 1));

      const lineTotal = document.createElement('b');
      lineTotal.style.minWidth = '68px';
      lineTotal.style.textAlign = 'right';
      lineTotal.style.fontSize = '12.5px';
      lineTotal.textContent = rupiah(c.harga * c.qty);

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.textContent = '🗑️';
      btnDel.title = 'Hapus item';
      btnDel.addEventListener('click', () => removeCartItem(idx));

      controls.append(btnMinus, qtyVal, btnPlus, lineTotal, btnDel);
      row.append(info, controls);
      container.appendChild(row);
    });
  }

  const t = getCartTotals();
  el('subtotal').textContent = rupiah(t.subtotal);
  el('total').textContent = rupiah(t.total);
  el('kembalian').textContent = rupiah(t.kembalian);

  const errEl = el('checkoutValidationMsg');
  let errText = '';
  if (t.rawDiskon > t.subtotal) {
    errText = 'Diskon tidak boleh melebihi subtotal.';
  } else if (state.cart.length > 0 && t.metode === 'Tunai' && t.rawBayar > 0 && t.rawBayar < t.total) {
    errText = `Uang dibayar kurang ${rupiah(t.total - t.rawBayar)}.`;
  }
  errEl.textContent = errText;
  errEl.classList.toggle('hidden', !errText);

  const totalCount = state.cart.reduce((s, c) => s + c.qty, 0);
  el('mobileCartCount').textContent = String(totalCount);
  el('mobileCartTotal').textContent = rupiah(t.total);
  el('mobileCartBar').classList.toggle(
    'hidden',
    totalCount === 0 || el('app').classList.contains('hidden') || state.activeTab !== 'kasir'
  );
  if (state.authStatus === 'authenticated') {
    syncCartToCustomerDisplay();
  }
}

async function cancelCart() {
  if (state.cart.length === 0) return;
  const ok = await showConfirm({
    title: 'Kosongkan Keranjang?',
    message: 'Semua item di keranjang akan dihapus.',
    confirmText: 'Kosongkan',
    danger: true,
  });
  if (!ok) return;
  resetCartFields();
}

function resetCartFields() {
  state.cart = [];
  state.activeCheckoutClientTxId = null;
  el('diskon').value = '0';
  el('bayar').value = '';
  el('pelanggan').value = '';
  renderCart();
}

async function processCheckout() {
  if (state.isCheckingOut) return;
  if (state.cart.length === 0) {
    showToast('Keranjang masih kosong!', 'warning');
    return;
  }
  const t = getCartTotals();
  if (t.rawDiskon > t.subtotal) {
    showToast('Diskon tidak boleh melebihi subtotal belanja.', 'error');
    return;
  }
  if (t.metode === 'Tunai' && t.rawBayar < t.total) {
    showToast('Nominal uang dibayar kurang dari total pembayaran.', 'error');
    el('bayar').focus();
    return;
  }

  if (!state.activeCheckoutClientTxId) {
    state.activeCheckoutClientTxId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  if (t.metode === 'QRIS' && t.total > 0) {
    await openQrisCheckoutModal(t);
    return;
  }

  state.isCheckingOut = true;
  const btn = el('btnCheckout');
  btn.disabled = true;
  btn.textContent = 'Menyimpan...';
  setLoading(true);

  try {
    const res = await apiFetch('/api/checkout', {
      method: 'POST',
      body: JSON.stringify({
        clientTxId: state.activeCheckoutClientTxId,
        pelanggan: el('pelanggan').value.trim() || '-',
        metode: t.metode,
        diskon: t.diskon,
        bayar: t.bayar,
        displayChannel: sanitizeDisplayChannelInput(state.displayChannel || 'main'),
        items: state.cart.map((c) => ({ id: c.id, qty: c.qty })),
      }),
    });

    const tx = res.transaction;
    showToast(`Transaksi ${tx.txNumber} berhasil disimpan!`, 'success');
    resetCartFields();
    loadProduk(isAdminUser());
    loadLaporan();
    await openReceiptModal(tx, true);
  } catch (err) {
    if (!err?.authRedirected) {
      showToast(err.message, 'error');
    }
  } finally {
    state.isCheckingOut = false;
    btn.disabled = false;
    btn.textContent = 'Bayar & Cetak';
    setLoading(false);
  }
}

function playPaymentSuccessChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const notes = [587.33, 880, 1174.66];
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, ctx.currentTime + idx * 0.09);
      gain.gain.setValueAtTime(0.001, ctx.currentTime + idx * 0.09);
      gain.gain.exponentialRampToValueAtTime(0.16, ctx.currentTime + idx * 0.09 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + idx * 0.09 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + idx * 0.09);
      osc.stop(ctx.currentTime + idx * 0.09 + 0.3);
    });
  } catch {
    // Abaikan jika browser memblokir AudioContext
  }
}

function stopQrisPaymentListeners() {
  if (state.qrisEventSource) {
    try {
      state.qrisEventSource.close();
    } catch {
      // Ignore close error
    }
    state.qrisEventSource = null;
  }
  if (state.qrisPollTimer) {
    clearInterval(state.qrisPollTimer);
    state.qrisPollTimer = null;
  }
}

async function handleQrisPaidCompletion(intent, transaction) {
  if (state.qrisSettledHandled || !transaction) return;
  state.qrisSettledHandled = true;
  stopQrisPaymentListeners();

  const statusBox = el('qrisModalStatusBox');
  const statusText = el('qrisModalStatusText');
  if (statusBox) statusBox.classList.add('paid');
  if (statusText) {
    const src =
      intent?.danaNotification?.summaryText
        ? `✅ Pembayaran QRIS DANA Lunas! (${intent.danaNotification.summaryText})`
        : '✅ Pembayaran QRIS Lunas & Transaksi Tercatat!';
    statusText.textContent = src;
  }

  playPaymentSuccessChime();
  showToast(`Pembayaran QRIS ${rupiah(transaction.total)} LUNAS (${transaction.txNumber})!`, 'success', 5000);

  resetCartFields();
  loadProduk(isAdminUser());
  loadLaporan();
  if (isAdminUser()) loadDanaNotifications();

  setTimeout(async () => {
    el('qrisPaymentModal')?.classList.add('hidden');
    state.activeQrisIntent = null;
    await openReceiptModal(transaction, true);
  }, 450);
}

async function openQrisCheckoutModal(cartTotals) {
  stopQrisPaymentListeners();
  state.qrisSettledHandled = false;
  setLoading(true);
  const btn = el('btnCheckout');
  btn.disabled = true;
  btn.textContent = 'Membuat QRIS...';

  try {
    const res = await apiFetch('/api/qris/intent', {
      method: 'POST',
      body: JSON.stringify({
        clientTxId: state.activeCheckoutClientTxId,
        pelanggan: el('pelanggan').value.trim() || '-',
        diskon: cartTotals.diskon,
        displayChannel: sanitizeDisplayChannelInput(state.displayChannel || 'main'),
        items: state.cart.map((c) => ({ id: c.id, qty: c.qty })),
      }),
    });

    if (res.alreadyPaid && res.transaction) {
      await handleQrisPaidCompletion(res.intent, res.transaction);
      return;
    }

    const intent = res.intent;
    state.activeQrisIntent = intent;

    el('qrisModalAmount').textContent = rupiah(intent.amount);
    el('qrisModalMerchant').textContent = `${intent.merchantName || 'MERCHANT'} • ${intent.merchantCity || 'ID'}`;
    if (res.qrDataUrl) el('qrisModalQrImg').src = res.qrDataUrl;

    const modeBadge = el('qrisModalModeBadge');
    if (modeBadge) {
      modeBadge.className = intent.isSandboxTemplate ? 'status-chip chip-amber' : 'status-chip chip-green';
      modeBadge.textContent = intent.isSandboxTemplate ? 'Mode Sandbox QRIS' : 'QRIS Toko Live';
    }

    const statusBox = el('qrisModalStatusBox');
    statusBox?.classList.remove('paid');
    el('qrisModalStatusText').textContent = 'Menunggu notifikasi Pembayaran Masuk dari aplikasi DANA...';
    const checkNoteEl = el('qrisWebhookCheckNote');
    if (checkNoteEl) {
      checkNoteEl.textContent = 'Klik Refresh untuk mengecek ulang notifikasi webhook DANA secara langsung.';
    }

    el('qrisPaymentModal').classList.remove('hidden');

    // Mulai SSE real-time listener + fallback polling 1.5 detik
    if (typeof EventSource !== 'undefined') {
      const fresh = await getFreshAccessToken();
      const sseToken = fresh.token || state.posToken || '';
      const tokenParam = sseToken ? `?token=${encodeURIComponent(sseToken)}` : '';
      const es = new EventSource(`/api/qris/stream/${encodeURIComponent(intent.id)}${tokenParam}`, {
        withCredentials: true,
      });
      state.qrisEventSource = es;
      es.addEventListener('paid', (ev) => {
        try {
          const payload = JSON.parse(ev.data || '{}');
          if (payload?.transaction) {
            handleQrisPaidCompletion(payload.intent, payload.transaction);
          }
        } catch {
          // Abaikan parse error
        }
      });
    }

    state.qrisPollTimer = setInterval(async () => {
      if (!state.activeQrisIntent || state.qrisSettledHandled) return;
      try {
        const poll = await apiFetch(`/api/qris/intent/${encodeURIComponent(state.activeQrisIntent.id)}`);
        if (poll?.intent?.status === 'paid' && poll?.transaction) {
          await handleQrisPaidCompletion(poll.intent, poll.transaction);
        }
      } catch {
        // Poll ulang pada siklus berikutnya
      }
    }, 1500);
  } catch (err) {
    showToast(err.message || 'Gagal menyiapkan QRIS dinamis.', 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Bayar & Cetak';
    setLoading(false);
  }
}

async function cancelActiveQrisModal() {
  const intent = state.activeQrisIntent;
  stopQrisPaymentListeners();
  el('qrisPaymentModal')?.classList.add('hidden');
  state.activeQrisIntent = null;
  if (intent?.id && !state.qrisSettledHandled) {
    try {
      await apiFetch('/api/qris/cancel', {
        method: 'POST',
        body: JSON.stringify({ intentId: intent.id }),
      });
    } catch {
      // Abaikan error pembatalan non-kritis
    }
  }
}

async function refreshAndCheckQrisWebhook() {
  if (!state.activeQrisIntent || state.qrisSettledHandled) return;
  const btn = el('btnQrisRefreshCheck');
  const noteEl = el('qrisWebhookCheckNote');
  const originalLabel = btn?.textContent || '🔄 Refresh & Cek Webhook';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '🔄 Mengecek Webhook...';
  }
  if (noteEl) {
    noteEl.textContent = 'Sedang memeriksa notifikasi webhook DANA terbaru di server...';
  }
  try {
    setLoading(true);
    const res = await apiFetch('/api/qris/check-webhook', {
      method: 'POST',
      body: JSON.stringify({ intentId: state.activeQrisIntent.id }),
    });
    const checkedTime = formatTimeOnlyId(res.checkedAtIso || new Date().toISOString());

    if (res.paid && res.transaction) {
      if (noteEl) {
        noteEl.textContent = `Terverifikasi lunas pada ${checkedTime} WIB. Membuka struk...`;
      }
      await handleQrisPaidCompletion(res.intent, res.transaction);
      return;
    }

    const expectedAmount = Number(res.intent?.amount || state.activeQrisIntent?.amount || 0);
    const latest = res.latestNotification;
    let detailMsg = `Dicek pukul ${checkedTime} WIB — belum ada notifikasi DANA ${rupiah(expectedAmount)} yang masuk.`;
    if (latest && latest.amount && Number(latest.amount) !== expectedAmount) {
      detailMsg = `Dicek pukul ${checkedTime} WIB — notif terakhir ${rupiah(latest.amount)} (${latest.status || 'unmatched'}), belum cocok dengan ${rupiah(expectedAmount)}.`;
    }
    if (noteEl) {
      noteEl.textContent = detailMsg;
    }
    showToast(`Webhook dicek (${checkedTime} WIB): belum ada pembayaran masuk.`, 'info');
  } catch (err) {
    if (noteEl) {
      noteEl.textContent = err.message || 'Gagal memeriksa status webhook.';
    }
    showToast(err.message || 'Gagal mengecek webhook DANA.', 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = originalLabel;
    }
    setLoading(false);
  }
}

async function confirmManualQrisPayment() {
  if (!state.activeQrisIntent) return;
  const btn = el('btnQrisManualConfirm');
  btn.disabled = true;
  try {
    setLoading(true);
    const res = await apiFetch('/api/qris/confirm-manual', {
      method: 'POST',
      body: JSON.stringify({ intentId: state.activeQrisIntent.id }),
    });
    if (res.transaction) {
      await handleQrisPaidCompletion(res.intent, res.transaction);
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    setLoading(false);
  }
}

// --- RECEIPT PREVIEW & PRINTING ---
async function openReceiptModal(tx, autoAttemptBluetooth = false) {
  state.currentReceiptTx = tx;
  const stage = el('receiptPreviewStage');
  stage.textContent = '';
  stage.appendChild(renderReceiptElement(tx, state.storeSettings, state.logoDataUrl));

  const statusBanner = el('receiptPrintStatusBanner');
  statusBanner.classList.add('hidden');
  el('receiptModal').classList.remove('hidden');

  if (autoAttemptBluetooth && printerService.getStatus().connected) {
    await triggerBluetoothPrint();
  }
}

async function triggerBluetoothPrint() {
  if (!state.currentReceiptTx) return;
  const statusBanner = el('receiptPrintStatusBanner');
  const btnBle = el('btnModalPrintBle');

  if (!printerService.getStatus().connected) {
    statusBanner.className = 'alert-banner info';
    statusBanner.textContent = 'Printer Bluetooth belum terhubung. Gunakan Print Browser atau hubungkan printer di Pengaturan Toko.';
    statusBanner.classList.remove('hidden');
    return;
  }

  btnBle.disabled = true;
  btnBle.textContent = 'Mengirim ke Printer...';
  try {
    await printerService.printReceipt(
      state.currentReceiptTx,
      state.storeSettings,
      state.logoDataUrl
    );
    statusBanner.className = 'alert-banner info';
    statusBanner.textContent = '✅ Struk berhasil dikirim ke printer thermal Bluetooth.';
    statusBanner.classList.remove('hidden');
    showToast('Struk berhasil dicetak via Bluetooth.', 'success');
  } catch (err) {
    statusBanner.className = 'alert-banner danger';
    statusBanner.textContent = `⚠️ Gagal mencetak ke Bluetooth (${err.message}). Transaksi tetap tersimpan aman — silakan cetak ulang atau gunakan Print Browser.`;
    statusBanner.classList.remove('hidden');
    showToast(`Printer gagal mencetak: ${err.message}`, 'error');
  } finally {
    btnBle.disabled = false;
    btnBle.textContent = 'Cetak Bluetooth';
  }
}

function triggerBrowserPrint() {
  if (!state.currentReceiptTx) return;
  const root = el('printRoot');
  root.textContent = '';
  root.appendChild(
    renderReceiptElement(state.currentReceiptTx, state.storeSettings, state.logoDataUrl)
  );
  window.print();
}

// --- ADMIN PRODUCT & STOCK MANAGEMENT ---
function renderAdminProductsTable() {
  const container = el('tabelProduk');
  container.textContent = '';
  const q = el('cariAdminProduk').value.trim().toLowerCase();
  const kat = el('filterAdminKat').value;
  const list = state.products.filter(
    (p) => (p.nama || '').toLowerCase().includes(q) && (kat === 'Semua' || p.kategori === kat)
  );

  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Belum ada produk yang sesuai filter.';
    container.appendChild(empty);
    return;
  }

  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  ['Menu', 'Kategori', 'Harga', 'Stok', 'Status', 'Aksi'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const p of list) {
    const tr = document.createElement('tr');

    const tdMenu = document.createElement('td');
    const wrap = document.createElement('div');
    wrap.className = 'flex';
    const url = p.imageAssetId ? safeImageDataUrl(state.mediaCache.get(p.imageAssetId)) : '';
    if (url) {
      const img = document.createElement('img');
      img.className = 'tbl-thumb';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.src = url;
      img.alt = p.nama;
      wrap.appendChild(img);
    } else {
      const iconBox = document.createElement('span');
      iconBox.className = 'tbl-emoji';
      iconBox.textContent = emojiFor(p.nama);
      wrap.appendChild(iconBox);
    }
    const textDiv = document.createElement('div');
    const bName = document.createElement('b');
    bName.textContent = p.nama;
    textDiv.appendChild(bName);
    if (p.deskripsi) {
      const desc = document.createElement('small');
      desc.style.display = 'block';
      desc.style.color = '#6B7280';
      desc.textContent = p.deskripsi;
      textDiv.appendChild(desc);
    }
    wrap.appendChild(textDiv);
    tdMenu.appendChild(wrap);

    const tdKat = document.createElement('td');
    const katChip = document.createElement('span');
    katChip.className = 'status-chip chip-amber';
    katChip.textContent = p.kategori;
    tdKat.appendChild(katChip);

    const tdPrice = document.createElement('td');
    tdPrice.style.fontWeight = '700';
    tdPrice.textContent = rupiah(p.harga);

    const tdStok = document.createElement('td');
    const stokChip = document.createElement('span');
    stokChip.className =
      p.stok === 0 ? 'status-chip chip-red' : p.stok <= (p.minStok ?? 5) ? 'status-chip chip-amber' : 'status-chip chip-green';
    stokChip.textContent = p.stok === 0 ? 'Habis (0)' : `${p.stok} pcs`;
    const minSmall = document.createElement('small');
    minSmall.style.display = 'block';
    minSmall.style.color = '#6B7280';
    minSmall.style.marginTop = '2px';
    minSmall.textContent = `Min: ${p.minStok ?? 5}`;
    tdStok.append(stokChip, minSmall);

    const tdStatus = document.createElement('td');
    const btnToggle = document.createElement('button');
    btnToggle.type = 'button';
    btnToggle.className = p.aktif ? 'btn-green btn-sm' : 'btn-gray btn-sm';
    btnToggle.textContent = p.aktif ? 'Aktif' : 'Nonaktif';
    btnToggle.addEventListener('click', () => toggleProductActive(p, btnToggle));
    tdStatus.appendChild(btnToggle);

    const tdAct = document.createElement('td');
    const actWrap = document.createElement('div');
    actWrap.className = 'flex flex-wrap';

    const btnStok = document.createElement('button');
    btnStok.type = 'button';
    btnStok.className = 'btn-outline btn-sm';
    btnStok.textContent = '± Stok';
    btnStok.addEventListener('click', () => openStockModal(p));

    const btnEdit = document.createElement('button');
    btnEdit.type = 'button';
    btnEdit.className = 'btn-yellow btn-sm';
    btnEdit.textContent = 'Edit';
    btnEdit.addEventListener('click', () => openEditProductModal(p));

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn-red btn-sm';
    btnDel.textContent = 'Hapus';
    btnDel.addEventListener('click', () => deleteProduct(p));

    actWrap.append(btnStok, btnEdit, btnDel);
    tdAct.appendChild(actWrap);

    tr.append(tdMenu, tdKat, tdPrice, tdStok, tdStatus, tdAct);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  container.appendChild(table);
}

function openAddProductModal() {
  state.editProductId = null;
  state.pendingProductImage = null;
  state.removeProductImage = false;
  el('produkForm').reset();
  el('pMinStok').value = '5';
  el('pAktif').checked = true;
  el('pFotoPreviewWrap').classList.add('hidden');
  el('produkFormTitle').textContent = 'Tambah Menu Baru';
  el('btnSimpanProduk').textContent = '+ Simpan Menu';
  el('productModal').classList.remove('hidden');
}

function openEditProductModal(p) {
  state.editProductId = p.id;
  state.pendingProductImage = null;
  state.removeProductImage = false;

  el('pNama').value = p.nama || '';
  const katSelect = el('pKat');
  const katVal = p.kategori || 'Fried Chicken';
  if (!Array.from(katSelect.options).some((opt) => opt.value === katVal)) {
    const extraOpt = document.createElement('option');
    extraOpt.value = katVal;
    extraOpt.textContent = katVal;
    katSelect.appendChild(extraOpt);
  }
  katSelect.value = katVal;
  el('pHarga').value = String(p.harga ?? 0);
  el('pStok').value = String(p.stok ?? 0);
  el('pMinStok').value = String(p.minStok ?? 5);
  el('pDeskripsi').value = p.deskripsi || '';
  el('pAktif').checked = p.aktif !== false;
  el('pFoto').value = '';

  const existingImg = p.imageAssetId ? safeImageDataUrl(state.mediaCache.get(p.imageAssetId)) : '';
  if (existingImg) {
    el('pFotoPreview').src = existingImg;
    el('pFotoLabel').textContent = 'Foto Saat Ini';
    el('pFotoPreviewWrap').classList.remove('hidden');
  } else {
    el('pFotoPreviewWrap').classList.add('hidden');
  }

  el('produkFormTitle').textContent = `Edit Menu: ${p.nama}`;
  el('btnSimpanProduk').textContent = 'Simpan Perubahan';
  el('productModal').classList.remove('hidden');
}

async function handleSaveProduct(e) {
  e.preventDefault();
  const nama = el('pNama').value.trim();
  const kategori = el('pKat').value;
  const deskripsi = el('pDeskripsi').value.trim();
  const harga = Math.round(Number(el('pHarga').value));
  const stok = Math.round(Number(el('pStok').value));
  const minStok = Math.round(Number(el('pMinStok').value || 5));
  const aktif = el('pAktif').checked;

  if (!nama || Number.isNaN(harga) || harga < 0 || Number.isNaN(stok) || stok < 0) {
    showToast('Mohon isi nama, harga (>= 0), dan stok (>= 0) dengan benar.', 'warning');
    return;
  }

  const btn = el('btnSimpanProduk');
  btn.disabled = true;
  setLoading(true);

  try {
    let imageAssetId;
    if (state.pendingProductImage) {
      const upload = await apiFetch('/api/media', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'product',
          mimeType: state.pendingProductImage.mimeType,
          dataUrl: state.pendingProductImage.dataUrl,
        }),
      });
      imageAssetId = upload.assetId;
      state.mediaCache.set(imageAssetId, state.pendingProductImage.dataUrl);
    } else if (state.removeProductImage) {
      imageAssetId = '';
    }

    const payload = {
      nama,
      kategori,
      deskripsi,
      harga,
      stok,
      minStok,
      aktif,
      ...(imageAssetId !== undefined ? { imageAssetId } : {}),
    };

    if (state.editProductId) {
      await apiFetch('/api/produk', {
        method: 'PUT',
        body: JSON.stringify({ id: state.editProductId, ...payload }),
      });
      showToast('Produk berhasil diperbarui!', 'success');
    } else {
      await apiFetch('/api/produk', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      showToast('Produk baru berhasil ditambahkan!', 'success');
    }

    el('productModal').classList.add('hidden');
    await loadProduk(true);
    await loadStockLogs();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    setLoading(false);
  }
}

async function toggleProductActive(p, btnEl = null) {
  if (btnEl) btnEl.disabled = true;
  try {
    setLoading(true);
    await apiFetch('/api/produk', {
      method: 'PUT',
      body: JSON.stringify({ id: p.id, aktif: !p.aktif }),
    });
    showToast(`Produk "${p.nama}" ${!p.aktif ? 'diaktifkan' : 'dinonaktifkan'}.`, 'success');
    await loadProduk(true);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btnEl) btnEl.disabled = false;
    setLoading(false);
  }
}

async function deleteProduct(p) {
  const ok = await showConfirm({
    title: 'Hapus Produk?',
    message: `Produk "${p.nama}" akan dihapus permanen dari katalog.`,
    confirmText: 'Ya, Hapus',
    danger: true,
  });
  if (!ok) return;
  try {
    setLoading(true);
    await apiFetch(`/api/produk?id=${encodeURIComponent(p.id)}`, { method: 'DELETE' });
    showToast(`Produk "${p.nama}" telah dihapus.`, 'success');
    await loadProduk(true);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setLoading(false);
  }
}

// --- STOCK MODAL & LOGS ---
function openStockModal(p) {
  state.stockAdjustProduct = p;
  el('stockModalProductName').textContent = p.nama;
  el('stockModalCurrent').textContent = `Stok saat ini: ${p.stok} (batas peringatan: ${p.minStok ?? 5})`;
  el('sMode').value = 'add';
  el('sAmount').value = '';
  el('sNote').value = '';
  el('stockModal').classList.remove('hidden');
}

async function handleStockAdjustSubmit(e) {
  e.preventDefault();
  const p = state.stockAdjustProduct;
  if (!p) return;
  const mode = el('sMode').value;
  const amount = Math.round(Number(el('sAmount').value));
  const note = el('sNote').value.trim();

  if (Number.isNaN(amount) || amount < 0) {
    showToast('Jumlah stok tidak valid.', 'warning');
    return;
  }
  const btn = el('btnSubmitStockAdjust');
  btn.disabled = true;
  setLoading(true);
  try {
    const res = await apiFetch('/api/stok', {
      method: 'POST',
      body: JSON.stringify({ productId: p.id, mode, amount, note }),
    });
    showToast(res.message, 'success');
    el('stockModal').classList.add('hidden');
    await loadProduk(true);
    await loadStockLogs();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    setLoading(false);
  }
}

function populateStockFilterOptions() {
  const sel = el('filterStokProduk');
  const current = sel.value;
  sel.textContent = '';
  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = 'Semua Produk';
  sel.appendChild(allOpt);
  for (const p of state.products) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.nama;
    sel.appendChild(opt);
  }
  sel.value = state.products.some((p) => p.id === current) ? current : '';
}

async function loadStockLogs() {
  if (state.authStatus !== 'authenticated' || !isAdminUser()) return;
  try {
    const pid = el('filterStokProduk').value;
    const qs = pid ? `?productId=${encodeURIComponent(pid)}` : '';
    const logs = await apiFetch(`/api/stok${qs}`);
    state.stockLogs = Array.isArray(logs) ? logs : [];
    renderStockLogsTable();
  } catch (err) {
    if (!err?.authRedirected && state.authStatus === 'authenticated') {
      showToast(err.message, 'error');
    }
  }
}

function renderStockLogsTable() {
  const container = el('tabelStokLog');
  container.textContent = '';
  if (state.stockLogs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Belum ada riwayat perubahan stok.';
    container.appendChild(empty);
    return;
  }

  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  ['Waktu', 'Produk', 'Tipe', 'Perubahan', 'Stok', 'Catatan', 'Oleh'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const log of state.stockLogs) {
    const tr = document.createElement('tr');
    const tdTime = document.createElement('td');
    tdTime.textContent = formatDateTimeId(log.createdAtIso);

    const tdProd = document.createElement('td');
    tdProd.textContent = log.productName;

    const tdType = document.createElement('td');
    const chip = document.createElement('span');
    chip.className =
      log.type === 'sale' ? 'status-chip chip-red' : log.type === 'restock' ? 'status-chip chip-green' : 'status-chip chip-amber';
    chip.textContent =
      log.type === 'sale' ? 'Penjualan' : log.type === 'restock' ? 'Restok' : log.type === 'initial' ? 'Stok Awal' : 'Penyesuaian';
    tdType.appendChild(chip);

    const tdDelta = document.createElement('td');
    tdDelta.style.fontWeight = '700';
    tdDelta.style.color = log.delta >= 0 ? 'var(--green)' : 'var(--red)';
    tdDelta.textContent = log.delta >= 0 ? `+${log.delta}` : String(log.delta);

    const tdStok = document.createElement('td');
    tdStok.textContent = `${log.stockBefore} → ${log.stockAfter}`;

    const tdNote = document.createElement('td');
    tdNote.textContent = log.note || '-';

    const tdActor = document.createElement('td');
    tdActor.textContent = log.actorUsername || '-';

    tr.append(tdTime, tdProd, tdType, tdDelta, tdStok, tdNote, tdActor);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  container.appendChild(table);
}

// --- REPORTS ---
async function loadLaporan() {
  if (state.authStatus !== 'authenticated') return;
  try {
    setLoading(true);
    const filter = el('filterLaporan').value;
    const params = new URLSearchParams({ filter });
    if (filter === 'custom') {
      const s = el('laporanStartDate').value;
      const e = el('laporanEndDate').value;
      if (s && e) {
        params.set('startDate', s);
        params.set('endDate', e);
      }
    }
    const d = await apiFetch(`/api/laporan?${params.toString()}`);
    state.laporan = d;

    el('omzetHari').textContent = rupiah(d.omzet);
    el('jmlTransaksi').textContent = String(d.jml || 0);
    el('jmlItem').textContent = String(d.totalItem || 0);
    el('totalDiskonStat').textContent = rupiah(d.totalDiskon || 0);

    renderLaporanMethodChips(d.byMethod || []);
    renderLaporanTxTable(d.data || []);
    renderTopProductsTable(d.topProducts || []);
    if (isAdminUser()) {
      renderCashierRecapTable(d.byCashier || []);
      renderLowStockReportTable(d.lowStockProducts || []);
    }
  } catch (err) {
    if (!err?.authRedirected && state.authStatus === 'authenticated') {
      showToast(err.message, 'error');
    }
  } finally {
    setLoading(false);
  }
}

function renderLaporanMethodChips(methods) {
  const container = el('laporanMethodChips');
  if (!container) return;
  container.textContent = '';
  if (!Array.isArray(methods) || methods.length === 0) return;

  for (const m of methods) {
    const chip = document.createElement('div');
    chip.className = 'method-chip-card';
    const name = document.createElement('span');
    name.className = 'status-chip chip-green';
    name.textContent = m.metode;
    const info = document.createElement('b');
    info.textContent = rupiah(m.total);
    const count = document.createElement('span');
    count.style.color = '#6B7280';
    count.textContent = `(${m.transaksi} trx)`;
    chip.append(name, info, count);
    container.appendChild(chip);
  }
}

function renderLaporanTxTable(rows) {
  const container = el('tabelLaporan');
  container.textContent = '';
  if (rows.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Belum ada transaksi pada periode yang dipilih.';
    container.appendChild(empty);
    return;
  }

  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  ['No. Struk & Waktu', 'Kasir', 'Pelanggan', 'Total', 'Metode', 'Aksi'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const r of rows) {
    const tr = document.createElement('tr');

    const tdNo = document.createElement('td');
    const bNo = document.createElement('b');
    bNo.textContent = r.txNumber || r.id;
    const smTime = document.createElement('small');
    smTime.style.display = 'block';
    smTime.style.color = '#6B7280';
    smTime.textContent = formatDateTimeId(r.createdAtIso);
    tdNo.append(bNo, smTime);

    const tdKasir = document.createElement('td');
    tdKasir.textContent = r.kasir;

    const tdPel = document.createElement('td');
    tdPel.textContent = r.pelanggan || '-';

    const tdTot = document.createElement('td');
    tdTot.style.fontWeight = '700';
    tdTot.textContent = rupiah(r.total);

    const tdMet = document.createElement('td');
    const metChip = document.createElement('span');
    metChip.className = 'status-chip chip-green';
    metChip.textContent = r.metode;
    tdMet.appendChild(metChip);

    const tdAct = document.createElement('td');
    const wrap = document.createElement('div');
    wrap.className = 'flex';
    const btnDetail = document.createElement('button');
    btnDetail.type = 'button';
    btnDetail.className = 'btn-outline btn-sm';
    btnDetail.textContent = 'Detail';
    btnDetail.addEventListener('click', () => openTxDetailModal(r));

    const btnReprint = document.createElement('button');
    btnReprint.type = 'button';
    btnReprint.className = 'btn-yellow btn-sm';
    btnReprint.textContent = 'Cetak';
    btnReprint.addEventListener('click', () => openReceiptModal(r, false));

    wrap.append(btnDetail, btnReprint);
    tdAct.appendChild(wrap);

    tr.append(tdNo, tdKasir, tdPel, tdTot, tdMet, tdAct);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  container.appendChild(table);
}

function renderTopProductsTable(items) {
  const container = el('tabelRekapProduk');
  container.textContent = '';
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Belum ada penjualan produk pada periode ini.';
    container.appendChild(empty);
    return;
  }
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  ['Peringkat', 'Nama Produk', 'Terjual (Qty)', 'Total Pendapatan'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  items.forEach((p, idx) => {
    const tr = document.createElement('tr');
    const c1 = document.createElement('td');
    c1.textContent = `#${idx + 1}`;
    const c2 = document.createElement('td');
    c2.textContent = p.nama;
    const c3 = document.createElement('td');
    c3.textContent = String(p.qty);
    const c4 = document.createElement('td');
    c4.style.fontWeight = '700';
    c4.textContent = rupiah(p.omzet);
    tr.append(c1, c2, c3, c4);
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  container.appendChild(table);
}

function renderCashierRecapTable(rows) {
  const container = el('tabelRekapKasir');
  container.textContent = '';
  if (rows.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Belum ada data transaksi kasir.';
    container.appendChild(empty);
    return;
  }
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  ['Kasir', 'Transaksi', 'Item Terjual', 'Total Pendapatan'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const r of rows) {
    const tr = document.createElement('tr');
    const c1 = document.createElement('td');
    c1.textContent = r.kasir;
    const c2 = document.createElement('td');
    c2.textContent = String(r.transaksi);
    const c3 = document.createElement('td');
    c3.textContent = String(r.item);
    const c4 = document.createElement('td');
    c4.style.fontWeight = '700';
    c4.textContent = rupiah(r.total);
    tr.append(c1, c2, c3, c4);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  container.appendChild(table);
}

function renderLowStockReportTable(items) {
  const container = el('tabelStokRendah');
  container.textContent = '';
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'Semua stok produk masih aman di atas batas minimum.';
    container.appendChild(empty);
    return;
  }
  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  ['Produk', 'Kategori', 'Stok Saat Ini', 'Batas Minimum'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = document.createElement('tbody');
  for (const p of items) {
    const tr = document.createElement('tr');
    const c1 = document.createElement('td');
    c1.textContent = p.nama;
    const c2 = document.createElement('td');
    c2.textContent = p.kategori;
    const c3 = document.createElement('td');
    c3.style.fontWeight = '700';
    c3.style.color = p.stok === 0 ? 'var(--red)' : '#D97706';
    c3.textContent = String(p.stok);
    const c4 = document.createElement('td');
    c4.textContent = String(p.minStok ?? 5);
    tr.append(c1, c2, c3, c4);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  container.appendChild(table);
}

function openTxDetailModal(tx) {
  state.currentDetailTx = tx;
  const wrap = el('txDetailContent');
  wrap.textContent = '';

  const infoBox = document.createElement('div');
  infoBox.className = 'subcard';
  [
    ['No. Transaksi', tx.txNumber || tx.id],
    ['Waktu', formatDateTimeId(tx.createdAtIso)],
    ['Kasir', tx.kasir],
    ['Pelanggan', tx.pelanggan || '-'],
    ['Metode Bayar', tx.metode],
  ].forEach(([k, v]) => {
    const r = document.createElement('div');
    r.className = 'row';
    const sp = document.createElement('span');
    sp.textContent = k;
    const b = document.createElement('b');
    b.textContent = v;
    r.append(sp, b);
    infoBox.appendChild(r);
  });
  wrap.appendChild(infoBox);

  const table = document.createElement('table');
  table.style.marginTop = '10px';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  ['Item', 'Qty', 'Harga', 'Subtotal'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const it of tx.items || []) {
    const tr = document.createElement('tr');
    const c1 = document.createElement('td');
    c1.textContent = it.nama;
    const c2 = document.createElement('td');
    c2.textContent = String(it.qty);
    const c3 = document.createElement('td');
    c3.textContent = rupiah(it.harga);
    const c4 = document.createElement('td');
    c4.textContent = rupiah(it.subtotal ?? it.harga * it.qty);
    tr.append(c1, c2, c3, c4);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);

  const sumBox = document.createElement('div');
  sumBox.className = 'subcard';
  sumBox.style.marginTop = '10px';
  [
    ['Subtotal', rupiah(tx.subtotal ?? tx.total)],
    ['Diskon', rupiah(tx.diskon || 0)],
    ['Total', rupiah(tx.total)],
    ['Dibayar', rupiah(tx.bayar)],
    ['Kembalian', rupiah(tx.kembalian)],
  ].forEach(([k, v]) => {
    const r = document.createElement('div');
    r.className = 'row';
    const sp = document.createElement('span');
    sp.textContent = k;
    const b = document.createElement('b');
    b.textContent = v;
    r.append(sp, b);
    sumBox.appendChild(r);
  });
  wrap.appendChild(sumBox);

  el('txDetailModal').classList.remove('hidden');
}

async function downloadLaporanPdf() {
  const filter = el('filterLaporan').value;
  const params = new URLSearchParams({ filter });
  if (filter === 'custom') {
    const s = el('laporanStartDate').value;
    const e = el('laporanEndDate').value;
    if (s && e) {
      if (s > e) {
        showToast('Tanggal mulai tidak boleh melebihi tanggal akhir.', 'warning');
        return;
      }
      params.set('startDate', s);
      params.set('endDate', e);
    }
  }

  const btn = el('btnDownloadPdf');
  const prevLabel = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Menyiapkan PDF...';
  }
  setLoading(true);

  try {
    const fetchPdf = (tokenVal) =>
      fetch(`/api/laporan/pdf?${params.toString()}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'X-Requested-With': 'XMLHttpRequest',
          ...(tokenVal ? { Authorization: `Bearer ${tokenVal}` } : {}),
        },
      });

    const initialTok = await getFreshAccessToken();
    let res = await fetchPdf(initialTok.token);
    if (res.status === 401 && state.authStatus === 'authenticated') {
      const refreshed = await refreshActiveSession({ force: true });
      if (refreshed.status === 'authenticated') {
        const retriedTok = await getFreshAccessToken();
        res = await fetchPdf(retriedTok.token);
      } else if (refreshed.status === 'error') {
        throw new Error(refreshed.message || 'Gagal memverifikasi sesi karena gangguan server.');
      } else {
        await supabaseClient?.auth.signOut({ scope: 'local' }).catch(() => {});
        resetToLoginScreen({ sessionExpiredNotice: true });
        const err = new Error('Sesi berakhir.');
        err.authRedirected = true;
        throw err;
      }
    }

    if (!res.ok) {
      let msg = `Gagal membuat PDF (${res.status}).`;
      try {
        const errJson = await res.json();
        if (errJson?.message) msg = errJson.message;
      } catch {
        // Ignore JSON parse fallback
      }
      throw new Error(msg);
    }

    const blob = await res.blob();
    const cd = res.headers.get('content-disposition') || '';
    const match = /filename="?([^";\n]+)"?/i.exec(cd);
    const storeSlug = String(state.storeSettings?.storeName || 'pos')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'pos';
    const filename = match?.[1] || `laporan-keuangan-${storeSlug}-${new Date().toISOString().slice(0, 10)}.pdf`;

    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
    showToast('Laporan keuangan PDF berhasil diunduh!', 'success');
  } catch (err) {
    if (!err?.authRedirected && state.posUser) {
      showToast(err.message || 'Gagal mengunduh laporan PDF.', 'error');
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevLabel || '📄 Download Laporan PDF';
    }
    setLoading(false);
  }
}

// --- STORE SETTINGS & STAFF MANAGEMENT ---
function populateSettingsForm() {
  const s = state.storeSettings || {};
  state.pendingLogoImage = null;
  state.removeLogoImage = false;
  el('setStoreName').value = s.storeName || 'SELLAL';
  el('setSlogan').value = s.slogan || '';
  el('setOwnerName').value = s.ownerName || '';
  el('setPhone').value = s.phone || '';
  el('setAddress').value = s.address || '';
  el('setSocialMedia').value = s.socialMedia || '';
  el('setPaperWidth').value = s.paperWidth === '80mm' ? '80mm' : '58mm';
  el('setThankYou').value = s.thankYouMessage || '';
  el('setFooter').value = s.receiptFooter || '';
  el('setAdditional').value = s.additionalInfo || '';
  el('setShowLogo').checked = s.showLogo !== false;
  el('setShowAddress').checked = s.showAddress !== false;
  el('setShowPhone').checked = s.showPhone !== false;
  el('setLogoFile').value = '';

  if (el('setStaticQrisCode')) el('setStaticQrisCode').value = s.staticQrisCode || '';
  if (el('setQrisSandboxMode')) el('setQrisSandboxMode').checked = s.qrisSandboxMode !== false;
  if (el('sbStaticQris') && !el('sbStaticQris').value.trim() && s.staticQrisCode) {
    el('sbStaticQris').value = s.staticQrisCode;
  }
  syncDanaWebhookUi(s);

  const safeLogo = safeImageDataUrl(state.logoDataUrl);
  if (safeLogo) {
    el('setLogoPreview').src = safeLogo;
  } else {
    el('setLogoPreview').removeAttribute('src');
  }
}

function syncDanaWebhookUi(settings = state.storeSettings || {}) {
  const urlEl = el('danaWebhookUrlInput');
  if (urlEl) {
    urlEl.value = `${window.location.origin}/api/qris/dana-webhook`;
  }
  const statusEl = el('danaWebhookStatusText');
  if (statusEl) {
    if (settings.danaWebhookConfiguredByServer) {
      statusEl.textContent = '✅ Aktif melalui konfigurasi server.';
    } else if (settings.hasDanaWebhookSecret) {
      statusEl.textContent = '✅ Token webhook DANA aktif tersimpan di toko.';
    } else {
      statusEl.textContent = '⚪ Belum ada token webhook. Klik "Buat / Reset Token Webhook DANA" untuk menghubungkan HP Android.';
    }
  }
}

async function loadSandboxSampleQris() {
  try {
    setLoading(true);
    const data = await apiFetch('/api/qris/sample');
    if (data?.sampleStaticQris && el('sbStaticQris')) {
      el('sbStaticQris').value = data.sampleStaticQris;
      showToast('Contoh string QRIS statis EMVCo dimuat ke Sandbox.', 'info');
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setLoading(false);
  }
}

async function runSandboxQrisConvert() {
  const staticQrisCode = el('sbStaticQris')?.value.trim() || '';
  const amount = Math.round(Number(el('sbAmount')?.value || 0));
  if (!Number.isInteger(amount) || amount < 1) {
    showToast('Masukkan nominal uji minimal Rp 1.', 'warning');
    return;
  }
  const btn = el('btnSbConvert');
  btn.disabled = true;
  try {
    setLoading(true);
    const res = await apiFetch('/api/qris/sandbox-convert', {
      method: 'POST',
      body: JSON.stringify({
        staticQrisCode,
        amount,
        useSample: !staticQrisCode,
      }),
    });
    if (!staticQrisCode && res.staticQris && el('sbStaticQris')) {
      el('sbStaticQris').value = res.staticQris;
    }
    state.lastSandboxDynamicQris = res.dynamicQris || '';
    el('sbQrImg').src = res.qrDataUrl || '';
    el('sbMerchantInfo').textContent = `${res.merchantName || 'MERCHANT'} (${res.merchantCity || 'ID'}) • ${rupiah(res.amount)}${res.isSampleTemplate ? ' [Template Sandbox]' : ''}`;
    el('sbCrcBadge').textContent = `Tag 01: ${res.sourceInitiation} → ${res.targetInitiation} (Dinamis) • CRC-16: ${res.crc}`;
    el('sbDynamicPayload').textContent = res.dynamicQris || '';
    renderSandboxTlvTable(res.tags || []);
    el('sbResultBox')?.classList.remove('hidden');
    showToast('QRIS Dinamis EMVCo & CRC-16 berhasil digenerate!', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    setLoading(false);
  }
}

function renderSandboxTlvTable(tags) {
  const wrap = el('sbTagTable');
  if (!wrap) return;
  wrap.textContent = '';
  if (!Array.isArray(tags) || tags.length === 0) return;

  const table = document.createElement('table');
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  ['Tag', 'Keterangan', 'Panjang', 'Nilai'].forEach((h) => {
    const th = document.createElement('th');
    th.textContent = h;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const t of tags) {
    const tr = document.createElement('tr');
    if (t.tag === '01' || t.tag === '54' || t.tag === '63') {
      tr.style.background = '#FFFBEB';
    }
    const c1 = document.createElement('td');
    c1.style.fontWeight = '700';
    c1.textContent = t.tag;
    const c2 = document.createElement('td');
    c2.textContent = t.label || '-';
    const c3 = document.createElement('td');
    c3.textContent = String(t.length);
    const c4 = document.createElement('td');
    c4.style.wordBreak = 'break-all';
    c4.style.fontFamily = 'monospace';
    c4.textContent = t.value;
    tr.append(c1, c2, c3, c4);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
}

async function loadDanaNotifications() {
  if (state.authStatus !== 'authenticated') return;
  try {
    const res = await apiFetch('/api/qris/notifications');
    if (res?.storeSettings) {
      state.storeSettings = res.storeSettings;
      syncDanaWebhookUi(res.storeSettings);
    }
    const wrap = el('danaNotificationsList');
    if (!wrap) return;
    wrap.textContent = '';
    const list = Array.isArray(res?.notifications) ? res.notifications : [];
    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.style.padding = '12px';
      empty.textContent = 'Belum ada riwayat notifikasi masuk dari DANA.';
      wrap.appendChild(empty);
      return;
    }
    for (const n of list.slice(0, 8)) {
      const card = document.createElement('div');
      card.className = 'dana-notif-item';
      const top = document.createElement('div');
      top.className = 'row';
      top.style.margin = '0 0 4px';
      const amt = document.createElement('b');
      amt.textContent = n.amount > 0 ? rupiah(n.amount) : 'Diabaikan';
      const badge = document.createElement('span');
      badge.className =
        n.status === 'matched'
          ? 'status-chip chip-green'
          : n.status === 'unmatched'
            ? 'status-chip chip-amber'
            : 'status-chip chip-gray';
      badge.textContent =
        n.status === 'matched'
          ? `Lunas (${n.txNumber || 'OK'})`
          : n.status === 'unmatched'
            ? 'Belum Cocok'
            : 'Diabaikan';
      top.append(amt, badge);

      const desc = document.createElement('div');
      desc.style.color = '#374151';
      desc.textContent = n.summaryText || n.reason || '-';

      const tm = document.createElement('small');
      tm.style.color = '#6B7280';
      tm.textContent = `${formatDateTimeId(n.receivedAtIso)} • ${n.source || 'dana'}`;

      card.append(top, desc, tm);
      wrap.appendChild(card);
    }
  } catch {
    // Non-blocking
  }
}

async function generateDanaWebhookToken() {
  const ok = await showConfirm({
    title: 'Buat / Reset Token Penerus Notif DANA?',
    message: 'Token lama akan langsung diganti dengan token baru untuk autentikasi pembaca notifikasi HP Android Anda.',
    confirmText: 'Buat Token Baru',
  });
  if (!ok) return;
  try {
    setLoading(true);
    const res = await apiFetch('/api/qris/webhook-token', { method: 'POST' });
    if (res?.settings) {
      state.storeSettings = res.settings;
      syncDanaWebhookUi(res.settings);
    }
    if (res?.webhookSecret) {
      el('danaWebhookTokenValue').textContent = res.webhookSecret;
      const fullUrlEl = el('danaWebhookFullUrlValue');
      if (fullUrlEl) {
        fullUrlEl.textContent = `${window.location.origin}/api/qris/dana-webhook?token=${encodeURIComponent(res.webhookSecret)}`;
      }
      el('danaWebhookTokenRevealBox')?.classList.remove('hidden');
      showToast('Token pembaca notifikasi DANA baru berhasil dibuat!', 'success');
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setLoading(false);
  }
}

async function copyTextToClipboard(text, okMsg = 'Berhasil disalin!', sourceInputEl = null) {
  if (!text) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      showToast(okMsg, 'success');
      return true;
    } catch {
      // Lanjut ke fallback DOM untuk browser lama / non-secure context
    }
  }
  try {
    const targetEl = sourceInputEl || document.createElement('textarea');
    if (!sourceInputEl) {
      targetEl.value = text;
      targetEl.setAttribute('readonly', '');
      targetEl.style.position = 'fixed';
      targetEl.style.top = '-9999px';
      targetEl.style.left = '-9999px';
      document.body.appendChild(targetEl);
    }
    targetEl.focus();
    targetEl.select();
    if (typeof targetEl.setSelectionRange === 'function') {
      targetEl.setSelectionRange(0, text.length);
    }
    const copied = typeof document.execCommand === 'function' && document.execCommand('copy');
    if (!sourceInputEl) {
      targetEl.remove();
    }
    if (copied) {
      showToast(okMsg, 'success');
      return true;
    }
  } catch {
    // Abaikan jika browser memblokir clipboard fallback
  }
  showToast('Gagal menyalin otomatis. Silakan salin manual.', 'warning');
  return false;
}

async function handleSaveSettings(e) {
  e?.preventDefault?.();
  const storeName = el('setStoreName').value.trim();
  if (!storeName) {
    showToast('Nama toko wajib diisi.', 'warning');
    return;
  }
  const btn = el('btnSaveSettings');
  const qrisBtn = el('btnSaveQrisSettings');
  if (btn) btn.disabled = true;
  if (qrisBtn) qrisBtn.disabled = true;
  setLoading(true);
  try {
    let logoAssetId = state.storeSettings.logoAssetId || '';
    if (state.pendingLogoImage) {
      const upload = await apiFetch('/api/media', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'logo',
          mimeType: state.pendingLogoImage.mimeType,
          dataUrl: state.pendingLogoImage.dataUrl,
        }),
      });
      logoAssetId = upload.assetId;
      state.mediaCache.set(logoAssetId, state.pendingLogoImage.dataUrl);
    } else if (state.removeLogoImage) {
      logoAssetId = '';
    }

    const res = await apiFetch('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        storeName,
        slogan: el('setSlogan').value.trim(),
        ownerName: el('setOwnerName').value.trim(),
        phone: el('setPhone').value.trim(),
        address: el('setAddress').value.trim(),
        socialMedia: el('setSocialMedia').value.trim(),
        logoAssetId,
        paperWidth: el('setPaperWidth').value,
        thankYouMessage: el('setThankYou').value.trim(),
        receiptFooter: el('setFooter').value.trim(),
        additionalInfo: el('setAdditional').value.trim(),
        showLogo: el('setShowLogo').checked,
        showAddress: el('setShowAddress').checked,
        showPhone: el('setShowPhone').checked,
        staticQrisCode: el('setStaticQrisCode')?.value.trim() ?? '',
        qrisSandboxMode: el('setQrisSandboxMode')?.checked ?? true,
      }),
    });

    state.storeSettings = res.settings || state.storeSettings;
    state.pendingLogoImage = null;
    state.removeLogoImage = false;
    syncDanaWebhookUi(state.storeSettings);
    applyStoreBranding();
    showToast('Pengaturan toko & QRIS berhasil disimpan permanen!', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
    if (qrisBtn) qrisBtn.disabled = false;
    setLoading(false);
  }
}

async function loadUsers() {
  if (state.authStatus !== 'authenticated' || !isAdminUser()) return;
  try {
    const users = await apiFetch('/api/users');
    const container = el('tabelUsers');
    container.textContent = '';

    const table = document.createElement('table');
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    ['Username', 'Nama', 'Role', 'Status', 'Aksi'].forEach((h) => {
      const th = document.createElement('th');
      th.textContent = h;
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const u of users) {
      const tr = document.createElement('tr');
      const c1 = document.createElement('td');
      c1.style.fontWeight = '700';
      c1.textContent = u.username;

      const c2 = document.createElement('td');
      c2.textContent = u.displayName;

      const c3 = document.createElement('td');
      const rChip = document.createElement('span');
      rChip.className = u.role === 'Admin' ? 'status-chip chip-amber' : 'status-chip chip-gray';
      rChip.textContent = u.role;
      c3.appendChild(rChip);

      const c4 = document.createElement('td');
      const sChip = document.createElement('span');
      sChip.className = u.active ? 'status-chip chip-green' : 'status-chip chip-red';
      sChip.textContent = u.active ? 'Aktif' : 'Nonaktif';
      c4.appendChild(sChip);

      const c5 = document.createElement('td');
      const act = document.createElement('div');
      act.className = 'flex';

      const btnEdit = document.createElement('button');
      btnEdit.type = 'button';
      btnEdit.className = 'btn-yellow btn-sm';
      btnEdit.textContent = 'Edit';
      btnEdit.addEventListener('click', () => openUserEditModal(u));

      const btnToggle = document.createElement('button');
      btnToggle.type = 'button';
      btnToggle.className = u.active ? 'btn-gray btn-sm' : 'btn-green btn-sm';
      btnToggle.textContent = u.active ? 'Nonaktifkan' : 'Aktifkan';
      btnToggle.disabled = u.username === state.posUser.username;
      btnToggle.addEventListener('click', async () => {
        try {
          await apiFetch('/api/users', {
            method: 'PUT',
            body: JSON.stringify({ username: u.username, active: !u.active }),
          });
          showToast(`Akun ${u.username} diperbarui.`, 'success');
          loadUsers();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });

      act.append(btnEdit, btnToggle);
      c5.appendChild(act);
      tr.append(c1, c2, c3, c4, c5);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    container.appendChild(table);
  } catch (err) {
    if (!err?.authRedirected && state.posUser) {
      showToast(err.message, 'error');
    }
  }
}

function openUserEditModal(u) {
  state.editStaffUser = u;
  el('editUserTargetLabel').textContent = `Username: ${u.username}`;
  el('euDisplayName').value = u.displayName || '';
  el('euRole').value = u.role || 'Kasir';
  el('euRole').disabled = u.username === state.posUser?.username;
  el('euPassword').value = '';
  el('userEditModal').classList.remove('hidden');
}

// --- PRINTER UI BINDING ---
function syncPrinterUi(status) {
  const label = status.connected ? `Printer: ${status.deviceName}` : 'Printer: Tidak Terhubung';
  el('headerPrinterLabel').textContent = label;
  el('printerModalStatus').textContent = status.connected
    ? `Terhubung (${status.deviceName})`
    : 'Tidak Terhubung';
  el('settingsPrinterStatusText').textContent = status.connected
    ? `✅ Terhubung ke ${status.deviceName}`
    : `⚪ Tidak Terhubung (${status.reason})`;

  el('printerCompatBanner').className = status.supported ? 'alert-banner info' : 'alert-banner';
  el('printerCompatBanner').textContent = status.reason;

  el('btnPrinterDisconnect').disabled = !status.connected;
  el('btnPrinterTest').disabled = !status.connected;
  el('btnSettingsDisconnectPrinter').disabled = !status.connected;
  el('btnSettingsTestPrint').disabled = !status.connected;

  if (status.dropped) {
    showToast(`Koneksi printer "${status.droppedName}" terputus!`, 'warning');
  }
}

async function connectPrinterFlow() {
  try {
    setLoading(true);
    const res = await printerService.connect();
    showToast(`Printer "${res.name}" berhasil terhubung!`, 'success');
  } catch (err) {
    showToast(err.message, 'error', 5000);
  } finally {
    setLoading(false);
  }
}

async function testPrintFlow() {
  try {
    setLoading(true);
    await printerService.testPrint(state.storeSettings, state.logoDataUrl);
    showToast('Test print berhasil dikirim ke printer!', 'success');
  } catch (err) {
    showToast(`Test print gagal: ${err.message}`, 'error');
  } finally {
    setLoading(false);
  }
}

// --- INITIALIZE & WIRE EVENTS ---
async function boot() {
  printerService.onStatusChange(syncPrinterUi);

  el('btnTogglePass').addEventListener('click', () => {
    const inp = el('loginPassword');
    const isPass = inp.type === 'password';
    inp.type = isPass ? 'text' : 'password';
    el('btnTogglePass').textContent = isPass ? 'Tutup' : 'Lihat';
  });
  el('loginForm').addEventListener('submit', handlePosLogin);
  el('adminSetupForm')?.addEventListener('submit', handleAdminSetup);
  el('btnLogout').addEventListener('click', logoutPos);

  el('tabKasir').addEventListener('click', () => gantiTab('kasir'));
  el('tabProduk').addEventListener('click', () => gantiTab('produk'));
  el('tabLaporan').addEventListener('click', () => gantiTab('laporan'));
  el('tabPengaturan').addEventListener('click', () => gantiTab('pengaturan'));

  el('cari').addEventListener('input', debounce(renderKasirGrid, 120));
  el('kategori').addEventListener('change', renderKasirGrid);
  el('diskon').addEventListener('input', renderCart);
  el('bayar').addEventListener('input', renderCart);
  el('metode').addEventListener('change', () => {
    if (el('metode').value !== 'Tunai') {
      const t = getCartTotals();
      if (t.total > 0) el('bayar').value = String(t.total);
    }
    renderCart();
  });
  el('quickCashButtons').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-cash]');
    if (!btn) return;
    const val = btn.dataset.cash;
    const t = getCartTotals();
    el('bayar').value = val === 'exact' ? String(t.total) : val;
    renderCart();
  });
  el('btnBatal').addEventListener('click', cancelCart);
  el('btnCheckout').addEventListener('click', processCheckout);
  el('btnJumpCart').addEventListener('click', () => {
    el('cartSection').scrollIntoView({ behavior: 'smooth' });
  });

  // Produk & Stok admin
  el('subTabMenu').addEventListener('click', () => {
    el('subTabMenu').classList.add('active');
    el('subTabStokLog').classList.remove('active');
    el('sectionMenuManage').classList.remove('hidden');
    el('sectionStokLog').classList.add('hidden');
  });
  el('subTabStokLog').addEventListener('click', () => {
    el('subTabStokLog').classList.add('active');
    el('subTabMenu').classList.remove('active');
    el('sectionStokLog').classList.remove('hidden');
    el('sectionMenuManage').classList.add('hidden');
    loadStockLogs();
  });
  el('btnOpenAddProduct').addEventListener('click', openAddProductModal);
  el('btnCloseProductModal').addEventListener('click', () => el('productModal').classList.add('hidden'));
  el('btnCancelProductModal').addEventListener('click', () => el('productModal').classList.add('hidden'));
  el('produkForm').addEventListener('submit', handleSaveProduct);
  el('cariAdminProduk').addEventListener('input', debounce(renderAdminProductsTable, 120));
  el('filterAdminKat').addEventListener('change', renderAdminProductsTable);

  el('pFoto').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImageFile(file, 420, 220000);
      state.pendingProductImage = compressed;
      state.removeProductImage = false;
      el('pFotoPreview').src = compressed.dataUrl;
      el('pFotoLabel').textContent = file.name;
      el('pFotoPreviewWrap').classList.remove('hidden');
    } catch (err) {
      el('pFoto').value = '';
      showToast(err.message, 'error');
    }
  });
  el('btnHapusFotoProduk').addEventListener('click', () => {
    state.pendingProductImage = null;
    state.removeProductImage = true;
    el('pFoto').value = '';
    el('pFotoPreviewWrap').classList.add('hidden');
  });
  el('filterStokProduk').addEventListener('change', loadStockLogs);
  el('btnRefreshStokLog').addEventListener('click', loadStockLogs);

  el('btnCloseStockModal').addEventListener('click', () => el('stockModal').classList.add('hidden'));
  el('stockAdjustForm').addEventListener('submit', handleStockAdjustSubmit);

  // Laporan
  el('filterLaporan').addEventListener('change', () => {
    const isCustom = el('filterLaporan').value === 'custom';
    el('customDateWrap').classList.toggle('hidden', !isCustom);
    if (!isCustom) loadLaporan();
  });
  el('btnTerapkanTanggal').addEventListener('click', loadLaporan);
  el('btnDownloadPdf').addEventListener('click', downloadLaporanPdf);

  const reportTabs = [
    ['subTabTxList', 'tabelLaporan'],
    ['subTabRekapProduk', 'tabelRekapProduk'],
    ['subTabRekapKasir', 'tabelRekapKasir'],
    ['subTabStokRendah', 'tabelStokRendah'],
  ];
  reportTabs.forEach(([tabId, panelId]) => {
    el(tabId).addEventListener('click', () => {
      reportTabs.forEach(([t, p]) => {
        el(t).classList.toggle('active', t === tabId);
        el(p).classList.toggle('hidden', p !== panelId);
      });
    });
  });

  el('btnCloseTxDetailModal').addEventListener('click', () => el('txDetailModal').classList.add('hidden'));
  el('btnTxDetailReprint').addEventListener('click', () => {
    if (!state.currentDetailTx) return;
    el('txDetailModal').classList.add('hidden');
    openReceiptModal(state.currentDetailTx, false);
  });

  el('btnCloseReceiptModal').addEventListener('click', () => el('receiptModal').classList.add('hidden'));
  el('btnModalPrintBle').addEventListener('click', triggerBluetoothPrint);
  el('btnModalPrintBrowser').addEventListener('click', triggerBrowserPrint);

  // Settings & QRIS Sandbox / DANA
  el('settingsForm').addEventListener('submit', handleSaveSettings);
  el('btnSaveQrisSettings')?.addEventListener('click', handleSaveSettings);
  el('btnSbLoadSample')?.addEventListener('click', loadSandboxSampleQris);
  el('btnSbUseStore')?.addEventListener('click', () => {
    const code = el('setStaticQrisCode')?.value.trim() || state.storeSettings?.staticQrisCode || '';
    if (!code) {
      showToast('Kode QRIS Statis toko masih kosong. Gunakan Muat Contoh EMVCo.', 'warning');
      return;
    }
    el('sbStaticQris').value = code;
    showToast('Kode QRIS toko disalin ke Sandbox.', 'info');
  });
  el('btnSbConvert')?.addEventListener('click', runSandboxQrisConvert);
  el('btnSbCopy')?.addEventListener('click', () => copyTextToClipboard(state.lastSandboxDynamicQris, 'Payload QRIS Dinamis disalin!'));
  el('btnCopyDanaWebhookUrl')?.addEventListener('click', () => copyTextToClipboard(el('danaWebhookUrlInput')?.value, 'URL penerima notif DANA disalin!'));
  el('btnGenerateDanaWebhookToken')?.addEventListener('click', generateDanaWebhookToken);
  el('btnCopyDanaToken')?.addEventListener('click', () => copyTextToClipboard(el('danaWebhookTokenValue')?.textContent, 'Token disalin!'));
  el('btnCopyDanaFullUrl')?.addEventListener('click', () => copyTextToClipboard(el('danaWebhookFullUrlValue')?.textContent, 'URL lengkap + token disalin!'));
  el('btnRefreshDanaLog')?.addEventListener('click', loadDanaNotifications);

  // QRIS Checkout Modal Controls
  el('btnQrisCancel')?.addEventListener('click', cancelActiveQrisModal);
  el('btnQrisRefreshCheck')?.addEventListener('click', refreshAndCheckQrisWebhook);
  el('btnQrisManualConfirm')?.addEventListener('click', confirmManualQrisPayment);
  el('setLogoFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const compressed = await compressImageFile(file, 320, 180000);
      state.pendingLogoImage = compressed;
      state.removeLogoImage = false;
      el('setLogoPreview').src = compressed.dataUrl;
    } catch (err) {
      el('setLogoFile').value = '';
      showToast(err.message, 'error');
    }
  });
  el('btnResetLogo').addEventListener('click', () => {
    state.pendingLogoImage = null;
    state.removeLogoImage = true;
    el('setLogoFile').value = '';
    el('setLogoPreview').removeAttribute('src');
    showToast('Logo diatur kembali ke default (klik Simpan Pengaturan untuk menerapkan).', 'info');
  });
  el('btnPreviewSettingsReceipt').addEventListener('click', () => {
    const draftSettings = {
      ...state.storeSettings,
      storeName: el('setStoreName').value.trim() || 'SELLAL',
      slogan: el('setSlogan').value.trim(),
      address: el('setAddress').value.trim(),
      phone: el('setPhone').value.trim(),
      socialMedia: el('setSocialMedia').value.trim(),
      paperWidth: el('setPaperWidth').value,
      thankYouMessage: el('setThankYou').value.trim(),
      receiptFooter: el('setFooter').value.trim(),
      additionalInfo: el('setAdditional').value.trim(),
      showLogo: el('setShowLogo').checked,
      showAddress: el('setShowAddress').checked,
      showPhone: el('setShowPhone').checked,
    };
    const prevLogo = state.pendingLogoImage?.dataUrl || (state.removeLogoImage ? '' : state.logoDataUrl);
    const sampleTx = {
      txNumber: 'PREVIEW-001',
      createdAtIso: new Date().toISOString(),
      kasir: state.posUser?.username || 'Kasir',
      pelanggan: 'Pelanggan Contoh',
      items: [
        { nama: 'Ayam Geprek Mozzarella', qty: 1, harga: 20000, subtotal: 20000 },
        { nama: 'Es Teh Manis', qty: 2, harga: 5000, subtotal: 10000 },
      ],
      subtotal: 30000,
      diskon: 2000,
      total: 28000,
      metode: 'Tunai',
      bayar: 50000,
      kembalian: 22000,
    };
    state.currentReceiptTx = sampleTx;
    const stage = el('receiptPreviewStage');
    stage.textContent = '';
    stage.appendChild(renderReceiptElement(sampleTx, draftSettings, prevLogo));
    el('receiptPrintStatusBanner').classList.add('hidden');
    el('receiptModal').classList.remove('hidden');
  });

  // User Add & Edit
  el('userForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/api/users', {
        method: 'POST',
        body: JSON.stringify({
          username: el('uUsername').value.trim(),
          displayName: el('uDisplayName').value.trim(),
          password: el('uPassword').value,
          role: el('uRole').value,
        }),
      });
      el('userForm').reset();
      showToast('Akun berhasil ditambahkan!', 'success');
      loadUsers();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  el('btnCloseUserEditModal').addEventListener('click', () => el('userEditModal').classList.add('hidden'));
  el('userEditForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.editStaffUser) return;
    const btn = el('btnSaveUserEdit');
    btn.disabled = true;
    try {
      const body = {
        username: state.editStaffUser.username,
        displayName: el('euDisplayName').value.trim(),
        role: el('euRole').value,
      };
      const newPass = el('euPassword').value;
      if (newPass) body.password = newPass;
      await apiFetch('/api/users', {
        method: 'PUT',
        body: JSON.stringify(body),
      });
      el('userEditModal').classList.add('hidden');
      showToast('Akun berhasil diperbarui!', 'success');
      loadUsers();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Printer Modal & Settings Printer Buttons
  el('btnHeaderPrinter').addEventListener('click', () => el('printerModal').classList.remove('hidden'));
  el('btnClosePrinterModal').addEventListener('click', () => el('printerModal').classList.add('hidden'));
  el('btnPrinterConnect').addEventListener('click', connectPrinterFlow);
  el('btnPrinterTest').addEventListener('click', testPrintFlow);
  el('btnPrinterDisconnect').addEventListener('click', async () => {
    await printerService.disconnect();
    showToast('Koneksi printer diputuskan.', 'info');
  });
  el('btnSettingsConnectPrinter').addEventListener('click', connectPrinterFlow);
  el('btnSettingsTestPrint').addEventListener('click', testPrintFlow);
  el('btnSettingsDisconnectPrinter').addEventListener('click', async () => {
    await printerService.disconnect();
    showToast('Koneksi printer diputuskan.', 'info');
  });

  // Customer Display pairing modal
  state.displayChannel = getSavedDisplayChannel();
  syncCustomerDisplayModalUi();
  el('btnHeaderCustomerDisplay')?.addEventListener('click', async () => {
    el('customerDisplayModal')?.classList.remove('hidden');
    syncCustomerDisplayModalUi();
    await refreshCustomerDisplayPairing().catch(() => {});
  });
  el('btnCloseCustomerDisplayModal')?.addEventListener('click', () => {
    el('customerDisplayModal')?.classList.add('hidden');
  });
  el('cdChannelInput')?.addEventListener(
    'input',
    debounce(async (e) => {
      const nextChannel = sanitizeDisplayChannelInput(e.target.value);
      state.displayChannel = nextChannel;
      saveDisplayChannel(nextChannel);
      await refreshCustomerDisplayPairing().catch(() => {});
      syncCartToCustomerDisplay();
    }, 250)
  );
  el('btnCopyCustomerDisplayUrl')?.addEventListener('click', async () => {
    await refreshCustomerDisplayPairing().catch(() => {});
    const inputEl = el('cdShareUrlInput');
    const urlVal = inputEl?.value || '';
    if (!urlVal) return;
    await copyTextToClipboard(urlVal, 'Tautan Layar Pelanggan berhasil disalin!', inputEl);
  });
  el('btnLaunchSecondScreen')?.addEventListener('click', async () => {
    if (typeof window.PresentationRequest !== 'function') return;
    try {
      const pairing = await refreshCustomerDisplayPairing();
      const targetPath = pairing?.displayPath || state.displayPath || `/customer-display?channel=${encodeURIComponent(state.displayChannel)}`;
      const req = new window.PresentationRequest([targetPath]);
      await req.start();
      showToast('Layar Pelanggan berhasil ditampilkan ke monitor eksternal.', 'success');
    } catch (err) {
      if (err?.name !== 'AbortError') {
        showToast('Monitor eksternal tidak dipilih atau tidak tersedia. Gunakan tombol Buka Tab Baru.', 'info');
      }
    }
  });

  // PWA Install & Update Controls
  el('btnLoginInstallApp')?.addEventListener('click', triggerPwaInstall);
  el('btnHeaderInstall')?.addEventListener('click', triggerPwaInstall);
  el('btnSettingsInstallApp')?.addEventListener('click', triggerPwaInstall);
  el('btnSettingsCheckUpdate')?.addEventListener('click', checkForPwaUpdate);
  el('btnApplyPwaUpdate')?.addEventListener('click', applyPendingPwaUpdate);
  el('btnClosePwaInstallModal')?.addEventListener('click', () => el('pwaInstallModal').classList.add('hidden'));
  el('btnOkPwaInstallModal')?.addEventListener('click', () => el('pwaInstallModal').classList.add('hidden'));

  const modalIds = ['productModal', 'userEditModal', 'receiptModal', 'stockModal', 'printerModal', 'txDetailModal', 'customerDisplayModal', 'pwaInstallModal'];
  modalIds.forEach((mId) => {
    const overlay = el(mId);
    if (!overlay) return;
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) overlay.classList.add('hidden');
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      modalIds.forEach((mId) => el(mId)?.classList.add('hidden'));
      const qrisOverlay = el('qrisPaymentModal');
      if (qrisOverlay && !qrisOverlay.classList.contains('hidden')) {
        cancelActiveQrisModal();
      }
    }
  });

  window.addEventListener('storage', (e) => {
    const sbKey = getSupabaseProjectStorageKey();
    const isSbAuthKey = sbKey ? e.key === sbKey : Boolean(e.key && /^sb-.*-auth-token$/i.test(e.key));
    if (!isSbAuthKey) return;
    if (!e.newValue) {
      if (state.authStatus === 'authenticated' && !state.isManualLoggingOut) {
        resetToLoginScreen({ skipBrandingReload: false });
      }
    } else if (state.authStatus === 'unauthenticated' && !state.isHandlingLoginTransition) {
      restoreSession(true);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.authStatus === 'authenticated') {
      refreshActiveSession()
        .then(async (res) => {
          if (res?.status === 'unauthenticated' && state.authStatus === 'authenticated') {
            await supabaseClient?.auth.signOut({ scope: 'local' }).catch(() => {});
            resetToLoginScreen({ sessionExpiredNotice: true });
          }
        })
        .catch(() => {});
    }
  });

  initPwaExperience();
  cleanupLegacyPosTokenStorage();
  try {
    const pubRes = await loadPublicStoreBranding({ deferTurnstile: true });
    const isAuthenticated = await restoreSession(true);
    if (!isAuthenticated) {
      if (!pubRes?.ok) {
        showToast(
          pubRes?.error?.message || 'Gagal terhubung ke server/database. Silakan muat ulang halaman.',
          'warning',
          5000
        );
      }
      if (state.turnstileEnabled) {
        initLoginTurnstile();
      }
    } else {
      state.adminSetupStatus = 'exists';
    }
  } finally {
    hideSplashScreen();
  }
}

// --- PWA INSTALL, UPDATES, SPLASH & CONNECTIVITY ---
function hideSplashScreen() {
  const splash = el('pwaSplashScreen');
  if (!splash) return;
  splash.classList.add('fade-out');
  setTimeout(() => {
    splash.remove();
  }, 320);
}

function checkStandaloneMode() {
  const matchesStandalone =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(display-mode: standalone)').matches;
  return Boolean(matchesStandalone || window.navigator.standalone === true);
}

function getPlatformKind() {
  const ua = (navigator.userAgent || '').toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  if (/android/.test(ua)) return 'android';
  return 'desktop';
}

function syncPwaInstallUi() {
  state.isPwaStandalone = checkStandaloneMode();
  document.body.classList.toggle('pwa-standalone', state.isPwaStandalone);

  const showInstall = !state.isPwaStandalone;
  el('loginInstallBanner')?.classList.toggle('hidden', !showInstall);
  el('btnHeaderInstall')?.classList.toggle('hidden', !showInstall);
  el('btnSettingsInstallApp')?.classList.toggle('hidden', !showInstall);

  const hasPrompt = Boolean(state.deferredInstallPrompt);
  const labelText = hasPrompt ? '📲 Install App' : '📲 Cara Install';
  if (el('btnHeaderInstall')) el('btnHeaderInstall').textContent = labelText;
  if (el('btnLoginInstallApp')) el('btnLoginInstallApp').textContent = hasPrompt ? 'Install App' : 'Panduan Install';

  const statusEl = el('pwaSettingsStatus');
  if (statusEl) {
    if (state.isPwaStandalone) {
      statusEl.textContent = '✅ Aplikasi sudah terpasang dan berjalan dalam mode Standalone.';
    } else if (hasPrompt) {
      statusEl.textContent = '📲 Aplikasi siap di-install langsung ke layar utama perangkat Anda.';
    } else {
      statusEl.textContent = '🌐 Berjalan di browser. Anda dapat memasang aplikasi ini ke layar utama melalui tombol di bawah.';
    }
  }
}

function openPwaInstallGuide() {
  const kind = getPlatformKind();
  el('guideIos')?.classList.toggle('active-platform', kind === 'ios');
  el('guideAndroid')?.classList.toggle('active-platform', kind === 'android');
  el('guideDesktop')?.classList.toggle('active-platform', kind === 'desktop');
  el('pwaInstallModal')?.classList.remove('hidden');
}

async function triggerPwaInstall() {
  if (state.isPwaStandalone) {
    showToast('Aplikasi sudah terpasang di perangkat ini.', 'info');
    return;
  }
  const promptEvent = state.deferredInstallPrompt;
  if (!promptEvent) {
    openPwaInstallGuide();
    return;
  }
  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    if (choice?.outcome === 'accepted') {
      state.deferredInstallPrompt = null;
      showToast('POS System sedang dipasang ke perangkat Anda!', 'success');
    } else {
      showToast('Instalasi dibatalkan. Anda dapat meng-install kapan saja.', 'info');
    }
  } catch {
    openPwaInstallGuide();
  } finally {
    syncPwaInstallUi();
  }
}

function applyPendingPwaUpdate() {
  if (state.waitingSw) {
    state.manualSwUpdateRequested = true;
    state.waitingSw.postMessage({ type: 'SKIP_WAITING' });
    el('pwaUpdateBanner')?.classList.add('hidden');
  }
}

async function checkForPwaUpdate() {
  if (!state.swRegistration) {
    showToast('Service Worker belum aktif di browser ini.', 'info');
    return;
  }
  try {
    setLoading(true);
    await state.swRegistration.update();
    if (state.waitingSw || state.swRegistration.waiting) {
      state.waitingSw = state.waitingSw || state.swRegistration.waiting;
      el('pwaUpdateBanner')?.classList.remove('hidden');
      showToast('Versi terbaru ditemukan! Klik Perbarui untuk memuat.', 'info');
    } else {
      showToast('Aplikasi sudah menggunakan versi terbaru.', 'success');
    }
  } catch {
    showToast('Gagal memeriksa pembaruan. Periksa koneksi internet.', 'warning');
  } finally {
    setLoading(false);
  }
}

function shouldAllowSafeSwReload() {
  if (state.isCheckingOut || state.activeQrisIntent) return false;
  try {
    const last = Number(window.sessionStorage?.getItem(POS_SW_RELOAD_GUARD_KEY) || 0);
    if (Date.now() - last < 30_000) return false;
    window.sessionStorage?.setItem(POS_SW_RELOAD_GUARD_KEY, String(Date.now()));
  } catch {
    return false;
  }
  return true;
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;

  let refreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (refreshing || state.isCheckingOut || state.activeQrisIntent) return;
    if (state.manualSwUpdateRequested) {
      refreshing = true;
      window.location.reload();
      return;
    }
    if (state.authStatus !== 'authenticated' && shouldAllowSafeSwReload()) {
      refreshing = true;
      window.location.reload();
    }
  });

  navigator.serviceWorker
    .register('/sw.js', { scope: '/', updateViaCache: 'none' })
    .then((registration) => {
      state.swRegistration = registration;

      if (registration.waiting) {
        state.waitingSw = registration.waiting;
        if (!state.isCheckingOut && !state.activeQrisIntent) {
          registration.waiting.postMessage({ type: 'SKIP_WAITING' });
        } else {
          el('pwaUpdateBanner')?.classList.remove('hidden');
        }
      }

      registration.addEventListener('updatefound', () => {
        const installing = registration.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) {
            state.waitingSw = installing;
            if (state.authStatus !== 'authenticated' && !state.isCheckingOut) {
              installing.postMessage({ type: 'SKIP_WAITING' });
            } else {
              el('pwaUpdateBanner')?.classList.remove('hidden');
            }
          }
        });
      });

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          registration.update().catch(() => {});
        }
      });
    })
    .catch((err) => {
      console.warn('Service Worker registration skipped:', err?.message || err);
    });
}

function initConnectivityBanner() {
  const banner = el('offlineBanner');
  if (!banner) return;
  const syncOnlineState = (notify = false) => {
    const online = navigator.onLine;
    banner.classList.toggle('hidden', online);
    if (notify) {
      showToast(
        online ? 'Koneksi internet tersambung kembali.' : 'Koneksi internet terputus.',
        online ? 'success' : 'warning'
      );
    }
  };
  syncOnlineState(false);
  window.addEventListener('online', () => syncOnlineState(true));
  window.addEventListener('offline', () => syncOnlineState(true));
}

function initPwaExperience() {
  syncPwaInstallUi();
  initConnectivityBanner();
  registerServiceWorker();

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    syncPwaInstallUi();
  });

  window.addEventListener('appinstalled', () => {
    state.deferredInstallPrompt = null;
    state.isPwaStandalone = true;
    syncPwaInstallUi();
    showToast('POS System berhasil dipasang ke perangkat!', 'success');
  });

  if (typeof window.matchMedia === 'function') {
    const displayModeQuery = window.matchMedia('(display-mode: standalone)');
    if (typeof displayModeQuery.addEventListener === 'function') {
      displayModeQuery.addEventListener('change', syncPwaInstallUi);
    } else if (typeof displayModeQuery.addListener === 'function') {
      displayModeQuery.addListener(syncPwaInstallUi);
    }
  }
}

boot();
