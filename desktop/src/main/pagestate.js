'use strict';
// Inspeksi halaman → keadaan yang PASTI (bukan tebakan) → satu langkah yang sudah diketahui.
// Dipakai saat masuk ke Google Flow setelah kartu login: tab dibaca (alamat, judul, judul bagian, tombol, kolom isian,
// daftar akun, teks dialog), dicocokkan dengan keadaan yang dikenal, lalu aplikasi melakukan langkah untuk keadaan itu.
// Murni (tanpa DOM / jaringan) → bisa dites.

const SIGN_IN_BTN = /^(sign in|sign in with google|log ?in|masuk|masuk dengan google|login|iniciar sesión|entrar|se connecter|anmelden|accedi|create with (google )?flow|get started|try (google )?flow|coba flow|mulai|mulai membuat|start creating)$/i;
const CONSENT_BTN = /^(continue|allow|lanjutkan|izinkan|next|berikutnya|confirm|konfirmasi|yes|ya)$/i;
const SKIP_BTN = /^(not now|skip|cancel|remind me later|later|no thanks|lain kali|lewati|nanti|batal|tidak,? terima kasih)$/i;
const FORBIDDEN_BTN = /sign ?out|log ?out|keluar|logout|remove account|hapus akun|subscribe|upgrade|langganan|beli|buy|purchase|delete|hapus/i;
const CHALLENGE_TEXT = /verify (it['’]s|that it['’]s) you|2-step verification|two-step|verifikasi (bahwa )?ini (adalah )?anda|verifikasi 2 langkah|check your phone|periksa (ponsel|hp)|confirm (it['’]s|that it['’]s) you|enter the code|masukkan kode/i;
const UNAVAILABLE_TEXT = /(isn['’]t|is not|not) (yet )?available in your (country|region)|tidak tersedia di (negara|wilayah)|not available for (your|this) account|tidak tersedia untuk akun|you don['’]t have access|anda tidak memiliki akses|age requirement|persyaratan usia/i;
const TOS_TEXT = /terms of service|ketentuan layanan|persyaratan layanan|privacy policy|kebijakan privasi/i;

/** Label keadaan (ditampilkan di aplikasi). */
const LABELS = {
  blank: 'Tab kosong — membuka Google Flow',
  loading: 'Halaman sedang dimuat',
  flow_project: 'Google Flow: project terbuka',
  flow_home: 'Google Flow: beranda (sudah masuk)',
  flow_tos: 'Google Flow: persetujuan ketentuan',
  flow_signed_out: 'Google Flow: belum masuk (halaman depan)',
  flow_unavailable: 'Google Flow tidak tersedia untuk akun ini',
  google_chooser: 'Google: pilih akun',
  google_email: 'Google: meminta email',
  google_password: 'Google: meminta kata sandi',
  google_challenge: 'Google: verifikasi ("Verify it\'s you" / 2 langkah)',
  google_consent: 'Google: konfirmasi lanjut',
  google_interstitial: 'Google: tawaran keamanan akun (dilewati)',
  google_rejected: 'Google menolak browser ini',
  google_redirect: 'Google: mengalihkan',
  other: 'Halaman lain',
  unknown: 'Halaman tidak dikenal'
};

const host = (u) => { try { return new URL(u).host; } catch { return ''; } };
const isGoogleHost = (h, loginHost) => h === loginHost || /(^|\.)google\.com$/.test(h) || /(^|\.)google\.[a-z.]+$/.test(h);
const pick = (buttons, re) => (buttons || []).find((b) => b && !b.disabled && re.test(String(b.label || '').trim()) && !FORBIDDEN_BTN.test(b.label));

/**
 * @param {object} snap hasil agen `inspect` (lihat agent.js)
 * @param {{flowHost:string, loginHost?:string, email?:string, stableMs?:number}} o  stableMs = lama halaman tidak berubah
 * @returns {{state:string, label:string, action:{type:'done'|'wait'|'click'|'navigate'|'login'|'needUser'|'fail', target?:object, code?:string, detail?:string}}}
 */
function classifyPage(snap, o = {}) {
  const out = (state, action) => ({ state, label: LABELS[state] || state, action });
  if (!snap || snap.error) return out('loading', { type: 'wait' });
  const url = String(snap.url || '');
  const h = snap.host || host(url);
  const path = String(snap.path || (() => { try { return new URL(url).pathname; } catch { return ''; } })());
  const text = `${snap.title || ''} | ${(snap.headings || []).join(' | ')} | ${snap.dialogText || ''} | ${snap.text || ''}`;
  const buttons = snap.buttons || [];
  const inputs = (snap.inputs || []).filter((i) => i && !i.hidden);
  if (!h || /^(about:blank|chrome:\/\/newtab|chrome-search:)/.test(url)) return out('blank', { type: 'navigate' });

  // ---- Google Flow ----
  if (h === o.flowHost) {
    if (snap.ready && snap.ready !== 'complete') return out('loading', { type: 'wait' });
    if (snap.blocked || UNAVAILABLE_TEXT.test(text)) return out('flow_unavailable', { type: 'fail', code: 'FLOW_UNAVAILABLE', detail: snap.blocked || (snap.headings || [])[0] || snap.title || '' });
    if (snap.signedIn) {
      // dialog persetujuan pertama kali (ditangani lebih lengkap saat project baru dibuat — di sini cukup dikenali)
      if (snap.dialogs && TOS_TEXT.test(snap.dialogText || '')) return out('flow_tos', { type: 'done' });
      return snap.projectId ? out('flow_project', { type: 'done' }) : out('flow_home', { type: 'done' });
    }
    const b = pick(buttons, SIGN_IN_BTN);
    if (b) return out('flow_signed_out', { type: 'click', target: b });
    // halaman sudah selesai & diam beberapa detik, tetap tanpa sesi dan tanpa tombol masuk → jalur login Google resmi
    if (snap.ready === 'complete' && (o.stableMs || 0) >= 6000) return out('flow_signed_out', { type: 'login' });
    return out('loading', { type: 'wait' }); // WIZ / tombol belum siap
  }

  // ---- Akun Google ----
  if (isGoogleHost(h, o.loginHost)) {
    if (/\/signin\/rejected\b/.test(path)) return out('google_rejected', { type: 'fail', code: 'LOGIN_REJECTED', detail: 'Google: "This browser or app may not be secure"' });
    if (snap.ready && snap.ready !== 'complete') return out('loading', { type: 'wait' });
    // kata sandi / verifikasi DULU: halaman itu menampilkan "chip" akun terpilih (bisa ber-data-identifier) → bukan pemilih akun
    if (/\/challenge\/(pwd|password)\b/i.test(path) || inputs.some((i) => i.type === 'password')) return out('google_password', { type: 'needUser' });
    if (/\/challenge\/|\/speedbump|selectchallenge|\/signin\/v2\/challenge/i.test(path) || CHALLENGE_TEXT.test(text)) return out('google_challenge', { type: 'needUser', detail: (snap.headings || [])[0] || '' });
    const accounts = (snap.accounts || []).filter((a) => a && a.email);
    if (/accountchooser|\/AccountChooser|\/selectaccount/i.test(path) || (accounts.length && !inputs.length)) {
      const want = String(o.email || '').toLowerCase();
      const hit = (want && accounts.find((a) => a.email.toLowerCase() === want)) || (accounts.length === 1 && !want ? accounts[0] : null) ||
        (accounts.length === 1 && want && accounts[0].email.toLowerCase() === want ? accounts[0] : null);
      if (hit) return out('google_chooser', { type: 'click', target: { account: hit.email, i: hit.i, label: hit.label || hit.email } });
      return out('google_chooser', { type: 'needUser', detail: want ? `akun ${want} tidak ada di daftar` : `${accounts.length} akun di daftar — pilih sendiri` });
    }
    if (inputs.some((i) => i.type === 'email' || /identifier|email/i.test(`${i.name} ${i.auto}`))) return out('google_email', { type: 'needUser' });
    if (/\/(o\/oauth2|signin\/oauth|v3\/signin\/confirm|signin\/continue)/i.test(path)) {
      const b = pick(buttons, CONSENT_BTN);
      return b ? out('google_consent', { type: 'click', target: b }) : out('google_consent', { type: 'needUser' });
    }
    if (/^gds\.google\.com$|^myaccount\.google\.com$/.test(h) || /recovery|interstitial|\/web\/(chip|recoveryoptions|homeaddress)/i.test(path)) {
      const b = pick(buttons, SKIP_BTN);
      if (b) return out('google_interstitial', { type: 'click', target: b });
    }
    return out('google_redirect', { type: 'wait' });
  }
  return out('other', { type: 'navigate' });
}

/**
 * Alamat dari log jaringan kartu login → langkah login Google yang sedang tampil (tanpa menyentuh halaman).
 * @returns {string|null} kunci LABELS atau null (alamat lain / sumber daya)
 */
function classifyLoginUrl(u, o = {}) {
  let x;
  try { x = new URL(u); } catch { return null; }
  if (x.host === o.flowHost) return /^\/(_|static|assets|fx\/_next|favicon)/.test(x.pathname) ? null : 'flow';
  if (x.host !== 'accounts.google.com' && x.host !== o.loginHost) return null;
  const p = x.pathname;
  if (/\/signin\/rejected\b/.test(p)) return 'google_rejected';
  if (/accountchooser|AccountChooser/i.test(p)) return 'google_chooser';
  if (/\/challenge\/pwd|\/challenge\/password/i.test(p)) return 'google_password';
  if (/\/challenge\/|selectchallenge|speedbump/i.test(p)) return 'google_challenge';
  if (/\/signin\/identifier|ServiceLogin|\/v3\/signin\/?$/i.test(p)) return 'google_email';
  if (/CheckCookie|SetSID|\/signin\/continue|\/accounts\/SetOSID/i.test(p)) return 'google_redirect';
  return null;
}

/** Ringkas cuplikan untuk laporan inspeksi (tanpa isi kolom / teks panjang). */
function traceEntry(snap, c, extra = {}) {
  const u = String((snap && snap.url) || '');
  let clean = u;
  try { const x = new URL(u); clean = x.origin + x.pathname; } catch { /* biarkan */ }
  return {
    at: new Date().toISOString(), state: c.state, label: c.label, action: c.action.type,
    target: c.action.target ? (c.action.target.account || c.action.target.label || '') : undefined,
    url: clean, title: snap && snap.title ? String(snap.title).slice(0, 120) : '',
    headings: ((snap && snap.headings) || []).slice(0, 4).map((x) => String(x).slice(0, 80)),
    buttons: ((snap && snap.buttons) || []).slice(0, 12).map((b) => String(b.label || '').slice(0, 40)),
    inputs: ((snap && snap.inputs) || []).slice(0, 6).map((i) => i.type),
    ...extra
  };
}

module.exports = { classifyPage, classifyLoginUrl, traceEntry, LABELS, SIGN_IN_BTN, FORBIDDEN_BTN };
