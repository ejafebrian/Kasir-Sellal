import crypto from 'crypto';
import { verifyFirebaseIdToken } from './_firebase.js';

const EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');
function getSessionSecret() {
  return process.env.SESSION_SECRET || EPHEMERAL_SECRET;
}

export function hashPassword(plainPassword) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plainPassword), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(plainPassword, storedHash) {
  if (!storedHash || typeof storedHash !== 'string' || !storedHash.includes(':')) {
    return false;
  }
  const [salt, originalHex] = storedHash.split(':');
  if (!salt || !originalHex) return false;
  const derived = crypto.scryptSync(String(plainPassword), salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

export function signPosToken({ username, displayName, role, firebaseUid }) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    username,
    displayName,
    role,
    firebaseUid,
    iat: now,
    exp: now + 60 * 60 * 12,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyPosToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return null;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8'));
    if (!payload || !payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export async function requireFirebaseAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ message: 'Autentikasi cloud diperlukan. Silakan hubungkan akun Google.' });
    }
    const idToken = authHeader.slice(7).trim();
    if (!idToken) {
      return res.status(401).json({ message: 'Token cloud tidak valid.' });
    }
    const decoded = await verifyFirebaseIdToken(idToken);
    if (!decoded.email_verified) {
      return res.status(403).json({ message: 'Email Google harus terverifikasi.' });
    }
    req.idToken = idToken;
    req.firebaseUser = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ message: 'Sesi cloud berakhir atau tidak valid. Silakan login Google ulang.' });
  }
}

export async function requirePosAuth(req, res, next) {
  requireFirebaseAuth(req, res, () => {
    const posToken = req.headers['x-pos-token'];
    const posUser = verifyPosToken(posToken);
    if (!posUser || posUser.firebaseUid !== req.firebaseUser.uid) {
      return res.status(401).json({ message: 'Sesi kasir berakhir. Silakan login kembali.' });
    }
    req.posUser = posUser;
    next();
  });
}

export async function requirePosAdmin(req, res, next) {
  requirePosAuth(req, res, () => {
    if (req.posUser.role !== 'Admin') {
      return res.status(403).json({ message: 'Akses ditolak. Fitur ini khusus Admin.' });
    }
    next();
  });
}

export function isValidDocId(val) {
  return typeof val === 'string' && val.length >= 1 && val.length <= 128 && /^[a-zA-Z0-9_\-]+$/.test(val);
}
