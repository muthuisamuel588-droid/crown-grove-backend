#!/usr/bin/env node
/*
 * Phase 9 Mode B smoke test for the Crown & Grove backend.
 * Runs the server in memory (no DATABASE_URL) on a random port and checks:
 *   - token login/refresh/revoke/session and device binding
 *   - static x-system-hash rejection
 *   - crash reporting, consolidated report, audit CSV, sync restore, eTIMS queue
 *   - rate limiting and strict credential checks
 * Usage: node scripts/smoke-test.js
 */
const { spawn } = require('child_process');
const path = require('path');

const PORT = 4700 + Math.floor(Math.random() * 200);
const BASE = 'http://127.0.0.1:' + PORT;
const serverPath = path.resolve(__dirname, '..', 'server.js');
let passed = 0, failed = 0;

function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name, extra !== undefined ? JSON.stringify(extra) : ''); }
}
async function req(method, p, body, headers) {
  const res = await fetch(BASE + p, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { raw: text }; }
  return { status: res.status, headers: res.headers, data, text };
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

(async () => {
  const env = Object.assign({}, process.env, { PORT: String(PORT) });
  delete env.DATABASE_URL;
  delete env.SUPABASE_URL;
  delete env.SUPABASE_SECRET_KEY;
  const child = spawn(process.execPath, [serverPath], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', d => { logs += d.toString(); });
  child.stderr.on('data', d => { logs += d.toString(); });
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try {
        const r = await fetch(BASE + '/api/health');
        if (r.ok) { ready = true; break; }
      } catch (e) {}
      await sleep(150);
    }
    check('server starts in Mode B', ready, logs.slice(-300));
    if (!ready) throw new Error('server did not start');

    let r = await req('GET', '/api/health');
    check('health returns ok and version', r.status === 200 && r.data.status === 'ok' && /Mode B/.test(r.data.mode || '') && !!r.data.version, r.data);
    r = await req('GET', '/api/version');
    check('version endpoint responds', r.status === 200 && r.data.ok && typeof r.data.latest === 'string', r.data);

    // system login + token pair
    r = await req('POST', '/api/login', { username: 'system', password: 'crown-grove-system', deviceId: 'smoke-dev-1' }, { 'x-device-id': 'smoke-dev-1' });
    check('system login returns token pair', r.status === 200 && r.data.ok === true && !!r.data.accessToken && !!r.data.refreshToken && r.data.user.role === 'system', r.data);
    const access1 = r.data.accessToken, refresh1 = r.data.refreshToken;

    // legacy static hash must be rejected
    r = await req('GET', '/api/owner/devices', undefined, { 'x-device-id': 'smoke-dev-1', 'x-system-hash': 'fnv3f1a98c9' });
    check('static x-system-hash rejected', r.status === 401 && r.data.code === 'AUTH_REQUIRED', r.data);

    // owner endpoint with bearer + matching device
    r = await req('GET', '/api/owner/devices', undefined, { 'x-device-id': 'smoke-dev-1', 'Authorization': 'Bearer ' + access1 });
    check('owner endpoint accepts bearer + matching device', r.status === 200 && r.data.ok === true, r.data);
    r = await req('GET', '/api/owner/devices', undefined, { 'x-device-id': 'other-dev', 'Authorization': 'Bearer ' + access1 });
    check('owner endpoint rejects mismatched device', r.status === 401 && r.data.code === 'DEVICE_MISMATCH', r.data);

    // session
    r = await req('GET', '/api/auth/session', undefined, { 'x-device-id': 'smoke-dev-1', 'Authorization': 'Bearer ' + access1 });
    check('auth/session returns user', r.status === 200 && r.data.ok && r.data.user.username === 'system', r.data);
    r = await req('GET', '/api/auth/session', undefined, { 'x-device-id': 'smoke-dev-1' });
    check('auth/session without token is 401', r.status === 401, r.data);

    // refresh rotation + replay rejection
    r = await req('POST', '/api/auth/refresh', { refreshToken: refresh1 }, { 'x-device-id': 'other-dev' });
    check('refresh rejects mismatched device', r.status === 401 && r.data.code === 'DEVICE_MISMATCH', r.data);
    r = await req('POST', '/api/auth/refresh', { refreshToken: refresh1 }, { 'x-device-id': 'smoke-dev-1' });
    check('refresh rotates token pair', r.status === 200 && r.data.ok && !!r.data.accessToken && !!r.data.refreshToken && r.data.refreshToken !== refresh1, r.data);
    const refresh2 = r.data.refreshToken;
    r = await req('POST', '/api/auth/refresh', { refreshToken: refresh1 }, { 'x-device-id': 'smoke-dev-1' });
    check('old refresh token rejected after rotation', r.status === 401 && r.data.code === 'REFRESH_INVALID', r.data);

    // revoke
    r = await req('POST', '/api/auth/revoke', { refreshToken: refresh2 }, { 'x-device-id': 'smoke-dev-1' });
    check('revoke returns ok', r.status === 200 && r.data.ok && r.data.revoked >= 1, r.data);
    r = await req('POST', '/api/auth/refresh', { refreshToken: refresh2 }, { 'x-device-id': 'smoke-dev-1' });
    check('revoked refresh token rejected', r.status === 401 && r.data.code === 'REFRESH_INVALID', r.data);

    // fresh login for owner tests
    r = await req('POST', '/api/login', { username: 'system', password: 'crown-grove-system' }, { 'x-device-id': 'smoke-dev-1' });
    const authH = { 'x-device-id': 'smoke-dev-1', 'Authorization': 'Bearer ' + r.data.accessToken };

    // crash submit / list / clear
    r = await req('POST', '/api/crash', {
      deviceId: 'smoke-dev-1', shopCode: 'SMK1', appVersion: '1.9.0', platform: 'webview', username: 'system',
      crashes: [{ message: 'Smoke test crash', stack: 'Error: boom\n at test', context: 'smoke', occurredAt: new Date().toISOString(), platform: 'android-native', appVersion: '1.9.0' }],
    }, { 'x-device-id': 'smoke-dev-1' });
    check('crash submit recorded', r.status === 200 && r.data.ok && r.data.recorded === 1, r.data);
    r = await req('GET', '/api/owner/crashes?shopCode=SMK1', undefined, authH);
    check('owner crashes lists new crash', r.status === 200 && r.data.crashes.some(c => c.message === 'Smoke test crash' && c.shopCode === 'SMK1'), r.data);
    r = await req('DELETE', '/api/owner/crashes', { all: true }, authH);
    check('owner crashes clear all', r.status === 200 && r.data.ok, r.data);
    r = await req('GET', '/api/owner/crashes', undefined, authH);
    check('owner crashes empty after clear', r.status === 200 && r.data.crashes.length === 0, r.data);

    // consolidated report json + csv
    r = await req('GET', '/api/owner/consolidated-report?from=2026-01-01&to=2026-12-31', undefined, authH);
    check('consolidated report json', r.status === 200 && r.data.ok && r.data.totals && Array.isArray(r.data.shops), r.data);
    r = await req('GET', '/api/owner/consolidated-report?format=csv&from=2026-01-01&to=2026-12-31', undefined, authH);
    check('consolidated report csv', r.status === 200 && /text\/csv/.test(r.headers.get('content-type') || '') && /Shop Code/.test(r.text), { status: r.status, ct: r.headers.get('content-type') });
    r = await req('GET', '/api/owner/audit-export.csv', undefined, authH);
    check('audit export csv header', r.status === 200 && /text\/csv/.test(r.headers.get('content-type') || '') && /Timestamp/.test(r.text), { status: r.status });

    // sync restore
    r = await req('POST', '/api/sync/restore', { shopCode: 'SMK1' }, { 'x-device-id': 'smoke-dev-1' });
    check('sync restore ok', r.status === 200 && r.data.ok === true && r.data.restored === true && Array.isArray(r.data.sales), r.data);

    // eTIMS
    r = await req('GET', '/api/etims/status');
    check('etims status reports offline-export', r.status === 200 && r.data.ok && r.data.etimsConnected === false && r.data.mode === 'offline-export', r.data);
    r = await req('POST', '/api/etims/export', {
      saleId: 'sale-smoke-1', shopCode: 'SMK1', businessName: 'Smoke Shop', kraPin: 'P051234567X', currency: 'KES',
      sale: { id: 'sale-smoke-1', receipt_no: 'R-0001', date: new Date().toISOString(), total: 1160, vat: 160, subtotal: 1000, items: [{ name: 'Sugar', qty: 2, price: 580 }], payment: 'Cash', status: 'completed' },
    }, { 'x-device-id': 'smoke-dev-1' });
    check('etims export queues payload', r.status === 200 && r.data.ok && Array.isArray(r.data.exports) && r.data.exports.length === 1 && r.data.exports[0].payload.schema === 'crown-grove-etims-v1', r.data);
    r = await req('GET', '/api/etims/status');
    check('etims pending count incremented', r.status === 200 && r.data.pendingExports === 1, r.data);
    r = await req('GET', '/api/owner/etims/exports', undefined, authH);
    check('owner etims exports lists queue', r.status === 200 && r.data.exports.some(x => x.receiptNo === 'R-0001' && x.status === 'pending_submission'), r.data);

    // audit log
    r = await req('GET', '/api/owner/audit-log?shopCode=SMK1', undefined, authH);
    check('owner audit-log works', r.status === 200 && r.data.ok && Array.isArray(r.data.auditLog), r.data);

    // rate limiting on auth
    let got429 = false, lastData = null;
    for (let i = 0; i < 16; i++) {
      const rr = await req('POST', '/api/login', { username: 'nobody', password: 'wrong' }, { 'x-forwarded-for': '10.9.9.9', 'x-device-id': 'rl-dev' });
      if (rr.status === 429) { got429 = true; lastData = rr.data; break; }
      await sleep(5);
    }
    check('login rate limit triggers 429', got429 && lastData && lastData.code === 'RATE_LIMITED', lastData);

    // strict credentials
    r = await req('POST', '/api/login', { username: 'system', password: 'wrong-password' }, { 'x-device-id': 'smoke-dev-1', 'x-forwarded-for': '10.9.9.10' });
    check('wrong system password rejected', r.status === 401, r.data);
    r = await req('POST', '/api/login', { username: 'system', password: 'system123' }, { 'x-device-id': 'smoke-dev-1', 'x-forwarded-for': '10.9.9.12' });
    check('legacy system password accepted', r.status === 200 && r.data.ok && r.data.user.role === 'system', r.data);
    r = await req('POST', '/api/login', { username: 'system', passwordHash: 'fnv3f1a98c9' }, { 'x-device-id': 'smoke-dev-1', 'x-forwarded-for': '10.9.9.13' });
    check('legacy system hash accepted', r.status === 200 && r.data.ok, r.data);
    r = await req('POST', '/api/login', { username: 'system', passwordHash: 'fnva7c1b393' }, { 'x-device-id': 'smoke-dev-1', 'x-forwarded-for': '10.9.9.11' });
    check('system login via passwordHash fallback accepted', r.status === 200 && r.data.ok, r.data);

    console.log('\nRESULT passed=' + passed + ' failed=' + failed);
    if (failed) process.exitCode = 1;
  } catch (err) {
    console.error('SMOKE ERROR', err, '\nserver logs:\n' + logs.slice(-1000));
    process.exitCode = 1;
  } finally {
    child.kill('SIGTERM');
    await sleep(200);
    try { child.kill('SIGKILL'); } catch (e) {}
  }
})();
