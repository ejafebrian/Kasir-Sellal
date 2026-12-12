import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initializeApp, getApps, getApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const configPath = path.resolve(__dirname, '../firebase-applet-config.json');

export const firebaseConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

const adminApp = getApps().length
  ? getApp()
  : initializeApp({ projectId: firebaseConfig.projectId });

const adminAuth = getAuth(adminApp);

export const SERVER_TIME = Symbol('SERVER_TIME');

const DATABASE_ID = firebaseConfig.firestoreDatabaseId || '(default)';
const DOCS_BASE = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/${DATABASE_ID}/documents`;

export async function verifyFirebaseIdToken(idToken) {
  return adminAuth.verifyIdToken(idToken);
}

export function toFsValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val)
      ? { integerValue: String(val) }
      : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (val instanceof Date) return { timestampValue: val.toISOString() };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map((item) => toFsValue(item)) } };
  }
  if (typeof val === 'object') {
    if (val.__timestampValue) {
      return { timestampValue: val.__timestampValue };
    }
    return { mapValue: { fields: toFsFields(val) } };
  }
  return { stringValue: String(val) };
}

export function toFsFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === SERVER_TIME) continue;
    fields[k] = toFsValue(v);
  }
  return fields;
}

export function fromFsValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return v.stringValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) {
    return (v.arrayValue.values || []).map((item) => fromFsValue(item));
  }
  if ('mapValue' in v) {
    return fromFsFields(v.mapValue.fields || {});
  }
  return null;
}

export function fromFsFields(fields = {}) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = fromFsValue(v);
  }
  return out;
}

export function docName(relativePath) {
  const clean = relativePath.replace(/^\/+/, '');
  return `projects/${firebaseConfig.projectId}/databases/${DATABASE_ID}/documents/${clean}`;
}

export function docIdFromName(fullName = '') {
  const parts = fullName.split('/');
  return parts[parts.length - 1] || '';
}

async function fsFetch(idToken, url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(json?.error?.message || `Firestore error (${res.status})`);
    err.status = res.status;
    err.code = json?.error?.status || 'FIRESTORE_ERROR';
    err.details = json;
    throw err;
  }
  return json;
}

export async function fsGet(idToken, relativePath) {
  const clean = relativePath.replace(/^\/+/, '');
  try {
    const doc = await fsFetch(idToken, `${DOCS_BASE}/${clean}`, { method: 'GET' });
    return {
      exists: true,
      id: docIdFromName(doc.name),
      name: doc.name,
      updateTime: doc.updateTime,
      createTime: doc.createTime,
      rawFields: doc.fields || {},
      data: fromFsFields(doc.fields || {}),
    };
  } catch (err) {
    if (err.status === 404) {
      return { exists: false, id: docIdFromName(clean), data: null };
    }
    throw err;
  }
}

export async function fsList(idToken, collectionPath, pageSize = 200) {
  const clean = collectionPath.replace(/^\/+/, '');
  const items = [];
  let pageToken = '';
  do {
    const qs = new URLSearchParams({ pageSize: String(pageSize) });
    if (pageToken) qs.set('pageToken', pageToken);
    const json = await fsFetch(idToken, `${DOCS_BASE}/${clean}?${qs.toString()}`, {
      method: 'GET',
    });
    for (const doc of json.documents || []) {
      items.push({
        id: docIdFromName(doc.name),
        name: doc.name,
        updateTime: doc.updateTime,
        createTime: doc.createTime,
        rawFields: doc.fields || {},
        data: fromFsFields(doc.fields || {}),
      });
    }
    pageToken = json.nextPageToken || '';
  } while (pageToken);
  return items;
}

export async function fsQuery(idToken, structuredQuery) {
  const rows = await fsFetch(idToken, `${DOCS_BASE}:runQuery`, {
    method: 'POST',
    body: JSON.stringify({ structuredQuery }),
  });
  const items = [];
  for (const row of rows || []) {
    if (!row.document) continue;
    const doc = row.document;
    items.push({
      id: docIdFromName(doc.name),
      name: doc.name,
      updateTime: doc.updateTime,
      createTime: doc.createTime,
      rawFields: doc.fields || {},
      data: fromFsFields(doc.fields || {}),
    });
  }
  return items;
}

export function buildWrite(relativePath, data, options = {}) {
  const fields = toFsFields(data);
  if (options.preserveCreatedAtRaw) {
    fields.createdAt = options.preserveCreatedAtRaw;
  }
  const updateTransforms = [];
  if (data.createdAt === SERVER_TIME) {
    updateTransforms.push({ fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' });
  }
  if (data.updatedAt === SERVER_TIME) {
    updateTransforms.push({ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' });
  }
  const write = {
    update: {
      name: docName(relativePath),
      fields,
    },
  };
  if (updateTransforms.length > 0) {
    write.updateTransforms = updateTransforms;
  }
  if (options.currentDocument) {
    write.currentDocument = options.currentDocument;
  }
  return write;
}

export async function fsCommit(idToken, writes) {
  return fsFetch(idToken, `${DOCS_BASE}:commit`, {
    method: 'POST',
    body: JSON.stringify({ writes }),
  });
}

export async function fsDelete(idToken, relativePath) {
  const clean = relativePath.replace(/^\/+/, '');
  return fsFetch(idToken, `${DOCS_BASE}/${clean}`, { method: 'DELETE' });
}
