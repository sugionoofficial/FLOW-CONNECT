'use strict';
// Sambungan DevTools saat PC sibuk: jawaban lambat ≠ browser tertutup (dulu akun langsung "Tidak terhubung").
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FlowSession } = require('../src/main/flow');
const { existingDebugPort, isRefused } = require('../src/main/browser');

function server(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}
const session = (port) => {
  const s = new FlowSession({ profileDir: os.tmpdir(), flowUrl: 'https://flow.google.com/', getBrowser: () => ({ path: 'x' }), targetTimeouts: [150, 300, 600] });
  s.port = port;
  return s;
};

test('DevTools lambat menjawab → diulang dengan batas lebih panjang, sambungan TIDAK diputus', async () => {
  let n = 0;
  const srv = await server((req, res) => {
    n++;
    const delay = n === 1 ? 400 : 200; // percobaan 1 melewati batas 150 ms, percobaan 2 (300 ms) berhasil
    setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('[]'); }, delay);
  });
  const s = session(srv.address().port);
  assert.deepStrictEqual(await s._targets(), []);
  assert.ok(s.connected);
  assert.strictEqual(n, 2);
  srv.close();
});

test('DevTools terus lambat → CDP_TIMEOUT (bisa diulang), akun tetap terhubung', async () => {
  const srv = await server((req, res) => { setTimeout(() => { res.writeHead(200); res.end('[]'); }, 1500); });
  const s = session(srv.address().port);
  await assert.rejects(s._targets(), /CDP_TIMEOUT/);
  assert.ok(s.connected, 'port dipertahankan');
  srv.closeAllConnections();
  srv.close();
});

test('Port ditolak (browser benar-benar tertutup) → BROWSER_CLOSED & terputus', async () => {
  const srv = await server(() => {});
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  const s = session(port);
  await assert.rejects(s._targets(), /BROWSER_CLOSED/);
  assert.strictEqual(s.connected, false);
  await assert.rejects(s._targets(), /NOT_CONNECTED/);
});

test('existingDebugPort: lambat diberi kesempatan kedua; ditolak → null; isRefused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-port-'));
  let n = 0;
  const srv = await server((req, res) => { n++; setTimeout(() => { res.writeHead(200); res.end('{}'); }, n === 1 ? 300 : 10); });
  const port = srv.address().port;
  fs.writeFileSync(path.join(dir, 'DevToolsActivePort'), `${port}\n/devtools/browser/x`);
  assert.strictEqual(await existingDebugPort(dir, { timeout: 150 }), null, 'satu percobaan singkat gagal');
  n = 0;
  assert.strictEqual(await existingDebugPort(dir, { timeout: 150, tries: 2 }), port, 'percobaan kedua berhasil');
  srv.closeAllConnections();
  await new Promise((r) => srv.close(r));
  assert.strictEqual(await existingDebugPort(dir, { timeout: 150, tries: 2 }), null);
  assert.ok(isRefused(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })));
  assert.ok(!isRefused(new Error('TIMEOUT')));
  fs.rmSync(dir, { recursive: true, force: true });
});
