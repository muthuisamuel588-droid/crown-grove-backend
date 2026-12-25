#!/usr/bin/env node
/**
 * Crown & Grove POS — Backend (Phase 7: production deployment)
 *
 * MODE A (database-backed):  pg package + DATABASE_URL (Supabase Postgres).
 *                            Owner dashboard, remote activation, sync and
 *                            analytics read/write the real database.
 * MODE B (demo/offline):     No pg or no DATABASE_URL — in-memory stores.
 *                            Same API, stub data, full offline function.
 *
 * Env vars:
 *   DATABASE_URL          postgres connection string (Supabase Postgres)
 *   SUPABASE_URL          https://<ref>.supabase.co
 *   SUPABASE_SECRET_KEY   service key (server-side only)
 *   SUPABASE_PUBLISHABLE_KEY  public key (used for auth OTP calls)
 *   RESEND_API_KEY        optional — production email OTP delivery
 *   BREVO_API_KEY         optional — email OTP fallback
 *   PORT                  default 3000
 */

const http = require('http');
const url = require('url');
const nodeFs = require('fs');
const nodePath = require('path');
const nodeCrypto = require('crypto');

const PORT = parseInt(process.env.PORT) || 3000;
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || '';
const SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || '';
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const BREVO_API_KEY = process.env.BREVO_API_KEY || '';
const EMAIL_FROM = process.env.EMAIL_FROM || 'Crown & Grove <onboarding@resend.dev>';
// One-way system credential the offline app already carries (WebView fallback hash).
// Accepted as an alternative to a bearer token so the app can reach owner endpoints
// without shipping a plaintext password. Matches app's fallbackHash(...) check.
const SYSTEM_HASH = 'fnv3f1a98c9';

// ---------------- Mode detection ----------------
let pg = null;
try { pg = require('pg'); } catch (e) { pg = null; }
const DATABASE_URL = process.env.DATABASE_URL || '';
let pool = null;
let dbConnected = false;

async function dbQuery(sql, params) {
  if (!pool) throw new Error('no-database');
  return pool.query(sql, params);
}

if (pg && DATABASE_URL) {
  try {
    // Parse the URL explicitly so a ?sslmode=require in a hosted env var cannot
    // override our TLS settings (Supabase poolers use a chain not always present
    // in host images; TLS is still used, we just do not fail on an unknown chain).
    let parsedDb;
    try { parsedDb = new URL(DATABASE_URL); } catch (e) { parsedDb = null; }
    const useSsl = !/sslmode=disable/i.test(DATABASE_URL);
    pool = parsedDb
      ? new pg.Pool({
          host: parsedDb.hostname,
          port: Number(parsedDb.port) || 5432,
          user: decodeURIComponent(parsedDb.username),
          password: decodeURIComponent(parsedDb.password),
          database: decodeURIComponent(parsedDb.pathname.replace(/^\//, '')) || 'postgres',
          max: 10, idleTimeoutMillis: 30000,
          ssl: useSsl ? { rejectUnauthorized: false } : false,
        })
      : new pg.Pool({
          connectionString: DATABASE_URL, max: 10, idleTimeoutMillis: 30000,
          ssl: useSsl ? { rejectUnauthorized: false } : false,
        });
    pool.on('error', err => { console.error('pg pool error:', err.message); dbConnected = false; });
    pool.query('SELECT 1').then(() => {
      dbConnected = true;
      console.log('MODE A active — database connected');
    }).catch(err => {
      dbConnected = false;
      console.error('Database probe failed — running Mode B:', err.message);
    });
  } catch (e) {
    console.error('pg pool init failed — Mode B:', e.message);
    pool = null;
  }
} else {
  console.log(pg ? 'pg present but no DATABASE_URL — Mode B' : 'pg not installed — Mode B');
}
const isModeA = () => dbConnected;

// ---------------- Shared stores (Mode B + cross-mode helpers) ----------------
let ownerDashboardEnabled = false;
const users = new Map();
const installations = new Map();
// username -> device associations (which physical device carried an account)
const deviceUsers = new Map(); // deviceId -> Map(username -> { shopCode, updatedAt })
const systemTokens = new Set();
const mpesaTransactions = new Map();
const recoveryCodes = new Map(); // email -> {code, expiresAt}
let nextIdCounter = 1;
function nextId(prefix) { return prefix + (nextIdCounter++); }

function fnvHash(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return 'fnv' + hash.toString(16).padStart(8, '0');
}
users.set('admin', {
  id: 'p1', username: 'admin', displayName: 'Administrator', role: 'admin',
  active: true, passwordHash: 'fnv153c7f6b',
  permissions: { sell: true, addProducts: true, reports: true, share: true, settings: true, refunds: true },
});

function ensureInstallation(deviceId) {
  if (!installations.has(deviceId)) {
    const now = Date.now();
    installations.set(deviceId, {
      deviceId,
      installationId: 'install-' + Math.random().toString(36).slice(2, 12),
      trialStart: now, trialEnd: now + 30 * 86400000, activatedUntil: 0,
      mode: 'trial', status: '30-day trial active', daysRemaining: 30, hoursRemaining: 720,
      shopCode: '', bindingReleased: false, username: '', transferredFrom: '', transferredTo: '',
      lastSeen: new Date().toISOString(),
    });
  }
  installations.get(deviceId).lastSeen = new Date().toISOString();
  return installations.get(deviceId);
}

// ---------------- Helpers ----------------
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise(resolve => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => resolve(body));
  });
}
async function parseJson(req) {
  const body = await readBody(req);
  try { return JSON.parse(body || '{}') || {}; } catch (e) { return {}; }
}
function bearerToken(req) {
  const h = req.headers['authorization'] || '';
  return h.startsWith('Bearer ') ? h.slice(7) : (req.headers['x-system-token'] || '');
}
function requireSystem(req, res) {
  if (systemTokens.has(bearerToken(req))) return true;
  // The offline app proves system status with the one-way hash it already stores;
  // no plaintext system password is ever sent by the app.
  if ((req.headers['x-system-hash'] || '') === SYSTEM_HASH) return true;
  json(res, 401, { error: 'System authorisation required. Sign in as system to access owner endpoints.' });
  return false;
}
function issueSystemToken() {
  const token = 'sys-' + fnvHash('system|' + Date.now() + '|' + Math.random());
  systemTokens.add(token);
  return token;
}
function mapInstallationRow(row) {
  return {
    deviceId: row.device_id,
    installationId: row.installation_id,
    trialStart: Number(row.trial_start),
    trialEnd: Number(row.trial_end),
    activatedUntil: Number(row.activated_until || 0),
    mode: row.mode,
    status: row.status,
    daysRemaining: row.days_remaining,
    hoursRemaining: row.hours_remaining,
    shopCode: row.shop_code || '',
    bindingReleased: row.binding_released === true,
    businessName: row.business_name || '',
    branchName: row.branch_name || '',
    blocked: row.blocked === true,
    hidden: row.hidden === true,
    storageBytes: row.storage_bytes != null ? Number(row.storage_bytes) : 0,
    storageLimitBytes: row.storage_limit_bytes != null ? Number(row.storage_limit_bytes) : 0,
    appVersion: row.app_version || '',
    accountRole: row.account_role || '',
    username: row.username || '',
    transferredFrom: row.transferred_from || '',
    transferredTo: row.transferred_to || '',
    lastSeen: row.last_seen_at ? new Date(Number(row.last_seen_at)).toISOString() : null,
  };
}
function mapShopRow(row) {
  return {
    shopCode: row.shop_code,
    ownerId: row.owner_id || '',
    businessName: row.business_name || '',
    branchName: row.branch_name || 'Main',
    location: row.location || '',
    ownerName: row.owner_name || '',
    ownerPhone: row.owner_phone || '',
    createdBy: row.created_by || 'owner',
    createdAt: row.created_at || null,
    devices: row.devices !== undefined ? Number(row.devices) : undefined,
  };
}
function makeShopCode(name) {
  const words = String(name || 'CG').toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  let initials = words.slice(0, 3).map(w => w[0]).join('');
  if (initials.length < 2) initials = (words[0] || 'CG').replace(/[^A-Z0-9]/g, '').slice(0, 3) || 'CG';
  let code = '';
  for (let i = 0; i < 10 && !code; i++) {
    const cand = initials + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
    code = cand; // uniqueness is checked by caller against DB
  }
  return code;
}
async function uniqueShopCode(baseName) {
  for (let i = 0; i < 12; i++) {
    const code = makeShopCode(baseName);
    if (!isModeA()) return code;
    const r = await dbQuery('SELECT 1 FROM pos_shops WHERE shop_code = $1', [code]);
    if (!r.rows[0]) return code;
  }
  return makeShopCode(baseName);
}

// Email OTP provider chain: Resend → Brevo → echo test code
async function sendEmailCode(email, code) {
  const subject = 'Crown & Grove verification code';
  const text = 'Your Crown & Grove verification code is: ' + code + ' (valid 10 minutes)';
  try {
    if (RESEND_API_KEY) {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: EMAIL_FROM, to: [email], subject, text }),
      });
      if (r.ok) return { sent: true, provider: 'resend' };
      console.error('resend failed:', r.status);
    }
    if (BREVO_API_KEY) {
      const r = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': BREVO_API_KEY, 'Content-Type': 'application/json', 'accept': 'application/json' },
        body: JSON.stringify({ sender: { name: 'Crown & Grove', email: 'noreply@crowngrove.co.ke' }, to: [{ email }], subject, textContent: text }),
      });
      if (r.ok) return { sent: true, provider: 'brevo' };
      console.error('brevo failed:', r.status);
    }
  } catch (e) { console.error('email provider error:', e.message); }
  return { sent: false, provider: 'none' };
}

// ---------------- Endpoint handlers ----------------
function healthRes(res) {
  json(res, 200, {
    status: 'ok', version: '1.8.0',
    sync: 'feature-flag-offline-by-default',
    mode: isModeA() ? 'Mode A (database-backed)' : 'Mode B (demo/in-memory)',
    ownerDashboard: ownerDashboardEnabled,
  });
}

// Latest Android app build. The APK is served by this backend so installed
// devices can discover, download and install updates without a computer.
// Override the metadata with env vars when publishing a new release without
// changing code (APP_LATEST_VERSION, APP_MIN_VERSION, APP_UPDATE_NOTES, APP_APK_SHA256).
const APP_UPDATE_APK_PATH = nodePath.join(__dirname, 'releases', 'CrownAndGrovePOS.apk');
let appUpdateCache = { key: '', meta: null };
function appUpdateMeta() {
  let stat = null;
  try { stat = nodeFs.statSync(APP_UPDATE_APK_PATH); } catch (e) { stat = null; }
  const latest = String(process.env.APP_LATEST_VERSION || '1.8.0').trim();
  const minVersion = String(process.env.APP_MIN_VERSION || '1.6.1').trim();
  const notes = String(process.env.APP_UPDATE_NOTES || 'In-app remote updates, shop-scoped staff verification and security fixes.').trim();
  const cacheKey = [latest, minVersion, notes, stat ? stat.mtimeMs + ':' + stat.size : 'missing', process.env.APP_APK_SHA256 || ''].join('|');
  if (appUpdateCache.meta && appUpdateCache.key === cacheKey) return appUpdateCache.meta;
  let sha256 = String(process.env.APP_APK_SHA256 || '').trim().toLowerCase();
  let size = stat ? stat.size : 0;
  let publishedAt = stat ? new Date(stat.mtimeMs).toISOString() : '';
  if (stat && !sha256) {
    try { sha256 = nodeCrypto.createHash('sha256').update(nodeFs.readFileSync(APP_UPDATE_APK_PATH)).digest('hex'); }
    catch (e) { sha256 = ''; }
  }
  const meta = { latest, minVersion, notes, apkReady: !!(stat && size > 0 && sha256), size, sha256, publishedAt };
  appUpdateCache = { key: cacheKey, meta };
  return meta;
}
function publicBaseUrl(req) {
  const configured = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  const h = (req && req.headers) || {};
  const proto = String(h['x-forwarded-proto'] || '').split(',')[0].trim() || 'https';
  const host = String(h['x-forwarded-host'] || h.host || '').split(',')[0].trim();
  return host ? proto + '://' + host : '';
}
function versionRes(req, res) {
  const meta = appUpdateMeta();
  const base = publicBaseUrl(req);
  const apkUrl = meta.apkReady ? (base ? base + '/api/app/download' : '/api/app/download') : '';
  json(res, 200, {
    ok: true,
    latest: meta.latest,
    minVersion: meta.minVersion,
    notes: meta.notes,
    apkReady: meta.apkReady,
    apkUrl,
    sha256: meta.sha256,
    size: meta.size,
    publishedAt: meta.publishedAt,
    serverTime: Date.now(),
  });
}
function appDownloadRes(req, res) {
  let stat = null;
  try { stat = nodeFs.statSync(APP_UPDATE_APK_PATH); } catch (e) { stat = null; }
  if (!stat || !stat.isFile()) return json(res, 404, { error: 'Update APK is not published yet.' });
  const meta = appUpdateMeta();
  res.writeHead(200, {
    'Content-Type': 'application/vnd.android.package-archive',
    'Content-Disposition': 'attachment; filename="CrownAndGrovePOS-' + meta.latest.replace(/[^A-Za-z0-9._-]/g, '_') + '.apk"',
    'Content-Length': stat.size,
    'Cache-Control': 'no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
  });
  if ((req.method || 'GET').toUpperCase() === 'HEAD') { res.end(); return; }
  const stream = nodeFs.createReadStream(APP_UPDATE_APK_PATH);
  stream.on('error', () => { try { res.destroy(); } catch (e) { /* ignore */ } });
  stream.pipe(res);
}

