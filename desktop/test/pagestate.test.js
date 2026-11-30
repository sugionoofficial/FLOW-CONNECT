'use strict';
// Uji murni penilaian keadaan halaman saat masuk ke Google Flow (pagestate.js).
const test = require('node:test');
const assert = require('node:assert');
const { classifyPage, classifyLoginUrl, traceEntry } = require('../src/main/pagestate');

const O = { flowHost: 'flow.google.com', loginHost: 'accounts.google.com' };
const snap = (o) => ({ ready: 'complete', headings: [], buttons: [], inputs: [], accounts: [], dialogs: 0, text: '', ...o });
const c = (o, x = {}) => classifyPage(snap(o), { ...O, ...x });

test('Flow: sudah masuk → selesai (beranda / project)', () => {
  assert.strictEqual(c({ url: 'https://flow.google.com/', signedIn: true }).state, 'flow_home');
  const p = c({ url: 'https://flow.google.com/project/abc', signedIn: true, projectId: 'abc' });
  assert.deepStrictEqual([p.state, p.action.type], ['flow_project', 'done']);
});

test('Flow tanpa sesi: tombol masuk diklik; tombol terlarang tidak pernah', () => {
  const r = c({ url: 'https://flow.google.com/', buttons: [{ label: 'Sign out' }, { label: 'Upgrade' }, { label: 'Create with Flow' }] });
  assert.deepStrictEqual([r.state, r.action.type, r.action.target.label], ['flow_signed_out', 'click', 'Create with Flow']);
  assert.strictEqual(c({ url: 'https://flow.google.com/', buttons: [{ label: 'Masuk' }] }).action.target.label, 'Masuk');
  assert.strictEqual(c({ url: 'https://flow.google.com/', buttons: [{ label: 'Sign in', disabled: true }] }).action.type, 'wait');
  // tanpa tombol: tunggu dulu, lalu (halaman diam) jalur login resmi
  assert.strictEqual(c({ url: 'https://flow.google.com/' }).action.type, 'wait');
  assert.strictEqual(c({ url: 'https://flow.google.com/' }, { stableMs: 7000 }).action.type, 'login');
  assert.strictEqual(c({ url: 'https://flow.google.com/', ready: 'interactive', buttons: [{ label: 'Sign in' }] }).state, 'loading');
});

test('Flow tidak tersedia → gagal dengan kode jelas', () => {
  const r = c({ url: 'https://flow.google.com/', signedIn: true, blocked: 'Flow isn’t available in your country' });
  assert.deepStrictEqual([r.state, r.action.code], ['flow_unavailable', 'FLOW_UNAVAILABLE']);
  assert.strictEqual(c({ url: 'https://flow.google.com/', headings: ['Flow isn’t available in your country yet'] }).action.code, 'FLOW_UNAVAILABLE');
});

test('Pemilih akun Google: akun yang benar (email persis); tidak menebak bila tidak ada', () => {
  const accounts = [{ email: 'a@gmail.com', i: 0 }, { email: 'Kreator@Gmail.com', i: 1 }];
  const r = c({ url: 'https://accounts.google.com/v3/signin/accountchooser', accounts }, { email: 'kreator@gmail.com' });
  assert.deepStrictEqual([r.state, r.action.type, r.action.target.account], ['google_chooser', 'click', 'Kreator@Gmail.com']);
  assert.strictEqual(c({ url: 'https://accounts.google.com/AccountChooser', accounts }, { email: 'x@gmail.com' }).action.type, 'needUser');
  assert.strictEqual(c({ url: 'https://accounts.google.com/AccountChooser', accounts }).action.type, 'needUser', 'banyak akun tanpa email → pengguna');
  assert.strictEqual(c({ url: 'https://accounts.google.com/AccountChooser', accounts: [accounts[0]] }).action.target.account, 'a@gmail.com', 'satu akun saja → akun itu');
});