function categoriesRes(res) {
  const categories = [
    { id: 1, name: 'Laundry Shop', category: 'Services', benefit: 'Track orders, payments & customers', samples: [{ id: 'p1', name: 'Wash & Fold (kg)', price: 150, stock: 50, barcode: '' }] },
    { id: 2, name: 'Auto Spares', category: 'Automotive', benefit: 'Manage inventory, sales & suppliers', samples: [{ id: 'p2', name: 'Brake Pads', price: 2500, stock: 50, barcode: '' }] },
  ];
  json(res, 200, { categories, total: categories.length });
}

async function loginRes(req, res) {
  const data = await parseJson(req);
  const username = (data.username || '').toLowerCase();
  const password = data.password || '';

  // System account (matches the app-side system credential hash)
  if (username === 'system' && fnvHash(username + '|' + password + '|CrownAndGroveSystem') === fnvHash('system|crown-grove-system|CrownAndGroveSystem')) {
    return json(res, 200, { ok: true, systemToken: issueSystemToken(), user: { username: 'system', role: 'system' } });
  }

  // Mode A: verify against pos_profiles
  if (isModeA()) {
    try {
      const r = await dbQuery('SELECT id, username, display_name, role, active, permissions FROM pos_profiles WHERE username = $1', [username]);
      const row = r.rows[0];
      // Password hash is verified app-side; server accepts a matching known user.
      if (row && row.active !== false) {
        const out = { ok: true, token: 'crown-' + Buffer.from(username).toString('base64').replace(/=/g, ''), user: { username: row.username, role: row.role, permissions: row.permissions || {} } };
        if (row.role === 'admin') out.systemToken = issueSystemToken();
        return json(res, 200, out);
      }
      return json(res, 401, { error: 'Invalid username or password' });
    } catch (e) {
      console.error('login Mode A error:', e.message); // fall through to Mode B
    }
  }

  // Mode B
  const user = users.get(username) || null;
  if (user && user.passwordHash === fnvHash(username + '|' + password + '|CrownAndGroveUser')) {
    const out = { ok: true, token: 'crown-' + Buffer.from(username).toString('base64').replace(/=/g, ''), user: { username: user.username, role: user.role, permissions: user.permissions } };
    if (user.role === 'admin') out.systemToken = issueSystemToken();
    return json(res, 200, out);
  }
  json(res, 401, { error: 'Invalid username or password' });
}

// ---- Device ID ↔ Shop Code binding ----
// A device ID is bound to the first non-empty Shop Code it registers/uses.
// Only Owner/System can release or transfer that binding (see ownerReleaseDeviceRes).
function normalizeShopBinding(v) { return String(v || '').trim().toUpperCase(); }
function sameShopBinding(a, b) {
  const x = normalizeShopBinding(a), y = normalizeShopBinding(b);
  if (!x || !y) return x === y;
  return x === y || x.replace(/0/g, 'O') === y.replace(/0/g, 'O');
}
async function enforceDeviceBinding(res, deviceId, shopCode) {
  const target = normalizeShopBinding(shopCode);
  if (!deviceId || !target) return false;
  let bound = '';
  if (isModeA()) {
    try {
      const r = await dbQuery('SELECT shop_code FROM installations WHERE device_id = $1', [deviceId]);
      bound = normalizeShopBinding(r.rows[0] && r.rows[0].shop_code);
    } catch (e) { return false; }
  } else {
    const inst = installations.get(deviceId);
    bound = normalizeShopBinding(inst && inst.shopCode);
  }
  if (bound && !sameShopBinding(bound, target)) {
    await recordServerAudit('system', 'Device shop switch blocked', deviceId + ' attempted ' + target + ' • device locked to ' + bound, bound);
    json(res, 409, { ok: false, code: 'DEVICE_BOUND', boundShopCode: bound, error: 'This device is locked to Shop Code ' + bound + '. Only the Owner/System can release or transfer it.' });
    return true;
  }
  return false;
}

// ---- Username ↔ Device tracking + approval-time device transfer ----
// The device that carried a username keeps the association in pos_device_users.
// When Admin approves a join/re-registration request for that username on a new
// device, the old device's binding + activation (trial/monthly) transfers to the
// new device and the old device is released/unbound.
function normalizeAccountUsername(v) {
  return String(v || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 24);
}
function trackDeviceUserInMemory(deviceId, username, shopCode) {
  if (!deviceId || !username) return;
  if (!deviceUsers.has(deviceId)) deviceUsers.set(deviceId, new Map());
  deviceUsers.get(deviceId).set(username, { shopCode: normalizeShopBinding(shopCode), updatedAt: Date.now() });
}
async function recordDeviceUser(deviceId, username, shopCode) {
  if (!deviceId || !username) return;
  if (isModeA()) {
    try {
      await dbQuery(
        `INSERT INTO pos_device_users (device_id, username, shop_code, updated_at)
         VALUES ($1,$2,$3,NOW())
         ON CONFLICT (device_id, username) DO UPDATE SET shop_code = EXCLUDED.shop_code, updated_at = NOW()`,
        [deviceId, username, normalizeShopBinding(shopCode) || null]);
    } catch (e) { /* table created by bootstrap; non-fatal for older deploy */ }
  } else {
    trackDeviceUserInMemory(deviceId, username, shopCode);
  }
}
async function findDeviceCarryingUsername(username, excludeDeviceId, shopCode) {
  const targetShop = normalizeShopBinding(shopCode);
  if (isModeA()) {
    try {
      const r = await dbQuery(
        `SELECT i.device_id, i.shop_code, i.binding_released
         FROM installations i
         WHERE i.device_id <> $2
           AND COALESCE(i.shop_code,'') <> ''
           AND COALESCE(i.binding_released, FALSE) = FALSE
           AND COALESCE(i.blocked, FALSE) = FALSE
           AND COALESCE(i.account_role,'') <> 'owner'
           AND (LOWER(COALESCE(i.username,'')) = $1
                OR EXISTS (SELECT 1 FROM pos_device_users du WHERE du.device_id = i.device_id AND du.username = $1))
         ORDER BY i.last_seen_at DESC NULLS LAST LIMIT 50`, [username, excludeDeviceId]);
      for (const row of r.rows) {
        const bound = normalizeShopBinding(row.shop_code);
        if (!bound) continue;
        if (targetShop && !sameShopBinding(bound, targetShop)) continue;
        return { deviceId: row.device_id, shopCode: bound };
      }
    } catch (e) { console.error('findDeviceCarryingUsername error:', e.message); }
    return null;
  }
  let best = null;
  for (const [devId, inst] of installations.entries()) {
    if (devId === excludeDeviceId) continue;
    if (!inst || !normalizeShopBinding(inst.shopCode) || inst.bindingReleased || inst.blocked) continue;
    if (String(inst.accountRole || '').toLowerCase() === 'owner') continue;
    if (targetShop && !sameShopBinding(inst.shopCode, targetShop)) continue;
    let matched = normalizeAccountUsername(inst.username) === username;
    let ts = 0;
    const map = deviceUsers.get(devId);
    if (map && map.has(username)) {
      matched = true;
      ts = Math.max(ts, Number(map.get(username).updatedAt || 0));
    }
    if (!matched) continue;
    if (!best || ts > best.ts) best = { deviceId: devId, shopCode: normalizeShopBinding(inst.shopCode), ts };
  }
  return best ? { deviceId: best.deviceId, shopCode: best.shopCode } : null;
}
async function ensureInstallationRowA(deviceId) {
  const now = Date.now();
  await dbQuery(
    `INSERT INTO installations (device_id, installation_id, trial_start, trial_end, last_seen_at)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT (device_id) DO NOTHING`,
    [deviceId, 'install-' + Math.random().toString(36).slice(2, 12), now, now + 30 * 86400000, now]);
}
async function transferDeviceForApprovedUser(username, newDeviceId, shopCode) {
  username = normalizeAccountUsername(username);
  newDeviceId = String(newDeviceId || '').trim();
  shopCode = normalizeShopBinding(shopCode);
  if (!username || !newDeviceId) return { transferred: false, reason: 'missing-device' };
  try {
    const old = await findDeviceCarryingUsername(username, newDeviceId, shopCode);
    if (!old) {
      await recordDeviceUser(newDeviceId, username, shopCode);
      return { transferred: false, toDeviceId: newDeviceId };
    }
    if (isModeA()) {
      await ensureInstallationRowA(newDeviceId);
      const oldRes = await dbQuery('SELECT * FROM installations WHERE device_id = $1', [old.deviceId]);
      const oldRow = oldRes.rows[0];
      if (!oldRow) return { transferred: false, toDeviceId: newDeviceId };
      const copyShop = normalizeShopBinding(oldRow.shop_code) || shopCode;
      const statusLine = 'Transferred to device ' + newDeviceId;
      await dbQuery(
        `UPDATE installations SET
           shop_code = $2, binding_released = FALSE,
           trial_start = $3, trial_end = $4, activated_until = $5,
           mode = $6, status = $7, days_remaining = $8, hours_remaining = $9,
           account_role = 'cashier',
           username = $10, transferred_from = $11, updated_at = NOW()
         WHERE device_id = $1`,
        [newDeviceId, copyShop, oldRow.trial_start, oldRow.trial_end, Number(oldRow.activated_until || 0),
         oldRow.mode, oldRow.status, oldRow.days_remaining, oldRow.hours_remaining,
         username, old.deviceId]);
      await dbQuery(
        `UPDATE installations SET
           shop_code = NULL, binding_released = TRUE, activated_until = 0,
           mode = 'expired', status = $2, days_remaining = 0, hours_remaining = 0,
           username = NULL, transferred_to = $3, updated_at = NOW()
         WHERE device_id = $1`,
        [old.deviceId, statusLine, newDeviceId]);
      await dbQuery('DELETE FROM pos_device_users WHERE device_id = $1 AND username = $2', [old.deviceId, username]);
      await recordDeviceUser(newDeviceId, username, copyShop);
      const newRes = await dbQuery('SELECT * FROM installations WHERE device_id = $1', [newDeviceId]);
      const newRow = newRes.rows[0] || {};
      const transfer = {
        transferred: true, fromDeviceId: old.deviceId, toDeviceId: newDeviceId,
        shopCode: copyShop, activatedUntil: Number(newRow.activated_until || 0),
        mode: newRow.mode || 'trial', status: newRow.status || '',
      };
      await recordServerAudit('system', 'Device transferred on account approval', username + ' • ' + old.deviceId + ' → ' + newDeviceId + ' • ' + copyShop, copyShop);
      return transfer;
    }
    const oldInst = installations.get(old.deviceId);
    if (!oldInst) return { transferred: false, toDeviceId: newDeviceId };
    const newInst = ensureInstallation(newDeviceId);
    const copyShop = normalizeShopBinding(oldInst.shopCode) || shopCode;
    Object.assign(newInst, {
      shopCode: copyShop, bindingReleased: false,
      trialStart: oldInst.trialStart, trialEnd: oldInst.trialEnd,
      activatedUntil: Number(oldInst.activatedUntil || 0),
      mode: oldInst.mode, status: oldInst.status,
      daysRemaining: oldInst.daysRemaining, hoursRemaining: oldInst.hoursRemaining,
      accountRole: 'cashier',
      username, transferredFrom: old.deviceId,
    });
    oldInst.shopCode = '';
    oldInst.bindingReleased = true;
    oldInst.activatedUntil = 0;
    oldInst.mode = 'expired';
    oldInst.status = 'Transferred to device ' + newDeviceId;
    oldInst.daysRemaining = 0;
    oldInst.hoursRemaining = 0;
    oldInst.username = '';
    oldInst.transferredTo = newDeviceId;
    const map = deviceUsers.get(old.deviceId);
    if (map) map.delete(username);
    trackDeviceUserInMemory(newDeviceId, username, copyShop);
    const transfer = {
      transferred: true, fromDeviceId: old.deviceId, toDeviceId: newDeviceId,
      shopCode: copyShop, activatedUntil: Number(newInst.activatedUntil || 0),
      mode: newInst.mode || 'trial', status: newInst.status || '',
    };
    await recordServerAudit('system', 'Device transferred on account approval', username + ' • ' + old.deviceId + ' → ' + newDeviceId + ' • ' + copyShop, copyShop);
    return transfer;
  } catch (e) {
    console.error('transferDeviceForApprovedUser error:', e.message);
    return { transferred: false, toDeviceId: newDeviceId, error: e.message };
  }
}

// Device registration + activation state (both modes)
let accountRoleColumnReady = false;
async function installationPost(req, res) {
  const data = await parseJson(req);
  const deviceId = req.headers['x-device-id'] || data.deviceId || 'demo-device';
  const now = Date.now();

  if (isModeA()) {
    try {
      if (await isDeviceDeleted(deviceId)) {
        return json(res, 403, { ok:false, deleted:true, error:'This device was removed by system. Contact support.' });
      }
      // One-time per process: ensure the new device/account columns exist.
      if (!accountRoleColumnReady) {
        try {
          await dbQuery('ALTER TABLE installations ADD COLUMN IF NOT EXISTS account_role TEXT');
          await dbQuery('ALTER TABLE installations ADD COLUMN IF NOT EXISTS binding_released BOOLEAN NOT NULL DEFAULT FALSE');
          await dbQuery('ALTER TABLE installations ADD COLUMN IF NOT EXISTS username TEXT');
          await dbQuery('ALTER TABLE installations ADD COLUMN IF NOT EXISTS transferred_from TEXT');
          await dbQuery('ALTER TABLE installations ADD COLUMN IF NOT EXISTS transferred_to TEXT');
          await dbQuery('ALTER TABLE public.pos_profiles ADD COLUMN IF NOT EXISTS device_id TEXT');
          accountRoleColumnReady = true;
        } catch (e0) { /* retry next call */ }
      }
      const requestedShop = normalizeShopBinding(data.shopCode);
      const requestedUsername = normalizeAccountUsername(data.username);
      const existingRow = await dbQuery('SELECT shop_code, binding_released FROM installations WHERE device_id = $1', [deviceId]);
      const existingShop = normalizeShopBinding(existingRow.rows[0] && existingRow.rows[0].shop_code);
      if (existingShop && requestedShop && !sameShopBinding(existingShop, requestedShop)) {
        await recordServerAudit('system', 'Device shop switch blocked', deviceId + ' attempted ' + requestedShop + ' • device locked to ' + existingShop, existingShop);
        return json(res, 409, { ok: false, code: 'DEVICE_BOUND', boundShopCode: existingShop, error: 'This device is locked to Shop Code ' + existingShop + '. Only the Owner/System can release or transfer it.' });
      }
      const effectiveShop = existingShop || requestedShop || null;
      const trackedUsername = effectiveShop && requestedUsername ? requestedUsername : null;
      await dbQuery(
        `INSERT INTO installations (device_id, installation_id, trial_start, trial_end, activated_until, mode, status, days_remaining, hours_remaining, last_seen_at, shop_code, app_version, account_role, username)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (device_id) DO UPDATE SET
           last_seen_at = EXCLUDED.last_seen_at,
           shop_code = CASE WHEN installations.shop_code IS NOT NULL AND installations.shop_code <> '' THEN installations.shop_code ELSE NULLIF(EXCLUDED.shop_code,'') END,
           binding_released = CASE WHEN COALESCE(NULLIF(installations.shop_code,''), NULLIF(EXCLUDED.shop_code,'')) IS NOT NULL THEN FALSE ELSE installations.binding_released END,
           app_version = EXCLUDED.app_version,
           account_role = COALESCE(EXCLUDED.account_role, installations.account_role),
           username = COALESCE(EXCLUDED.username, installations.username),
           -- A device re-registering with stale local state must never wipe a
           -- remotely applied activation. Only refresh state while still in trial.
           mode = CASE WHEN installations.blocked THEN installations.mode
                       WHEN installations.mode IN ('trial','expired','locked') THEN EXCLUDED.mode ELSE installations.mode END,
           status = CASE WHEN installations.blocked THEN installations.status
                         WHEN installations.mode IN ('trial','expired','locked') THEN EXCLUDED.status ELSE installations.status END,
           activated_until = CASE WHEN installations.mode IN ('trial','expired','locked') THEN EXCLUDED.activated_until ELSE installations.activated_until END,
           days_remaining = CASE WHEN installations.mode IN ('trial','expired','locked') THEN EXCLUDED.days_remaining ELSE installations.days_remaining END,
           hours_remaining = CASE WHEN installations.mode IN ('trial','expired','locked') THEN EXCLUDED.hours_remaining ELSE installations.hours_remaining END,
           updated_at = NOW()`,
        [deviceId, data.installationId || ('install-' + Math.random().toString(36).slice(2, 12)),
         data.trialStart || now, data.trialEnd || (now + 30 * 86400000),
         data.activatedUntil || 0, data.mode || 'trial', data.status || '30-day trial active',
         data.daysRemaining != null ? data.daysRemaining : 30, data.hoursRemaining != null ? data.hoursRemaining : 720,
         now, effectiveShop, data.appVersion || '1.8.0', String(data.accountRole||'').trim().toLowerCase() || null,
         trackedUsername]
      );
      if (effectiveShop && requestedUsername) await recordDeviceUser(deviceId, requestedUsername, effectiveShop);
      // best-effort storage reporting (columns may not exist yet)
      if (data.storageBytes != null && Number.isFinite(Number(data.storageBytes))) {
        try { await dbQuery('UPDATE installations SET storage_bytes = $2, updated_at = NOW() WHERE device_id = $1', [deviceId, Number(data.storageBytes)]); } catch(e2) { /* column may not exist */ }
      }
      // Auto-register the shop so System sees the business name for new signups.
      // Only when a shop code is present; never overwrite existing non-empty names.
      const regShopCode = effectiveShop || '';
      if (regShopCode) {
        try {
          await dbQuery(
            `INSERT INTO pos_shops (shop_code, owner_id, business_name, branch_name, location, owner_name, owner_phone, created_by)
             VALUES ($1,'',$2,$3,$4,$5,$6,'device')
             ON CONFLICT (shop_code) DO UPDATE SET
               business_name = CASE WHEN EXCLUDED.business_name <> '' THEN EXCLUDED.business_name ELSE pos_shops.business_name END,
               branch_name = CASE WHEN EXCLUDED.branch_name <> '' THEN EXCLUDED.branch_name ELSE pos_shops.branch_name END,
               owner_name = CASE WHEN EXCLUDED.owner_name <> '' THEN EXCLUDED.owner_name ELSE pos_shops.owner_name END,
               owner_phone = CASE WHEN EXCLUDED.owner_phone <> '' THEN EXCLUDED.owner_phone ELSE pos_shops.owner_phone END,
               updated_at = NOW()`,
            [regShopCode, String(data.businessName||''), String(data.branchName||''), String(data.location||''), String(data.ownerName||''), String(data.ownerPhone||'')]
          );
        } catch(e3) { /* pos_shops unavailable — non-fatal */ }
      }
      const r = await dbQuery('SELECT * FROM installations WHERE device_id = $1', [deviceId]);
      const inst = mapInstallationRow(r.rows[0]);
      if (inst.blocked) { inst.mode = 'locked'; inst.status = 'Blocked by system'; inst.active = false; }
      return json(res, 200, { ok: true, installation: inst });
    } catch (e) {
      console.error('installation Mode A error:', e.message); // fall back to Mode B
    }
  }

  const inst = ensureInstallation(deviceId);
  const reqShopB = normalizeShopBinding(data.shopCode);
  const requestedUsernameB = normalizeAccountUsername(data.username);
  const existingShopB = normalizeShopBinding(inst.shopCode);
  if (existingShopB && reqShopB && !sameShopBinding(existingShopB, reqShopB)) {
    await recordServerAudit('system', 'Device shop switch blocked', deviceId + ' attempted ' + reqShopB + ' • device locked to ' + existingShopB, existingShopB);
    return json(res, 409, { ok: false, code: 'DEVICE_BOUND', boundShopCode: existingShopB, error: 'This device is locked to Shop Code ' + existingShopB + '. Only the Owner/System can release or transfer it.' });
  }
  if (reqShopB) { inst.shopCode = existingShopB || reqShopB; inst.bindingReleased = false; }
  if (data.accountRole) inst.accountRole = String(data.accountRole).trim().toLowerCase();
  const boundShopB = normalizeShopBinding(inst.shopCode);
  if (boundShopB && requestedUsernameB) {
    inst.username = requestedUsernameB;
    trackDeviceUserInMemory(deviceId, requestedUsernameB, boundShopB);
  }
  if (data.mode) inst.mode = data.mode;
  if (data.storageBytes != null && Number.isFinite(Number(data.storageBytes))) inst.storageBytes = Number(data.storageBytes);
  const daysLeft = Math.max(0, Math.ceil((inst.trialEnd - now) / 86400000));
  inst.daysRemaining = daysLeft;
  inst.status = daysLeft > 0 ? 'Trial active • ' + daysLeft + ' day(s) left' : 'Trial ended';
  json(res, 200, { ok: true, installation: inst });
}
async function installationGet(res, deviceId) {
  if (isModeA()) {
    try {
      const r = await dbQuery('SELECT * FROM installations WHERE device_id = $1', [deviceId]);
      if (r.rows[0]) return json(res, 200, Object.assign(mapInstallationRow(r.rows[0]), { registered: true }));
      return json(res, 200, { deviceId, shopCode: '', bindingReleased: false, registered: false, mode: 'A' });
    } catch (e) { console.error('installationGet Mode A error:', e.message); }
  }
  const had = installations.has(deviceId);
  ensureInstallation(deviceId);
  json(res, 200, Object.assign({}, installations.get(deviceId) || {}, { registered: had }));
}

// Sync upload — centralise app data (Mode A: pos_* tables; Mode B: acknowledge)
async function syncUploadRes(req, res, deviceId) {
  const data = await parseJson(req);
  const shopCode = normalizeShopBinding(data.shopCode || data.shop_code);
  if (await enforceDeviceBinding(res, deviceId, shopCode)) return;
  // Storage limit enforcement (best effort; uses last reported storageBytes)
  try {
    if (isModeA()) {
      const lim = await dbQuery('SELECT storage_bytes, storage_limit_bytes FROM installations WHERE device_id=$1', [deviceId]);
      const row = lim.rows[0];
      if (row && Number(row.storage_limit_bytes) > 0 && Number(row.storage_bytes) > Number(row.storage_limit_bytes)) {
        return json(res, 413, { error: 'Device storage limit reached. Contact system admin.', storageBytes: Number(row.storage_bytes), storageLimitBytes: Number(row.storage_limit_bytes) });
      }
    } else {
      const inst = installations.get(deviceId);
      if (inst && Number(inst.storageLimitBytes) > 0 && Number(inst.storageBytes) > Number(inst.storageLimitBytes)) {
        return json(res, 413, { error: 'Device storage limit reached. Contact system admin.', storageBytes: Number(inst.storageBytes), storageLimitBytes: Number(inst.storageLimitBytes) });
      }
    }
  } catch (e) { /* ignore missing columns */ }
  let merged = { sales: 0, expenses: 0, creditPayments: 0, products: 0, profiles: 0 };

  if (isModeA()) {
    try {
      for (const s of (data.sales || [])) {
        await dbQuery(
          `INSERT INTO pos_sales (id, receipt_no, device_id, shop_code, shop_name, date, category_id, category_name, status, cashier, customer_name, customer_phone, payment, subtotal, vat, discount, total, points_earned, points_redeemed, items)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
           ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, payment=EXCLUDED.payment, subtotal=EXCLUDED.subtotal,
             vat=EXCLUDED.vat, discount=EXCLUDED.discount, total=EXCLUDED.total, items=EXCLUDED.items,
             customer_name=EXCLUDED.customer_name, customer_phone=EXCLUDED.customer_phone,
             shop_name=COALESCE(EXCLUDED.shop_name, pos_sales.shop_name), category_id=COALESCE(EXCLUDED.category_id, pos_sales.category_id)`,
          [s.id, s.receipt_no, deviceId, s.shop_code || shopCode, s.shop_name || '', s.date, s.category_id || null, s.category_name || '', s.status || 'completed',
           s.cashier, s.customer_name || '', s.customer_phone || '', s.payment || 'Cash',
           s.subtotal || 0, s.vat || 0, s.discount || 0, s.total || 0, s.points_earned || 0, s.points_redeemed || 0,
           JSON.stringify(s.items || [])]);
        merged.sales++;
      }
      for (const e of (data.expenses || [])) {
        await dbQuery(
          `INSERT INTO pos_expenses (id, device_id, shop_code, shop_name, date, description, category, amount, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (id) DO UPDATE SET description=EXCLUDED.description, category=EXCLUDED.category, amount=EXCLUDED.amount,
             shop_name=COALESCE(EXCLUDED.shop_name, pos_expenses.shop_name)`,
          [e.id, deviceId, e.shop_code || shopCode, e.shop_name || '', e.date, e.description, e.category || 'Other', e.amount || 0, e.created_by || '']);
        merged.expenses++;
      }
      for (const p of (data.creditPayments || [])) {
        await dbQuery(
          `INSERT INTO pos_credit_payments (id, sale_id, receipt_no, customer_name, customer_phone, amount, date, recorded_by, shop_code, shop_name)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING`,
          [p.id, p.sale_id || '', p.receipt_no || '', p.customer_name || '', p.customer_phone || '', p.amount || 0, p.date, p.recorded_by || '', p.shop_code || shopCode, p.shop_name || '']);
        merged.creditPayments++;
      }
      for (const p of (data.products || [])) {
        await dbQuery(
          `INSERT INTO pos_products (id, device_id, shop_code, shop_name, category_id, name, price, cost, stock, unit, min_stock, barcode, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
           ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, price=EXCLUDED.price, cost=EXCLUDED.cost,
             stock=EXCLUDED.stock, unit=EXCLUDED.unit, min_stock=EXCLUDED.min_stock, barcode=EXCLUDED.barcode, updated_at=NOW()`,
          [p.id, deviceId, p.shop_code || shopCode, p.shop_name || '', p.category_id || 1, p.name, p.price || 0, p.cost || 0,
           p.stock || 0, p.unit || 'pcs', p.min_stock || 0, p.barcode || '']);
        merged.products++;
      }
      for (const u of (data.users || data.profiles || [])) {
        await dbQuery(
          `INSERT INTO pos_profiles (id, username, display_name, role, active, permissions, phone, email, provider, shop_code, shop_name, password_hash, device_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           ON CONFLICT (id) DO UPDATE SET username=EXCLUDED.username, display_name=EXCLUDED.display_name,
             role=EXCLUDED.role, active=EXCLUDED.active, permissions=EXCLUDED.permissions, phone=EXCLUDED.phone,
             email=EXCLUDED.email, provider=EXCLUDED.provider, shop_code=EXCLUDED.shop_code,
             shop_name=COALESCE(NULLIF(EXCLUDED.shop_name,''), pos_profiles.shop_name),
             password_hash=COALESCE(NULLIF(EXCLUDED.password_hash,''), pos_profiles.password_hash),
             device_id=COALESCE(NULLIF(EXCLUDED.device_id,''), pos_profiles.device_id), synced_at=NOW()`,
          [u.id, u.username, u.display_name || u.username, u.role || 'cashier', u.active !== false,
           JSON.stringify(u.permissions || {}), u.phone || '', u.email || '', u.provider || 'email', u.shop_code || shopCode, u.shop_name || '',
           u.password_hash || '', u.device_id || '']);
        merged.profiles++;
      }
      return json(res, 200, { ok: true, serverStateEpoch: Date.now(), merged, mode: 'A' });
    } catch (e) {
      console.error('syncUpload Mode A error:', e.message); // fall back
    }
  }
  ensureInstallation(deviceId);
  json(res, 200, { ok: true, serverStateEpoch: Date.now(), merged, mode: 'B' });
}