test('Halaman akun Google yang butuh pengguna / penolakan / persetujuan / tawaran keamanan', () => {
  assert.strictEqual(c({ url: 'https://accounts.google.com/v3/signin/challenge/pwd', inputs: [{ type: 'password' }] }).state, 'google_password');
  assert.strictEqual(c({ url: 'https://accounts.google.com/v3/signin/challenge/totp', inputs: [{ type: 'tel' }] }).state, 'google_challenge');
  assert.strictEqual(c({ url: 'https://accounts.google.com/v3/signin/x', inputs: [{ type: 'password' }] }).state, 'google_password');
  // chip akun terpilih (data-identifier) di halaman sandi / verifikasi → BUKAN pemilih akun
  const chip = [{ email: 'kreator@gmail.com', i: 0 }];
  assert.strictEqual(c({ url: 'https://accounts.google.com/v3/signin/challenge/pwd', accounts: chip, inputs: [{ type: 'password' }] }, { email: 'kreator@gmail.com' }).state, 'google_password');
  assert.strictEqual(c({ url: 'https://accounts.google.com/v3/signin/challenge/ipp', accounts: chip, inputs: [{ type: 'tel' }] }, { email: 'kreator@gmail.com' }).state, 'google_challenge');
  assert.strictEqual(c({ url: 'https://accounts.google.com/v3/signin/x', accounts: chip, inputs: [{ type: 'text' }] }, { email: 'kreator@gmail.com' }).action.type, 'wait', 'chip + kolom isian tak dikenal → tidak diklik');
  assert.strictEqual(c({ url: 'https://accounts.google.com/v3/signin/identifier', inputs: [{ type: 'email', name: 'identifier' }] }).state, 'google_email');
  assert.strictEqual(c({ url: 'https://accounts.google.com/x', headings: ['Verify it’s you'] }).action.type, 'needUser');
  const rj = c({ url: 'https://accounts.google.com/v3/signin/rejected?rrk=46' });
  assert.deepStrictEqual([rj.state, rj.action.code], ['google_rejected', 'LOGIN_REJECTED']);
  const cs = c({ url: 'https://accounts.google.com/signin/oauth/consent', buttons: [{ label: 'Cancel' }, { label: 'Continue' }] });
  assert.deepStrictEqual([cs.state, cs.action.target.label], ['google_consent', 'Continue']);
  const gi = c({ url: 'https://gds.google.com/web/recoveryoptions', buttons: [{ label: 'Update' }, { label: 'Not now' }] });
  assert.deepStrictEqual([gi.state, gi.action.target.label], ['google_interstitial', 'Not now']);
  assert.strictEqual(c({ url: 'https://accounts.google.com/CheckCookie' }).action.type, 'wait');
});

test('Tab kosong / halaman lain → buka Flow; galat agen → tunggu', () => {
  assert.strictEqual(c({ url: 'about:blank', host: '' }).action.type, 'navigate');
  assert.strictEqual(c({ url: 'https://example.com/' }).action.type, 'navigate');
  assert.strictEqual(classifyPage({ error: 'CDP_TIMEOUT' }, O).action.type, 'wait');
});

test('Inspeksi pasif kartu login: alamat log jaringan → langkah login', () => {
  const k = (u) => classifyLoginUrl(u, O);
  assert.strictEqual(k('https://accounts.google.com/v3/signin/identifier?flowName=x'), 'google_email');
  assert.strictEqual(k('https://accounts.google.com/v3/signin/challenge/pwd?TL=1'), 'google_password');
  assert.strictEqual(k('https://accounts.google.com/v3/signin/challenge/totp'), 'google_challenge');
  assert.strictEqual(k('https://accounts.google.com/v3/signin/accountchooser'), 'google_chooser');
  assert.strictEqual(k('https://accounts.google.com/v3/signin/rejected'), 'google_rejected');
  assert.strictEqual(k('https://flow.google.com/'), 'flow');
  assert.strictEqual(k('https://flow.google.com/_/AiSandbox/data/batchexecute'), null);
  assert.strictEqual(k('https://accounts.google.com/ListAccounts?x'), null);
  assert.strictEqual(k('https://fonts.gstatic.com/x.woff2'), null);
});

test('Jejak inspeksi: alamat tanpa parameter, isi kolom tidak dicatat', () => {
  const s = snap({ url: 'https://accounts.google.com/v3/signin/challenge/pwd?TL=rahasia', title: 'Sign in', inputs: [{ type: 'password', name: 'Passwd' }] });
  const e = traceEntry(s, classifyPage(s, O));
  assert.strictEqual(e.url, 'https://accounts.google.com/v3/signin/challenge/pwd');
  assert.deepStrictEqual(e.inputs, ['password']);
  assert.ok(!JSON.stringify(e).includes('rahasia'));
});