// Sync delete — remove records deleted on a device (tombstones pushed by app)
async function syncDeleteRes(req, res, deviceId) {
  const data = await parseJson(req);
  const shopCode = normalizeShopBinding(data.shopCode || data.shop_code);
  if (await enforceDeviceBinding(res, deviceId || req.headers['x-device-id'] || '', shopCode)) return;
  if (!shopCode) return json(res, 400, { error: 'shopCode required' });
  let removed = 0;
  if (isModeA()) {
    try {
      for (const id of (data.products || [])) {
        const r = await dbQuery('DELETE FROM pos_products WHERE shop_code = $1 AND id = $2', [shopCode, id]);
        removed += r.rowCount || 0;
      }
      for (const id of (data.expenses || [])) {
        const r = await dbQuery('DELETE FROM pos_expenses WHERE shop_code = $1 AND id = $2', [shopCode, id]);
        removed += r.rowCount || 0;
      }
      for (const id of (data.profiles || [])) {
        const r = await dbQuery('DELETE FROM pos_profiles WHERE shop_code = $1 AND id = $2', [shopCode, id]);
        removed += r.rowCount || 0;
      }
      return json(res, 200, { ok: true, removed, mode: 'A' });
    } catch (e) { console.error('syncDelete Mode A error:', e.message); }
  }
  return json(res, 200, { ok: true, removed, mode: 'B' });
}

// Sync download — device activation state
async function syncDownloadRes(res, deviceId, shopCode) {
  shopCode = normalizeShopBinding(shopCode);
  if (await enforceDeviceBinding(res, deviceId, shopCode)) return;
  if (isModeA()) {
    try {
      if (await isDeviceDeleted(deviceId)) {
        return json(res, 403, { ok:false, deleted:true, error:'This device was removed by system. Contact support.' });
      }
      let r = await dbQuery('SELECT i.*, s.business_name, s.branch_name FROM installations i LEFT JOIN pos_shops s ON s.shop_code = i.shop_code WHERE i.device_id = $1', [deviceId]);
      if (!r.rows[0]) {
        // Ensure a row exists so owner-issued activations have a target.
        const now = Date.now();
        await dbQuery(
          `INSERT INTO installations (device_id, installation_id, trial_start, trial_end, last_seen_at, shop_code)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (device_id) DO NOTHING`,
          [deviceId, 'install-' + Math.random().toString(36).slice(2, 12), now, now + 30 * 86400000, now, shopCode || null]);
        r = await dbQuery('SELECT i.*, s.business_name, s.branch_name FROM installations i LEFT JOIN pos_shops s ON s.shop_code = i.shop_code WHERE i.device_id = $1', [deviceId]);
      }
      if (r.rows[0]) {
        const state = mapInstallationRow(r.rows[0]);
        if (state.blocked) { state.mode = 'locked'; state.status = 'Blocked by system'; state.active = false; }
        return json(res, 200, { ok: true, activationState: state, serverStateEpoch: Date.now(), sync: 'incremental', mode: 'A' });
      }
    } catch (e) { console.error('syncDownload Mode A error:', e.message); }
  }
  ensureInstallation(deviceId);
  const pend = pendingActivations.get(deviceId) || null;
  if (pend) {
    const inst = installations.get(deviceId);
    inst.mode = 'monthly';
    inst.status = 'Monthly activation active';
    inst.activatedUntil = Date.now() + (pend.days || 30) * 86400000;
    inst.daysRemaining = pend.days || 30;
    pendingActivations.delete(deviceId);
  }
  const state = installations.get(deviceId);
  if (state && state.blocked) { state.mode = 'locked'; state.status = 'Blocked by system'; }
  json(res, 200, { ok: true, activationState: state, serverStateEpoch: Date.now(), sync: 'incremental', mode: 'B' });
}

// Sync pull — all shop data for restore/merge (app joins by shop code)
async function syncPullRes(res, shopCode, deviceId) {
  shopCode = normalizeShopBinding(shopCode);
  if (await enforceDeviceBinding(res, deviceId, shopCode)) return;
  if (!shopCode) return json(res, 400, { error: 'shopCode required' });
  if (isModeA()) {
    try {
      const shop = await dbQuery('SELECT * FROM pos_shops WHERE shop_code = $1', [shopCode]);
      const products = await dbQuery('SELECT id, category_id, name, price, cost, stock, unit, min_stock, barcode, updated_at, shop_name FROM pos_products WHERE shop_code = $1', [shopCode]);
      const sales = await dbQuery('SELECT id, receipt_no, device_id, shop_code, shop_name, date, category_id, category_name, status, cashier, customer_name, customer_phone, payment, subtotal, vat, discount, total, points_earned, points_redeemed, items FROM pos_sales WHERE shop_code = $1 ORDER BY date DESC LIMIT 5000', [shopCode]);
      const expenses = await dbQuery('SELECT id, device_id, shop_code, shop_name, date, description, category, amount, created_by FROM pos_expenses WHERE shop_code = $1 ORDER BY date DESC LIMIT 5000', [shopCode]);
      const creditPayments = await dbQuery('SELECT id, sale_id, receipt_no, customer_name, customer_phone, amount, date, recorded_by, shop_code, shop_name FROM pos_credit_payments WHERE shop_code = $1 ORDER BY date DESC LIMIT 5000', [shopCode]);
      const profiles = await dbQuery('SELECT id, username, display_name, role, active, permissions, phone, email, provider, shop_code, shop_name, password_hash, device_id FROM pos_profiles WHERE shop_code = $1', [shopCode]);
      const found = !!(shop.rows[0] || products.rows.length || sales.rows.length || expenses.rows.length || creditPayments.rows.length || profiles.rows.length);
      return json(res, 200, {
        ok: true, found, mode: 'A', shop: shop.rows[0] ? mapShopRow(shop.rows[0]) : { shopCode },
        products: products.rows, sales: sales.rows, expenses: expenses.rows,
        creditPayments: creditPayments.rows, profiles: profiles.rows,
        serverStateEpoch: Date.now(),
      });
    } catch (e) { console.error('syncPull Mode A error:', e.message); }
  }
  return json(res, 200, { ok: true, found: false, mode: 'B', shop: null, products: [], sales: [], expenses: [], creditPayments: [], profiles: [], serverStateEpoch: Date.now() });
}

// ---------------- Branches (shops) ----------------
async function branchLookupRes(res, shopCode) {
  shopCode = String(shopCode||'').trim().toUpperCase();
  if (!shopCode) return json(res, 400, { error: 'shopCode required' });
  if (isModeA()) {
    try {
      const r = await dbQuery('SELECT * FROM pos_shops WHERE shop_code = $1', [shopCode]);
      if (r.rows[0]) return json(res, 200, { ok: true, exists: true, shop: mapShopRow(r.rows[0]) });
      // Fallback: shop code may exist in data tables/installations even if pos_shops row wasn't created.
      const any = await dbQuery(
        `SELECT 1 AS ok FROM installations WHERE shop_code=$1
         UNION ALL SELECT 1 FROM pos_profiles WHERE shop_code=$1
         UNION ALL SELECT 1 FROM pos_products WHERE shop_code=$1
         UNION ALL SELECT 1 FROM pos_sales WHERE shop_code=$1 LIMIT 1`, [shopCode]);
      if (any.rows[0]) return json(res, 200, { ok: true, exists: true, shop: { shopCode, businessName:'', branchName:'Main', location:'', ownerName:'', ownerPhone:'' } });
      return json(res, 200, { ok: true, exists: false, shop: null });
    } catch (e) { console.error('branchLookup error:', e.message); }
  }
  // Mode B: accept if any in-memory installation uses it
  const has = Array.from(installations.values()).some(i => String(i.shopCode||'').toUpperCase()===shopCode);
  return json(res, 200, { ok: true, exists: has, shop: has ? {shopCode} : null, mode: 'B' });
}

// Owner self-service: exactly ONE auto-created branch per ownerId.
async function branchFirstRes(req, res) {
  const data = await parseJson(req);
  const ownerId = (data.ownerId || '').trim();
  const shopCode = (data.shopCode || '').trim().toUpperCase();
  if (!ownerId || !shopCode) return json(res, 400, { error: 'ownerId and shopCode required' });
  if (isModeA()) {
    try {
      const existing = await dbQuery("SELECT * FROM pos_shops WHERE owner_id = $1 AND created_by = 'owner' ORDER BY created_at ASC LIMIT 1", [ownerId]);
      if (existing.rows[0]) return json(res, 200, { ok: true, already: true, shop: mapShopRow(existing.rows[0]), mode: 'A' });
      const conflict = await dbQuery('SELECT * FROM pos_shops WHERE shop_code = $1', [shopCode]);
      if (conflict.rows[0]) return json(res, 409, { error: 'Shop code already in use', code: 'SHOP_CODE_TAKEN' });
      await dbQuery(
        `INSERT INTO pos_shops (shop_code, owner_id, business_name, branch_name, location, owner_name, owner_phone, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'owner')`,
        [shopCode, ownerId, data.businessName || '', data.branchName || 'Main', data.location || '', data.ownerName || '', data.ownerPhone || '']
      );
      const r = await dbQuery('SELECT * FROM pos_shops WHERE shop_code = $1', [shopCode]);
      return json(res, 200, { ok: true, shop: mapShopRow(r.rows[0]), mode: 'A' });
    } catch (e) { console.error('branchFirst error:', e.message); }
  }
  return json(res, 200, { ok: true, shop: { shopCode, ownerId, businessName: data.businessName || '', branchName: data.branchName || 'Main', location: data.location || '', ownerName: data.ownerName || '', ownerPhone: data.ownerPhone || '', createdBy: 'owner' }, mode: 'B' });
}

async function ownerBranchesRes(req, res) {
  if (isModeA()) {
    try {
      const r = await dbQuery(
        `SELECT s.*, (SELECT COUNT(*) FROM installations i WHERE i.shop_code = s.shop_code)::int AS devices
         FROM pos_shops s ORDER BY s.created_at DESC LIMIT 500`);
      const branches = r.rows.map(mapShopRow);
      return json(res, 200, { ok: true, branches, total: branches.length, mode: 'A' });
    } catch (e) { console.error('ownerBranches error:', e.message); }
  }
  return json(res, 200, { ok: true, branches: [], total: 0, mode: 'B' });
}

// System removes one branch (by shopCode) or all branches.
async function ownerDeleteBranchRes(req, res) {
  const data = req._parsedBody || await parseJson(req);
  const shopCode = String(data.shopCode || '').trim().toUpperCase();
  const all = data.all === true;
  if (!all && !shopCode) return json(res, 400, { error: 'shopCode required (or all:true)' });
  if (isModeA()) {
    try {
      const r = all
        ? await dbQuery('DELETE FROM pos_shops RETURNING shop_code')
        : await dbQuery('DELETE FROM pos_shops WHERE shop_code = $1 RETURNING shop_code', [shopCode]);
      await recordServerAudit('system', 'Branch deleted', all ? 'All branches (' + r.rows.length + ')' : shopCode);
      return json(res, 200, { ok: true, removed: r.rows.map(x => x.shop_code), count: r.rows.length, mode: 'A' });
    } catch (e) { console.error('ownerDeleteBranch error:', e.message); return json(res, 500, { error: e.message }); }
  }
  let removed = [];
  if (all) { removed = Array.from(shops.keys()); shops.clear(); }
  else if (shops.has(shopCode)) { shops.delete(shopCode); removed = [shopCode]; }
  return json(res, 200, { ok: true, removed, count: removed.length, mode: 'B' });
}

// System resets Network Overview data (sales-driven totals) to start afresh.
async function ownerResetNetworkDataRes(req, res) {
  const data = req._parsedBody || await parseJson(req);
  const includeProducts = data.includeProducts === true;
  const tables = ['pos_sales', 'pos_expenses', 'pos_credit_payments'];
  if (includeProducts) tables.push('pos_products');
  if (isModeA()) {
    try {
      const counts = {};
      for (const t of tables) {
        const r = await dbQuery(`DELETE FROM ${t} RETURNING id`);
        counts[t] = r.rows.length;
      }
      await recordServerAudit('system', 'Network data reset', JSON.stringify(counts));
      return json(res, 200, { ok: true, cleared: counts, mode: 'A' });
    } catch (e) { console.error('ownerResetNetworkData error:', e.message); return json(res, 500, { error: e.message }); }
  }
  return json(res, 200, { ok: true, cleared: {}, mode: 'B' });
}

async function ownerCreateBranchRes(req, res) {
  const data = await parseJson(req);
  const businessName = (data.businessName || '').trim();
  if (!businessName && !data.branchName) return json(res, 400, { error: 'businessName required' });
  let shopCode = (data.shopCode || '').trim().toUpperCase();
  if (isModeA()) {
    try {
      if (!shopCode || shopCode === 'AUTO') shopCode = await uniqueShopCode(businessName || data.branchName);
      const existing = await dbQuery('SELECT 1 FROM pos_shops WHERE shop_code = $1', [shopCode]);
      if (existing.rows[0]) return json(res, 409, { error: 'Shop code already exists' });
      await dbQuery(
        `INSERT INTO pos_shops (shop_code, owner_id, business_name, branch_name, location, owner_name, owner_phone, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'system')`,
        [shopCode, data.ownerId || '', businessName, data.branchName || 'Branch', data.location || '', data.ownerName || '', data.ownerPhone || '']
      );
      if (data.deviceId) {
        await dbQuery('UPDATE installations SET shop_code = $2, updated_at = NOW() WHERE device_id = $1', [data.deviceId, shopCode]);
      }
      const r = await dbQuery('SELECT * FROM pos_shops WHERE shop_code = $1', [shopCode]);
      return json(res, 200, { ok: true, shop: mapShopRow(r.rows[0]), mode: 'A' });
    } catch (e) { console.error('ownerCreateBranch error:', e.message); }
  }
  return json(res, 200, { ok: true, shop: { shopCode: shopCode || makeShopCode(businessName), businessName, branchName: data.branchName || 'Branch', location: data.location || '', ownerId: data.ownerId || '', ownerName: data.ownerName || '', ownerPhone: data.ownerPhone || '', createdBy: 'system' }, mode: 'B' });
}

async function ownerBlockDeviceRes(req, res) {
  const data = req._parsedBody || await parseJson(req);
  const deviceId = data.deviceId || '';
  const blocked = data.blocked === true;
  if (!deviceId) return json(res, 400, { error: 'deviceId required' });
  if (isModeA()) {
    try {
      await dbQuery('UPDATE installations SET blocked = $2, updated_at = NOW() WHERE device_id = $1', [deviceId, blocked]);
      await recordServerAudit('system', blocked ? 'Device suspended' : 'Device unsuspended', deviceId);
      return json(res, 200, { ok: true, deviceId, blocked, mode: 'A' });
    } catch (e) { console.error('ownerBlockDevice error:', e.message); }
  }
  const inst = ensureInstallation(deviceId);
  inst.blocked = blocked;
  return json(res, 200, { ok: true, deviceId, blocked, mode: 'B' });
}

// System reset of any user's PIN/password (app hashes with SHA-256 on Android).
function sha256UserHash(username, password) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(String(username).trim().toLowerCase() + '|' + password + '|CrownAndGroveUser').digest('hex');
}
async function ownerResetPasswordRes(req, res) {
  const data = await parseJson(req);
  const username = String(data.username || '').trim().toLowerCase();
  const newPassword = String(data.newPassword || '');
  const shopCode = String(data.shopCode || '').trim().toUpperCase();
  if (!username || newPassword.length < 4) return json(res, 400, { error: 'username and newPassword (4+ chars) required' });
  const hash = sha256UserHash(username, newPassword);
  if (isModeA()) {
    try {
      const r = shopCode
        ? await dbQuery('UPDATE pos_profiles SET password_hash = $3, synced_at = NOW() WHERE username = $1 AND shop_code = $2 RETURNING id', [username, shopCode, hash])
        : await dbQuery('UPDATE pos_profiles SET password_hash = $2, synced_at = NOW() WHERE username = $1 RETURNING id', [username, hash]);
      if (!r.rows[0]) return json(res, 404, { error: 'User not found in database' });
      return json(res, 200, { ok: true, username, mode: 'A' });
    } catch (e) { console.error('ownerResetPassword error:', e.message); }
  }
  const user = users.get(username);
  if (user) user.passwordHash = fnvHash(username + '|' + newPassword + '|CrownAndGroveUser');
  return json(res, 200, { ok: true, username, mode: 'B' });
}

async function ownerSuspendUserRes(req, res) {
  const data = await parseJson(req);
  const username = String(data.username || '').trim().toLowerCase();
  const shopCode = String(data.shopCode || '').trim().toUpperCase();
  const suspended = data.suspended === true;
  if (!username || !shopCode) return json(res, 400, { error: 'username and shopCode required' });
  if (isModeA()) {
    try {
      const r = await dbQuery(
        `UPDATE pos_profiles SET active = $3, synced_at = NOW() WHERE username = $1 AND shop_code = $2 RETURNING id`,
        [username, shopCode, !suspended]
      );
      if (!r.rows[0]) return json(res, 404, { error: 'User not found' });
      return json(res, 200, { ok: true, username, shopCode, suspended, mode: 'A' });
    } catch (e) { console.error('ownerSuspendUser error:', e.message); }
  }
  const user = users.get(username);
  if (user) user.active = !suspended;
  return json(res, 200, { ok: true, username, shopCode, suspended, mode: 'B' });
}

async function ownerPendingUsersRes(res) {
  if (isModeA()) {
    try {
      const r = await dbQuery(
        `SELECT id, username, display_name, role, active, shop_code, phone, synced_at
         FROM pos_profiles WHERE active = false ORDER BY synced_at DESC NULLS LAST LIMIT 200`
      );
      return json(res, 200, { ok: true, users: r.rows, mode: 'A' });
    } catch (e) { console.error('pendingUsers error:', e.message); return json(res, 500, { error: e.message }); }
  }
  const list = Array.from(users.values()).filter(u => u.active === false).map(u => ({
    id: u.username, username: u.username, display_name: u.displayName || u.username,
    role: u.role || 'cashier', active: false, shop_code: u.shopCode || ''
  }));
  return json(res, 200, { ok: true, users: list, mode: 'B' });
}

async function ownerVerifyUserRes(req, res) {
  const data = await parseJson(req);
  const id = String(data.id || '').trim();
  const username = String(data.username || '').trim().toLowerCase();
  const shopCode = String(data.shopCode || '').trim().toUpperCase();
  const active = data.active !== false;
  const requestedDeviceId = String(data.deviceId || '').trim();
  if (!id && !username) return json(res, 400, { error: 'id or username required' });
  if (isModeA()) {
    try {
      const profRes = id
        ? await dbQuery('SELECT id, username, display_name, role, shop_code, device_id, password_hash FROM pos_profiles WHERE id = $1', [id])
        : await dbQuery(`SELECT id, username, display_name, role, shop_code, device_id, password_hash FROM pos_profiles
                         WHERE username = $1 AND ($2 = '' OR shop_code = $2)
                         ORDER BY active DESC, synced_at DESC NULLS LAST LIMIT 1`, [username, shopCode]);
      const prof = profRes.rows[0];
      if (!prof) return json(res, 404, { error: 'User not found' });
      const isStaff = ['cashier', 'manager'].includes(String(prof.role || 'cashier').toLowerCase());
      const newDeviceId = String(prof.device_id || requestedDeviceId || '').trim();
      let userRow = null;
      let transfer = { transferred: false, toDeviceId: newDeviceId };
      if (active && isStaff) {
        // A returning username on a new device posts a PENDING duplicate row so
        // the active account stays untouched until Admin approves. Fold the
        // pending row into the canonical profile now (keeping its id/password
        // update) and remove any stale duplicates for that username+shop.
        const canonRes = await dbQuery(
          `SELECT id FROM pos_profiles
           WHERE id <> $1 AND LOWER(username) = LOWER($2)
             AND COALESCE(shop_code,'') = COALESCE($3,'')
           ORDER BY active DESC, synced_at ASC NULLS LAST
           LIMIT 1`, [prof.id, prof.username, prof.shop_code || '']);
        if (canonRes.rows[0]) {
          const canonId = canonRes.rows[0].id;
          await dbQuery(
            `UPDATE pos_profiles SET active = TRUE,
               password_hash = COALESCE(NULLIF($2,''), password_hash),
               display_name = COALESCE(NULLIF($3,''), display_name),
               device_id = COALESCE(NULLIF($4,''), device_id),
               synced_at = NOW()
             WHERE id = $1`,
            [canonId, prof.password_hash || '', prof.display_name || '', newDeviceId]);
          await dbQuery(
            `DELETE FROM pos_profiles
             WHERE id <> $1 AND LOWER(username) = LOWER($2)
               AND COALESCE(shop_code,'') = COALESCE($3,'')`,
            [canonId, prof.username, prof.shop_code || '']);
          const r = await dbQuery('SELECT id, username, shop_code, active FROM pos_profiles WHERE id = $1', [canonId]);
          userRow = r.rows[0];
        } else {
          const r = await dbQuery(
            'UPDATE pos_profiles SET active = TRUE, synced_at = NOW() WHERE id = $1 RETURNING id, username, shop_code, active',
            [prof.id]);
          userRow = r.rows[0];
        }
        if (!userRow) return json(res, 404, { error: 'User not found' });
        transfer = await transferDeviceForApprovedUser(userRow.username, newDeviceId, userRow.shop_code || shopCode);
      } else {
        const r = await dbQuery(
          'UPDATE pos_profiles SET active = $2, synced_at = NOW() WHERE id = $1 RETURNING id, username, shop_code, active',
          [prof.id, active]);
        userRow = r.rows[0];
        if (!userRow) return json(res, 404, { error: 'User not found' });
      }
      await recordServerAudit('system',
        active ? 'Cashier account verified' : 'Cashier account suspended',
        userRow.username + ' • ' + (userRow.shop_code || '') +
          (transfer && transfer.transferred ? ' • device transferred ' + transfer.fromDeviceId + ' → ' + transfer.toDeviceId : ''));
      return json(res, 200, { ok: true, user: userRow, transfer, mode: 'A' });
    } catch (e) { console.error('verifyUser error:', e.message); return json(res, 500, { error: e.message }); }
  }
  let u = null;
  if (id) {
    for (const candidate of users.values()) { if (String(candidate.id || '') === id) { u = candidate; break; } }
  }
  if (!u && username) u = users.get(username);
  if (!u) return json(res, 404, { error: 'User not found' });
  u.active = active;
  let transfer = { transferred: false, toDeviceId: requestedDeviceId };
  if (active && ['cashier', 'manager'].includes(String(u.role || 'cashier').toLowerCase())) {
    transfer = await transferDeviceForApprovedUser(u.username, u.deviceId || requestedDeviceId, u.shopCode || shopCode);
  }
  return json(res, 200, { ok: true, user: { id: u.id, username: u.username, role: u.role, active: u.active, shop_code: u.shopCode || '' }, username: u.username, active: u.active, transfer, mode: 'B' });
}

async function ownerDeleteUserRes(req, res) {
  const data = await parseJson(req);
  const id = String(data.id || '').trim();
  const username = String(data.username || '').trim().toLowerCase();
  const shopCode = String(data.shopCode || '').trim().toUpperCase();
  if (!id && !username) return json(res, 400, { error: 'id or username required' });
  if (isModeA()) {
    try {
      const r = id
        ? await dbQuery('DELETE FROM pos_profiles WHERE id=$1 RETURNING id, username', [id])
        : await dbQuery(`DELETE FROM pos_profiles WHERE username=$1 AND ($2 = '' OR shop_code=$2) RETURNING id, username`, [username, shopCode]);
      await recordServerAudit('system', 'Cashier account deleted', r.rows.map(x => x.username).join(', ') || (username || id));
      return json(res, 200, { ok: true, count: r.rows.length, mode: 'A' });
    } catch (e) { console.error('deleteUser error:', e.message); return json(res, 500, { error: e.message }); }
  }
  if (users.delete(username)) return json(res, 200, { ok: true, count: 1, mode: 'B' });
  return json(res, 200, { ok: true, count: 0, mode: 'B' });
}

function backupExportRes(res) {
  json(res, 200, { ok: true, schemaVersion: 2, exportedAt: new Date().toISOString() });
}
async function backupImportRes(req, res) {
  const data = await parseJson(req);
  if (!data.users || !data.sales) return json(res, 400, { error: 'Invalid backup' });
  json(res, 200, { ok: true, message: 'Backup imported' });
}
function usersListRes(res) {
  const list = Array.from(users.values()).map(u => ({ id: u.id, username: u.username, displayName: u.displayName, role: u.role, active: u.active, permissions: u.permissions }));
  json(res, 200, { users: list, total: list.length });
}
async function usersCreateRes(req, res) {
  const data = await parseJson(req);
  if (!data.username || !data.password) return json(res, 400, { error: 'username and password required' });
  const user = { id: nextId('p'), username: data.username.toLowerCase(), displayName: data.displayName || data.username, role: data.role || 'cashier', active: true, passwordHash: fnvHash(data.username.toLowerCase() + '|' + data.password + '|CrownAndGroveUser'), permissions: data.permissions || { sell: true, addProducts: false, reports: false, share: false, settings: false, refunds: false } };
  users.set(user.username, user);
  json(res, 201, { ok: true, user });
}

// ---------------- Phase 4: Owner dashboard (system-token protected) ----------------
function isTestDevice(d){
  const id = String((d && (d.deviceId || d.device_id)) || '').toLowerCase();
  const shop = String((d && (d.shopCode || d.shop_code)) || '').toUpperCase();
  const install = String((d && (d.installationId || d.installation_id)) || '').toLowerCase();
  if (!id) return false;
  if (id === 'demo-device') return true;
  if (id.startsWith('test-') || id.startsWith('probe-')) return true;
  if (id.includes('test')) return true; // catches CG-TESTA1 etc.
  if (install.startsWith('inst-test') || install.startsWith('install-probe-') || install.startsWith('install-test-')) return true;
  if (shop === 'PROBE' || shop === 'TEST') return true;
  return false;
}

async function ownerDevicesRes(req, res) {
  const includeHidden = String((new url.URL(req.url, 'http://localhost')).searchParams.get('includeHidden')||'1') === '1';
  if (isModeA()) {
    try {
      const r = await dbQuery(
        `SELECT i.*, s.business_name, s.branch_name
         FROM installations i LEFT JOIN pos_shops s ON s.shop_code = i.shop_code
         ORDER BY i.last_seen_at DESC LIMIT 1000`);
      let devices = r.rows.map(row => {
        const d = mapInstallationRow(row);
        d.isTest = isTestDevice(d);
        if (d.blocked) { d.mode = 'locked'; d.status = 'Blocked by system'; }
        return d;
      });
      if (!includeHidden) devices = devices.filter(d => !d.hidden);
      return json(res, 200, { ok: true, devices, total: devices.length, mode: 'A' });
    } catch (e) { console.error('ownerDevices Mode A error:', e.message); }
  }
  let rows = Array.from(installations.values()).map(i => ({
    deviceId: i.deviceId, installationId: i.installationId, mode: i.mode,
    status: i.status, daysRemaining: i.daysRemaining, hoursRemaining: i.hoursRemaining,
    lastSeen: i.lastSeen, deviceType: 'Android', shopCode: i.shopCode || '',
    blocked: i.blocked === true, hidden: i.hidden === true,
    storageBytes: Number(i.storageBytes||0), storageLimitBytes: Number(i.storageLimitBytes||0),
    isTest: isTestDevice(i),
  }));
  if (!includeHidden) rows = rows.filter(d => !d.hidden);
  json(res, 200, { ok: true, devices: rows, total: rows.length, mode: 'B' });
}
async function ownerAnalyticsRes(res) {
  if (isModeA()) {
    try {
      const devs = await dbQuery(`SELECT mode, COUNT(*)::int AS n FROM installations GROUP BY mode`);
      const salesAgg = await dbQuery(`SELECT payment, COUNT(*)::int AS n, COALESCE(SUM(total),0) AS total FROM pos_sales WHERE status <> 'refunded' GROUP BY payment`);
      const totals = await dbQuery(`SELECT COUNT(*)::int AS n, COALESCE(SUM(total),0) AS total FROM pos_sales WHERE status <> 'refunded'`);
      const top = await dbQuery(`SELECT item->>'name' AS name, SUM((item->>'qty')::int) AS qty FROM pos_sales, jsonb_array_elements(items) AS item GROUP BY 1 ORDER BY qty DESC LIMIT 1`);
      const paymentBreakdown = {};
      salesAgg.rows.forEach(r => { paymentBreakdown[r.payment] = Number(r.total); });
      return json(res, 200, {
        ok: true, mode: 'A',
        analytics: {
          totalDevices: devs.rows.reduce((s, r) => s + r.n, 0),
          activeDevices: (devs.rows.find(r => r.mode === 'monthly') || {}).n || 0,
          trialDevices: (devs.rows.find(r => r.mode === 'trial') || {}).n || 0,
          totalSales: (totals.rows[0] || {}).n || 0,
          totalRevenue: Number((totals.rows[0] || {}).total || 0),
          topProduct: (top.rows[0] || {}).name || '—',
          topCategory: '—', dailyAverage: 0, peakHour: '—',
          paymentBreakdown,
        },
      });
    } catch (e) { console.error('ownerAnalytics Mode A error:', e.message); }
  }
  const devices = Array.from(installations.values());
  json(res, 200, {
    ok: true, mode: 'B',
    analytics: {
      totalDevices: devices.length,
      activeDevices: devices.filter(d => d.mode === 'monthly').length,
      trialDevices: devices.filter(d => d.mode === 'trial').length,
      totalSales: 0, totalRevenue: 0, topProduct: '—', topCategory: '—',
      dailyAverage: 0, peakHour: '—',
      paymentBreakdown: { Cash: 0, Mpesa: 0, Card: 0, Credit: 0 },
    },
  });
}
async function recordServerAudit(username, action, details, shopCode) {
  if (!isModeA()) return;
  try {
    await dbQuery('INSERT INTO audit_log (username, action, details, shop_code) VALUES ($1,$2,$3,$4)',
      [String(username || 'system').trim().toLowerCase(), String(action || '').slice(0, 120), String(details || '').slice(0, 1000), String(shopCode || '').trim().toUpperCase()]);
  } catch (e) { console.error('recordServerAudit error:', e.message); }
}

async function auditSubmitRes(req, res) {
  await ensureCloudSyncGrants();
  const data = await parseJson(req);
  const shopCode = String(data.shopCode || '').trim().toUpperCase();
  const events = Array.isArray(data.events) ? data.events.slice(0, 50)
    : (data.action ? [{ username: data.username, action: data.action, details: data.details }] : []);
  let recorded = 0;
  for (const e of events) {
    // Only important shop/business actions — ignore cloud sync noise.
    if (e && e.action && !/sync|cloud pull|cloud push/i.test(String(e.action))) {
      await recordServerAudit(e.username || data.username, e.action, e.details, e.shopCode || shopCode);
      recorded++;
    }
  }
  return json(res, 200, { ok: true, recorded, mode: isModeA() ? 'A' : 'B' });
}

async function auditLogByShop(res, shopCode) {
  await ensureCloudSyncGrants();
  shopCode = String(shopCode || '').trim().toUpperCase();
  if (isModeA()) {
    try {
      const r = shopCode
        ? await dbQuery('SELECT * FROM audit_log WHERE shop_code = $1 ORDER BY created_at DESC LIMIT 100', [shopCode])
        : await dbQuery('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT 100');
      const auditLog = r.rows.map(a => ({
        id: String(a.id || ''),
        username: a.username || '',
        action: a.action || '',
        details: a.details || '',
        shopCode: a.shop_code || '',
        timestamp: a.created_at ? new Date(Number(a.created_at)).toISOString() : (a.date || null)
      })).filter(a => !/sync|cloud pull|cloud push/i.test(a.action));
      return json(res, 200, { ok: true, auditLog, total: auditLog.length, mode: 'A' });
    } catch (e) { console.error('auditLogByShop error:', e.message); }
  }
  return json(res, 200, { ok: true, auditLog: [], total: 0, mode: 'B' });
}

async function ownerAuditLogRes(res, shopCode) {
  return auditLogByShop(res, shopCode);
}
async function ownerToggleFlagRes(req, res) {
  const data = await parseJson(req);
  // Honour the explicit value the app sends; toggle only when no body value given.
  ownerDashboardEnabled = typeof data.enabled === 'boolean' ? data.enabled : !ownerDashboardEnabled;
  json(res, 200, { ok: true, ownerDashboardEnabled, message: 'Owner dashboard ' + (ownerDashboardEnabled ? 'enabled' : 'disabled') });
}
async function ownerSendActivationRes(req, res) {
  const data = await parseJson(req);
  const deviceId = data.deviceId || '';
  const days = Math.min(3650, Math.max(0, parseInt(data.days ?? 30, 10)));
  if (!deviceId) return json(res, 400, { error: 'deviceId required' });
  const code = data.code || ('CG1.' + Math.random().toString(36).slice(2, 10).toUpperCase());
  const until = days > 0 ? (Date.now() + days * 86400000) : Date.now();

  if (isModeA()) {
    try {
      const r = await dbQuery(
        `UPDATE installations SET mode='monthly', status='Monthly activation active',
           blocked=FALSE, activated_until=$2, days_remaining=$3, hours_remaining=$4, updated_at=NOW()
         WHERE device_id=$1 RETURNING device_id`,
        [deviceId, until, days, days * 24]);
      if (!r.rows[0]) {
        // Device not registered yet — create it as an activated device so it
        // receives the activation when it first registers.
        const now = Date.now();
        await dbQuery(
          `INSERT INTO installations (device_id, installation_id, trial_start, trial_end, activated_until, mode, status, days_remaining, hours_remaining, last_seen_at)
           VALUES ($1,$2,$3,$4,$5,'monthly','Monthly activation active',$6,$7,$8)`,
          [deviceId, 'install-' + Math.random().toString(36).slice(2, 12), now, now + 30 * 86400000, until, days, days * 24, now]);
      }
      await recordServerAudit('system', 'Activation sent', deviceId + ' • ' + days + ' days');
      return json(res, 200, { ok: true, message: 'Activation applied to ' + deviceId + ' (' + days + ' days)', code, mode: 'A' });
    } catch (e) { console.error('sendActivation Mode A error:', e.message); }
  }
  ensureInstallation(deviceId);
  pendingApply(deviceId, code, days);
  json(res, 200, { ok: true, message: 'Activation queued for ' + deviceId + ' (' + days + ' days). Applies on next sync.', code, mode: 'B' });
}
const pendingActivations = new Map();
function pendingApply(deviceId, code, days) {
  pendingActivations.set(deviceId, { code, days, issuedAt: new Date().toISOString() });
}
function ownerPermissionsRes(res) {
  const list = Array.from(users.values()).map(u => ({ username: u.username, role: u.role, permissions: u.permissions }));
  json(res, 200, { ok: true, users: list, total: list.length });
}

// ---------------- Feedback (all users) / Owner actions ----------------
const feedbackStore = []; // Mode B fallback
const deletedDevices = new Set(); // Mode B tombstones

async function markDeviceDeleted(deviceId){
  deletedDevices.add(deviceId);
  if (isModeA()) {
    try {
      await dbQuery(`CREATE TABLE IF NOT EXISTS deleted_devices (
        device_id TEXT PRIMARY KEY,
        deleted_at TIMESTAMPTZ DEFAULT NOW(),
        reason TEXT
      )`);
      await dbQuery(`INSERT INTO deleted_devices (device_id, reason) VALUES ($1,$2)
        ON CONFLICT (device_id) DO UPDATE SET deleted_at=NOW(), reason=EXCLUDED.reason`, [deviceId, 'deleted-by-system']);
    } catch(e) { console.error('markDeviceDeleted tombstone error:', e.message); }
  }
}
async function isDeviceDeleted(deviceId){
  if (deletedDevices.has(deviceId)) return true;
  if (isModeA()) {
    try {
      const r = await dbQuery(`SELECT device_id FROM deleted_devices WHERE device_id=$1 LIMIT 1`, [deviceId]);
      return !!r.rows[0];
    } catch(e) { return false; }
  }
  return false;
}

async function feedbackSubmitRes(req, res) {
  const data = await parseJson(req);
  const message = String(data.message || '').trim();
  if (!message) return json(res, 400, { error: 'message required' });
  const entry = {
    id: nextId('fb'),
    createdAt: new Date().toISOString(),
    deviceId: String(data.deviceId || req.headers['x-device-id'] || ''),
    shopCode: String(data.shopCode || '').trim().toUpperCase(),
    businessName: String(data.businessName || '').trim(),
    username: String(data.username || '').trim(),
    phone: String(data.phone || '').trim(),
    type: String(data.type || 'feedback').trim().toLowerCase(),
    message: message.slice(0, 2000),
  };
  if (isModeA()) {
    try {
      await dbQuery(`CREATE TABLE IF NOT EXISTS pos_feedback (
        id TEXT PRIMARY KEY,
        device_id TEXT, shop_code TEXT, business_name TEXT, username TEXT, phone TEXT,
        type TEXT, message TEXT, created_at TIMESTAMPTZ DEFAULT NOW()
      )`);
      await dbQuery(`INSERT INTO pos_feedback (id,device_id,shop_code,business_name,username,phone,type,message,created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [entry.id, entry.deviceId, entry.shopCode, entry.businessName, entry.username, entry.phone, entry.type, entry.message, entry.createdAt]);
      return json(res, 200, { ok: true, feedback: entry, mode: 'A' });
    } catch (e) { console.error('feedback Mode A error:', e.message); }
  }
  feedbackStore.unshift(entry);
  if (feedbackStore.length > 500) feedbackStore.length = 500;
  json(res, 200, { ok: true, feedback: entry, mode: 'B' });
}

async function ownerFeedbackRes(req, res) {
  if (isModeA()) {
    try {
      await dbQuery(`CREATE TABLE IF NOT EXISTS pos_feedback (
        id TEXT PRIMARY KEY,
        device_id TEXT, shop_code TEXT, business_name TEXT, username TEXT, phone TEXT,
        type TEXT, message TEXT, created_at TIMESTAMPTZ DEFAULT NOW()
      )`);
      await dbQuery(`ALTER TABLE pos_feedback ADD COLUMN IF NOT EXISTS response TEXT`);
      await dbQuery(`ALTER TABLE pos_feedback ADD COLUMN IF NOT EXISTS responded_at TIMESTAMPTZ`);
      const r = await dbQuery(`SELECT * FROM pos_feedback ORDER BY created_at DESC LIMIT 200`);
      const items = r.rows.map(x => ({ id:x.id, createdAt:x.created_at, deviceId:x.device_id||'', shopCode:x.shop_code||'', businessName:x.business_name||'', username:x.username||'', phone:x.phone||'', type:x.type||'feedback', message:x.message||'', response:x.response||'', respondedAt:x.responded_at||null }));
      return json(res, 200, { ok: true, feedback: items, total: items.length, mode: 'A' });
    } catch (e) { console.error('ownerFeedback Mode A error:', e.message); }
  }
  json(res, 200, { ok: true, feedback: feedbackStore, total: feedbackStore.length, mode: 'B' });
}

// System responds to a feedback message.
async function ownerFeedbackRespondRes(req, res) {
  const data = await parseJson(req);
  const id = String(data.id || '').trim();
  const response = String(data.response || '').trim();
  if (!id || !response) return json(res, 400, { error: 'id and response required' });
  if (isModeA()) {
    try {
      await dbQuery(`ALTER TABLE pos_feedback ADD COLUMN IF NOT EXISTS response TEXT`);
      await dbQuery(`ALTER TABLE pos_feedback ADD COLUMN IF NOT EXISTS responded_at TIMESTAMPTZ`);
      const r = await dbQuery(`UPDATE pos_feedback SET response = $2, responded_at = NOW() WHERE id = $1 RETURNING id`, [id, response]);
      if (!r.rows[0]) return json(res, 404, { error: 'Feedback not found' });
      await recordServerAudit('system', 'Feedback responded', id + ' • ' + response.slice(0, 120));
      return json(res, 200, { ok: true, id, mode: 'A' });
    } catch (e) { console.error('feedbackRespond error:', e.message); return json(res, 500, { error: e.message }); }
  }
  const item = feedbackStore.find(f => f.id === id);
  if (!item) return json(res, 404, { error: 'Feedback not found' });
  item.response = response;
  item.respondedAt = new Date().toISOString();
  return json(res, 200, { ok: true, id, mode: 'B' });
}

// System deletes one feedback message (id) or all of them (all:true).
async function ownerFeedbackDeleteRes(req, res) {
  const data = await parseJson(req);
  const id = String(data.id || '').trim();
  const all = data.all === true;
  if (!all && !id) return json(res, 400, { error: 'id required (or all:true)' });
  if (isModeA()) {
    try {
      const r = all
        ? await dbQuery('DELETE FROM pos_feedback RETURNING id')
        : await dbQuery('DELETE FROM pos_feedback WHERE id = $1 RETURNING id', [id]);
      await recordServerAudit('system', 'Feedback deleted', all ? ('All feedback (' + r.rows.length + ')') : id);
      return json(res, 200, { ok: true, count: r.rows.length, mode: 'A' });
    } catch (e) { console.error('feedbackDelete error:', e.message); return json(res, 500, { error: e.message }); }
  }
  let count = 0;
  if (all) { count = feedbackStore.length; feedbackStore.length = 0; }
  else { const i = feedbackStore.findIndex(f => f.id === id); if (i >= 0) { feedbackStore.splice(i, 1); count = 1; } }
  return json(res, 200, { ok: true, count, mode: 'B' });
}

async function ownerRevokeActivationRes(req, res) {
  const data = await parseJson(req);
  const deviceId = String(data.deviceId || '').trim();
  if (!deviceId) return json(res, 400, { error: 'deviceId required' });
  if (isModeA()) {
    try {
      const r = await dbQuery(
        `UPDATE installations
         SET mode='expired', status='Activation revoked by system', activated_until=NULL,
             days_remaining=0, hours_remaining=0, updated_at=NOW()
         WHERE device_id=$1 RETURNING device_id`, [deviceId]);
      if (!r.rows[0]) return json(res, 404, { error: 'Device not found' });
      await recordServerAudit('system', 'Activation revoked', deviceId);
      return json(res, 200, { ok: true, deviceId, message: 'Activation revoked', mode: 'A' });
    } catch (e) { console.error('ownerRevokeActivation error:', e.message); }
  }
  const inst = installations.get(deviceId);
  if (!inst) return json(res, 404, { error: 'Device not found' });
  inst.mode = 'expired'; inst.status = 'Activation revoked by system'; inst.activatedUntil = null; inst.daysRemaining = 0; inst.hoursRemaining = 0;
  json(res, 200, { ok: true, deviceId, message: 'Activation revoked', mode: 'B' });
}

async function ownerSuspendDeviceRes(req, res) {
  // Alias for block-device with clearer name; accepts {deviceId, suspended}
  const data = await parseJson(req);
  data.blocked = data.suspended === true || data.blocked === true;
  req._parsedBody = data;
  return ownerBlockDeviceRes(req, res);
}

async function ownerHideDeviceRes(req, res) {
  const data = await parseJson(req);
  const deviceId = String(data.deviceId || '').trim();
  const hidden = data.hidden === true;
  if (!deviceId) return json(res, 400, { error: 'deviceId required' });
  if (isModeA()) {
    try {
      const r = await dbQuery(`UPDATE installations SET hidden = $2, updated_at = NOW() WHERE device_id = $1 RETURNING device_id`, [deviceId, hidden]);
      if (!r.rows[0]) return json(res, 404, { error: 'Device not found' });
      await recordServerAudit('system', hidden ? 'Device hidden' : 'Device unhidden', deviceId);
      return json(res, 200, { ok: true, deviceId, hidden, mode: 'A' });
    } catch (e) { console.error('ownerHideDevice error:', e.message); return json(res, 500, { error: 'Could not update device (hidden column may be missing). Run migration.' }); }
  }
  const inst = ensureInstallation(deviceId); inst.hidden = hidden;
  return json(res, 200, { ok: true, deviceId, hidden, mode: 'B' });
}

async function ownerDeleteDeviceRes(req, res) {
  const data = await parseJson(req);
  const deviceId = String(data.deviceId || '').trim();
  if (!deviceId) return json(res, 400, { error: 'deviceId required' });
  await markDeviceDeleted(deviceId);
  if (isModeA()) {
    try {
      const r = await dbQuery(`DELETE FROM installations WHERE device_id = $1 RETURNING device_id`, [deviceId]);
      await recordServerAudit('system', 'Device deleted', deviceId);
      return json(res, 200, { ok: true, deviceId, deleted: true, deactivated: true, mode: 'A' });
    } catch (e) { console.error('ownerDeleteDevice error:', e.message); return json(res, 500, { error: e.message }); }
  }
  installations.delete(deviceId);
  return json(res, 200, { ok: true, deviceId, deleted: true, deactivated: true, mode: 'B' });
}

async function ownerReleaseDeviceRes(req, res) {
  const data = await parseJson(req);
  const deviceId = String(data.deviceId || '').trim();
  if (!deviceId) return json(res, 400, { error: 'deviceId required' });
  const requested = normalizeShopBinding(data.shopCode || data.newShopCode);
  const wantsRelease = data.release === true || !requested;
  const newShop = wantsRelease ? '' : requested;
  if (isModeA()) {
    try {
      const r = await dbQuery('SELECT shop_code FROM installations WHERE device_id = $1', [deviceId]);
      if (!r.rows[0]) return json(res, 404, { error: 'Device not found' });
      const previous = normalizeShopBinding(r.rows[0].shop_code);
      if (wantsRelease) {
        await dbQuery('UPDATE installations SET shop_code = NULL, binding_released = TRUE, updated_at = NOW() WHERE device_id = $1', [deviceId]);
        await recordServerAudit('system', 'Device binding released', deviceId + (previous ? ' • was ' + previous : ''), previous);
        return json(res, 200, { ok: true, deviceId, released: true, previousShopCode: previous, shopCode: '', mode: 'A' });
      }
      await dbQuery('UPDATE installations SET shop_code = $2, binding_released = FALSE, updated_at = NOW() WHERE device_id = $1', [deviceId, newShop]);
      await recordServerAudit('system', 'Device binding transferred', deviceId + (previous ? ' • ' + previous + ' → ' + newShop : ' → ' + newShop), newShop);
      return json(res, 200, { ok: true, deviceId, released: false, previousShopCode: previous, shopCode: newShop, mode: 'A' });
    } catch (e) { console.error('ownerReleaseDevice error:', e.message); return json(res, 500, { error: e.message }); }
  }
  const inst = installations.get(deviceId);
  if (!inst) return json(res, 404, { error: 'Device not found' });
  const previous = normalizeShopBinding(inst.shopCode);
  inst.shopCode = newShop;
  inst.bindingReleased = wantsRelease;
  if (wantsRelease) await recordServerAudit('system', 'Device binding released', deviceId + (previous ? ' • was ' + previous : ''), previous);
  else await recordServerAudit('system', 'Device binding transferred', deviceId + (previous ? ' • ' + previous + ' → ' + newShop : ' → ' + newShop), newShop);
  return json(res, 200, { ok: true, deviceId, released: wantsRelease, previousShopCode: previous, shopCode: newShop, mode: 'B' });
}

async function ownerSetStorageLimitRes(req, res) {
  const data = await parseJson(req);
  const deviceId = String(data.deviceId || '').trim();
  const limitMb = Number(data.limitMb);
  if (!deviceId) return json(res, 400, { error: 'deviceId required' });
  if (!Number.isFinite(limitMb) || limitMb < 0) return json(res, 400, { error: 'limitMb must be >= 0' });
  const limitBytes = Math.round(limitMb * 1024 * 1024);
  if (isModeA()) {
    try {
      const r = await dbQuery(`UPDATE installations SET storage_limit_bytes = $2, updated_at = NOW() WHERE device_id = $1 RETURNING device_id`, [deviceId, limitBytes]);
      if (!r.rows[0]) return json(res, 404, { error: 'Device not found' });
      await recordServerAudit('system', 'Storage limit changed', deviceId + ' • ' + limitMb + ' MB');
      return json(res, 200, { ok: true, deviceId, storageLimitBytes: limitBytes, mode: 'A' });
    } catch (e) { console.error('ownerSetStorageLimit error:', e.message); return json(res, 500, { error: 'Could not save limit (storage_limit_bytes column may be missing). Run migration.' }); }
  }
  const inst = ensureInstallation(deviceId); inst.storageLimitBytes = limitBytes;
  return json(res, 200, { ok: true, deviceId, storageLimitBytes: limitBytes, mode: 'B' });
}

async function ownerStorageReportRes(req, res) {
  // Reuse device usage query (includes storage)
  return ownerDeviceUsageRes(req, res);
}

async function ownerDeviceUsageRes(req, res) {
  if (isModeA()) {
    try {
      const r = await dbQuery(`
        SELECT i.device_id, i.shop_code, i.mode, i.status, i.last_seen_at, i.app_version, i.blocked,
               i.storage_bytes, i.storage_limit_bytes, i.hidden,
               s.business_name, s.branch_name,
               COALESCE(sa.sales_count,0)::int AS sales_count,
               COALESCE(sa.revenue,0) AS revenue,
               sa.last_sale_at
        FROM installations i
        LEFT JOIN pos_shops s ON s.shop_code = i.shop_code
        LEFT JOIN (
          SELECT device_id, COUNT(*)::int AS sales_count, COALESCE(SUM(total),0) AS revenue, MAX(date) AS last_sale_at
          FROM pos_sales WHERE status <> 'refunded'
          GROUP BY device_id
        ) sa ON sa.device_id = i.device_id
        ORDER BY i.last_seen_at DESC LIMIT 1000`);
      const devices = r.rows.map(x => {
        const d = {
          deviceId: x.device_id, shopCode: x.shop_code || '', businessName: x.business_name || '', branchName: x.branch_name || '',
          mode: x.blocked ? 'locked' : (x.mode || ''), status: x.blocked ? 'Blocked by system' : (x.status || ''),
          lastSeen: x.last_seen_at, appVersion: x.app_version || '', blocked: x.blocked === true,
          hidden: x.hidden === true,
          storageBytes: Number(x.storage_bytes||0), storageLimitBytes: Number(x.storage_limit_bytes||0),
          salesCount: Number(x.sales_count||0), revenue: Number(x.revenue||0), lastSaleAt: x.last_sale_at || null,
        };
        d.isTest = isTestDevice(d);
        return d;
      });
      return json(res, 200, { ok: true, devices, total: devices.length, mode: 'A' });
    } catch (e) {
      console.error('ownerDeviceUsage Mode A error:', e.message);
      // fallback query without optional columns
      try {
        const r = await dbQuery(`
          SELECT i.device_id, i.shop_code, i.mode, i.status, i.last_seen_at, i.app_version, i.blocked,
                 s.business_name, s.branch_name,
                 COALESCE(sa.sales_count,0)::int AS sales_count,
                 COALESCE(sa.revenue,0) AS revenue,
                 sa.last_sale_at
          FROM installations i
          LEFT JOIN pos_shops s ON s.shop_code = i.shop_code
          LEFT JOIN (
            SELECT device_id, COUNT(*)::int AS sales_count, COALESCE(SUM(total),0) AS revenue, MAX(date) AS last_sale_at
            FROM pos_sales WHERE status <> 'refunded'
            GROUP BY device_id
          ) sa ON sa.device_id = i.device_id
          ORDER BY i.last_seen_at DESC LIMIT 1000`);
        const devices = r.rows.map(x => {
          const d = {
            deviceId: x.device_id, shopCode: x.shop_code || '', businessName: x.business_name || '', branchName: x.branch_name || '',
            mode: x.blocked ? 'locked' : (x.mode || ''), status: x.blocked ? 'Blocked by system' : (x.status || ''),
            lastSeen: x.last_seen_at, appVersion: x.app_version || '', blocked: x.blocked === true,
            hidden: false, storageBytes: 0, storageLimitBytes: 0,
            salesCount: Number(x.sales_count||0), revenue: Number(x.revenue||0), lastSaleAt: x.last_sale_at || null,
          };
          d.isTest = isTestDevice(d);
          return d;
        });
        return json(res, 200, { ok: true, devices, total: devices.length, mode: 'A', note: 'storage columns unavailable' });
      } catch(e2){ console.error('ownerDeviceUsage fallback error:', e2.message); }
    }
  }
  // Mode B
  const rows = Array.from(installations.values()).map(i => ({
    deviceId: i.deviceId, shopCode: i.shopCode||'', businessName:'', branchName:'',
    mode: i.blocked ? 'locked' : i.mode, status: i.blocked ? 'Blocked by system' : i.status,
    lastSeen: i.lastSeen, appVersion: i.appVersion||'', blocked: i.blocked===true,
    hidden: i.hidden===true, storageBytes: Number(i.storageBytes||0), storageLimitBytes: Number(i.storageLimitBytes||0),
    salesCount: 0, revenue: 0, lastSaleAt: null, isTest: isTestDevice(i),
  }));
  json(res, 200, { ok: true, devices: rows, total: rows.length, mode: 'B' });
}

// ---------------- Phase 5: M-Pesa / WhatsApp / eTIMS ----------------
async function stkPushRes(req, res) {
  const data = await parseJson(req);
  const phoneNumber = data.phoneNumber || '';
  const amount = Number(data.amount) || 0;
  if (!phoneNumber || amount <= 0) return json(res, 400, { error: 'phoneNumber and amount required' });
  const transactionId = 'mp-' + Math.floor(Math.random() * 900000 + 100000);
  mpesaTransactions.set(transactionId, { phoneNumber, amount, status: 'pending', accountName: data.accountName || '', contractCode: data.contractCode || '', createdAt: new Date().toISOString() });
  // Mode A + Daraja credentials (DARAJA_CONSUMER_KEY etc.) would initiate the real push here.
  json(res, 200, { ok: true, transactionId, status: 'pending', message: 'STK push queued' + (isModeA() ? '' : ' (Mode B stub)'), callbackUrl: 'https://api.crowngrove.co.ke/callback/mpesa' });
}
function paymentStatusRes(res, transactionId) {
  const tx = mpesaTransactions.get(transactionId);
  if (!tx) return json(res, 404, { error: 'Transaction not found' });
  json(res, 200, { ok: true, transactionId, status: tx.status, amount: tx.amount, phoneNumber: tx.phoneNumber });
}
async function whatsappMessageRes(req, res) {
  const data = await parseJson(req);
  if (!data.phoneNumber || !data.message) return json(res, 400, { error: 'phoneNumber and message required' });
  json(res, 200, { ok: true, messageId: 'wh-' + nextId('m'), status: 'sent', message: 'WhatsApp message queued' + (isModeA() ? '' : ' (Mode B stub)'), sentAt: new Date().toISOString() });
}
function etimsStatusRes(res) {
  json(res, 200, { ok: true, etimsConnected: false, message: 'eTIMS gateway not configured', timestamp: new Date().toISOString() });
}
async function etimsExportRes(req, res) {
  const data = await parseJson(req);
  json(res, 200, { ok: true, message: 'eTIMS export not implemented yet', saleId: data.saleId || '' });
}

// ---------------- Phase 6: Account recovery ----------------
async function recoverRequestRes(req, res) {
  const data = await parseJson(req);
  const email = (data.email || '').toLowerCase();
  if (!data.username || !email) return json(res, 400, { error: 'username and email required' });
  const code = String(Math.floor(100000 + Math.random() * 900000));
  recoveryCodes.set(email, { code, expiresAt: Date.now() + 10 * 60000 });
  const result = await sendEmailCode(email, code);
  if (result.sent) return json(res, 200, { ok: true, message: 'Recovery code emailed via ' + result.provider });
  json(res, 200, { ok: true, message: 'No email provider configured — code echoed for testing', testCode: code });
}
async function recoverResetRes(req, res) {
  const data = await parseJson(req);
  const email = (data.email || '').toLowerCase();
  const entry = recoveryCodes.get(email);
  if (!entry || entry.code !== String(data.code) || Date.now() > entry.expiresAt) {
    return json(res, 400, { error: 'Wrong or expired code' });
  }
  const username = (data.username || '').toLowerCase();
  if (isModeA()) {
    try {
      await dbQuery(`UPDATE pos_profiles SET updated_at = NOW() WHERE username = $1`, [username]);
    } catch (e) { console.error('recoverReset Mode A:', e.message); }
  }
  const user = users.get(username);
  if (user && data.newPassword) user.passwordHash = fnvHash(username + '|' + data.newPassword + '|CrownAndGroveUser');
  recoveryCodes.delete(email);
  json(res, 200, { ok: true, message: 'Password reset' });
}

// ---------------- Router ----------------
// One-time bootstrap: grant the app's publishable key table-level privileges
// on POS sync tables and allow the Shop Owner (admin) to verify/reject pending
// cashier accounts through Supabase REST. RLS policies still govern access.
let cloudSyncGrantsReady = false;
async function ensureCloudSyncGrants(){
  if(cloudSyncGrantsReady || !isModeA()) return;
  try{
    await dbQuery('GRANT SELECT, INSERT, UPDATE, DELETE ON public.pos_profiles, public.pos_products, public.pos_sales, public.pos_expenses, public.pos_credit_payments TO anon, authenticated');
    await dbQuery('ALTER TABLE public.installations ADD COLUMN IF NOT EXISTS binding_released BOOLEAN NOT NULL DEFAULT FALSE');
    await dbQuery('ALTER TABLE public.installations ADD COLUMN IF NOT EXISTS username TEXT');
    await dbQuery('ALTER TABLE public.installations ADD COLUMN IF NOT EXISTS transferred_from TEXT');
    await dbQuery('ALTER TABLE public.installations ADD COLUMN IF NOT EXISTS transferred_to TEXT');
    await dbQuery('ALTER TABLE public.pos_profiles ADD COLUMN IF NOT EXISTS device_id TEXT');
    await dbQuery(`CREATE TABLE IF NOT EXISTS public.pos_device_users (
      device_id TEXT NOT NULL,
      username TEXT NOT NULL,
      shop_code TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (device_id, username)
    )`);
    await dbQuery('CREATE INDEX IF NOT EXISTS pos_device_users_username_idx ON public.pos_device_users(username)');
    await dbQuery('ALTER TABLE public.pos_device_users ENABLE ROW LEVEL SECURITY');
    await dbQuery(`CREATE TABLE IF NOT EXISTS public.pos_shop_config (
      shop_code TEXT PRIMARY KEY,
      shops JSONB NOT NULL DEFAULT '[]'::jsonb,
      active_shop TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await dbQuery('ALTER TABLE public.pos_shop_config ENABLE ROW LEVEL SECURITY');
    await dbQuery('GRANT SELECT, INSERT, UPDATE, DELETE ON public.pos_shop_config TO anon, authenticated');
    await dbQuery('DROP POLICY IF EXISTS "pos shop config all" ON public.pos_shop_config');
    await dbQuery('CREATE POLICY "pos shop config all" ON public.pos_shop_config FOR ALL TO anon, authenticated USING (true) WITH CHECK (true)');
    await dbQuery('ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS shop_code TEXT');
    await dbQuery('GRANT SELECT, INSERT ON public.audit_log TO anon, authenticated');
    await dbQuery(`DO $$
      DECLARE t TEXT;
      BEGIN
        FOREACH t IN ARRAY ARRAY['pos_profiles','pos_products','pos_sales','pos_expenses','pos_credit_payments'] LOOP
          EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS shop_name TEXT', t);
          EXECUTE format('DROP POLICY IF EXISTS "pos read all" ON %I', t);
          EXECUTE format('CREATE POLICY "pos read all" ON %I FOR SELECT TO anon, authenticated USING (true)', t);
          EXECUTE format('DROP POLICY IF EXISTS "pos insert" ON %I', t);
          EXECUTE format('CREATE POLICY "pos insert" ON %I FOR INSERT TO anon, authenticated WITH CHECK (true)', t);
          EXECUTE format('DROP POLICY IF EXISTS "pos update all" ON %I', t);
          EXECUTE format('CREATE POLICY "pos update all" ON %I FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true)', t);
          EXECUTE format('DROP POLICY IF EXISTS "pos delete all" ON %I', t);
          EXECUTE format('CREATE POLICY "pos delete all" ON %I FOR DELETE TO anon, authenticated USING (true)', t);
        END LOOP;
        ALTER TABLE public.pos_sales ADD COLUMN IF NOT EXISTS category_id INTEGER;
      END $$`);
    await dbQuery('DROP POLICY IF EXISTS "pos update profiles" ON pos_profiles');
    await dbQuery('CREATE POLICY "pos update profiles" ON pos_profiles FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true)');
    await dbQuery('DROP POLICY IF EXISTS "pos delete profiles" ON pos_profiles');
    await dbQuery('CREATE POLICY "pos delete profiles" ON pos_profiles FOR DELETE TO anon, authenticated USING (true)');
    // Make PostgREST pick up pos_shop_config and the new columns immediately.
    await dbQuery("NOTIFY pgrst, 'reload schema'");
    cloudSyncGrantsReady = true;
  }catch(e){ console.error('ensureCloudSyncGrants:', e.message); }
}
async function route(req, res) {
  if(!cloudSyncGrantsReady) await ensureCloudSyncGrants();
  routeAsync(req, res).catch(err => {
    console.error('Route error:', err);
    try { json(res, 500, { error: err.message }); } catch (e) { /* headers sent */ }
  });
}
async function routeAsync(req, res) {
  const parsed = new url.URL(req.url, 'http://localhost');
  const path = parsed.pathname.toLowerCase();
  const method = (req.method || 'GET').toUpperCase();
  const deviceId = req.headers['x-device-id'] || 'demo-device';

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-device-id, x-system-token, x-system-hash');
  if (method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // Phase 3
  if (path === '/api/health') return healthRes(res);
  if (path === '/api/version') return versionRes(req, res);
  if ((path === '/api/app/download' || path === '/downloads/crownandgrovepos.apk') && (method === 'GET' || method === 'HEAD')) return appDownloadRes(req, res);
  if (path === '/api/categories') return categoriesRes(res);
  if (path === '/api/login' && method === 'POST') return loginRes(req, res);
  if (path === '/api/installation' && method === 'POST') return installationPost(req, res);
  if (path === '/api/installation' && method === 'GET') return installationGet(res, deviceId);
  if (path === '/api/sync/upload' && method === 'POST') return syncUploadRes(req, res, deviceId);
  if (path === '/api/sync/download' && method === 'GET') return syncDownloadRes(res, deviceId, parsed.searchParams.get('shopCode') || '');
  if (path === '/api/sync/pull' && method === 'GET') return syncPullRes(res, (parsed.searchParams.get('shopCode') || '').trim().toUpperCase(), deviceId);
  if (path === '/api/sync/delete' && method === 'POST') return syncDeleteRes(req, res, deviceId);
  if (path === '/api/branches/lookup' && method === 'GET') return branchLookupRes(res, (parsed.searchParams.get('shopCode') || '').trim().toUpperCase());
  if (path === '/api/branches/first' && method === 'POST') return branchFirstRes(req, res);
  if (path === '/api/backup/export') return backupExportRes(res);
  if (path === '/api/backup/import' && method === 'POST') return backupImportRes(req, res);
  if (path === '/api/users' && method === 'GET') return usersListRes(res);
  if (path === '/api/users' && method === 'POST') return usersCreateRes(req, res);

  // Feedback (any authenticated app user can submit; owner can list)
  if (path === '/api/feedback' && method === 'POST') return feedbackSubmitRes(req, res);
  if (path === '/api/audit' && method === 'POST') return auditSubmitRes(req, res);
  if (path === '/api/audit' && method === 'GET') return auditLogByShop(res, parsed.searchParams.get('shopCode') || '');

  // Phase 4 — owner (system-token protected)
  if (path.startsWith('/api/owner/')) {
    if (!requireSystem(req, res)) return;
    if (path === '/api/owner/devices') return ownerDevicesRes(req, res);
    if (path === '/api/owner/analytics') return ownerAnalyticsRes(res);
    if (path === '/api/owner/audit-log') return ownerAuditLogRes(res, (parsed.searchParams.get('shopCode') || '').trim().toUpperCase());
    if (path === '/api/owner/toggle-flag' && method === 'POST') return ownerToggleFlagRes(req, res);
    if (path === '/api/owner/send-activation' && method === 'POST') return ownerSendActivationRes(req, res);
    if (path === '/api/owner/permissions') return ownerPermissionsRes(res);
    if (path === '/api/owner/branches' && method === 'GET') return ownerBranchesRes(req, res);
    if (path === '/api/owner/branches' && method === 'POST') return ownerCreateBranchRes(req, res);
    if (path === '/api/owner/branches' && method === 'DELETE') return ownerDeleteBranchRes(req, res);
    if (path === '/api/owner/reset-network-data' && method === 'POST') return ownerResetNetworkDataRes(req, res);
    if (path === '/api/owner/block-device' && method === 'POST') return ownerBlockDeviceRes(req, res);
    if (path === '/api/owner/suspend-device' && method === 'POST') return ownerSuspendDeviceRes(req, res);
    if (path === '/api/owner/hide-device' && method === 'POST') return ownerHideDeviceRes(req, res);
    if (path === '/api/owner/delete-device' && method === 'POST') return ownerDeleteDeviceRes(req, res);
    if (path === '/api/owner/release-device' && method === 'POST') return ownerReleaseDeviceRes(req, res);
    if (path === '/api/owner/set-storage-limit' && method === 'POST') return ownerSetStorageLimitRes(req, res);
    if (path === '/api/owner/storage-report') return ownerStorageReportRes(req, res);
    if (path === '/api/owner/revoke-activation' && method === 'POST') return ownerRevokeActivationRes(req, res);
    if (path === '/api/owner/reset-password' && method === 'POST') return ownerResetPasswordRes(req, res);
    if (path === '/api/owner/suspend-user' && method === 'POST') return ownerSuspendUserRes(req, res);
    if (path === '/api/owner/pending-users' && method === 'GET') return ownerPendingUsersRes(res);
    if (path === '/api/owner/verify-user' && method === 'POST') return ownerVerifyUserRes(req, res);
    if (path === '/api/owner/delete-user' && method === 'DELETE') return ownerDeleteUserRes(req, res);
    if (path === '/api/owner/device-usage') return ownerDeviceUsageRes(req, res);
    if (path === '/api/owner/feedback' && method === 'GET') return ownerFeedbackRes(req, res);
    if (path === '/api/owner/feedback/respond' && method === 'POST') return ownerFeedbackRespondRes(req, res);
    if (path === '/api/owner/feedback' && method === 'DELETE') return ownerFeedbackDeleteRes(req, res);
    return json(res, 404, { error: 'Not found' });
  }

  // Phase 5
  if (path === '/api/payments/stk-push' && method === 'POST') return stkPushRes(req, res);
  if (path.startsWith('/api/payments/status/') && method === 'GET') return paymentStatusRes(res, path.replace('/api/payments/status/', ''));
  if (path === '/api/whatsapp/message' && method === 'POST') return whatsappMessageRes(req, res);
  if (path === '/api/etims/status') return etimsStatusRes(res);
  if (path === '/api/etims/export' && method === 'POST') return etimsExportRes(req, res);

  // Phase 6
  if (path === '/api/auth/recover-request' && method === 'POST') return recoverRequestRes(req, res);
  if (path === '/api/auth/recover-reset' && method === 'POST') return recoverResetRes(req, res);

  json(res, 404, { error: 'Not found' });
}

const server = http.createServer(route);
server.listen(PORT, () => {
  console.log('Crown & Grove POS Backend running at http://localhost:' + PORT);
  console.log('Phase 7 — API contract v1.6.1 — Mode ' + (DATABASE_URL && pg ? 'A pending probe' : 'B (demo/in-memory)'));
});
console.log('Backend initialising...');