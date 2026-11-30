'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, Menu, Notification, systemPreferences, safeStorage, screen, powerMonitor, nativeImage } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Store, sanitizeStudio } = require('./store');
const { FlowSession, IMAGE_EXT } = require('./flow');
const { LABELS: ENTRY_LABELS } = require('./pagestate');
const { AutomationQueue, safeName } = require('./automation');
const { BulkRunner } = require('./bulk');
const { sanitizeTags } = require('./refs');
const { checkFrames } = require('./catalog');
const browser = require('./browser');
const { LicenseManager } = require('./license');
const { Assistant } = require('./assistant');
const { Updater } = require('./updater');
const tools = require('./tools');
const skillstore = require('./skillstore');
const { createToolWindows } = require('./toolwin');
const { createLabWindows } = require('./labwin');

const WEB_URL = 'https://flow-connect-2qu.pages.dev';
const FLOW_URL = 'https://flow.google.com/?hl=en'; // label UI Flow berbahasa Inggris → otomasi setelan lebih andal
// Windows 11: bahan Mica + bilah judul khusus (tombol jendela tetap milik Windows)
const WIN_BUILD = process.platform === 'win32' ? Number(os.release().split('.')[2] || 0) : 0;
const CUSTOM_TITLEBAR = process.platform === 'win32';
const MICA = WIN_BUILD >= 22621;
const REPO_URL = 'https://github.com/sugionoofficial/FLOW-CONNECT';
const EXTERNAL_OK = [WEB_URL, REPO_URL, 'https://github.com/sugionoofficial/FLOW-CONNECT/releases', 'https://flow.google.com', 'https://support.google.com', 'https://www.google.com/chrome'];

// --smoke-test: dipakai CI untuk memastikan aplikasi hasil build benar-benar terbuka (data di folder sementara)
const SMOKE = process.argv.includes('--smoke-test');
if (SMOKE) app.setPath('userData', fs.mkdtempSync(path.join(require('os').tmpdir(), 'fc-smoke-')));

if (!SMOKE && !app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
app.setAppUserModelId('com.flowconnect.desktop');

let win = null;
let store = null;
let queue = null;
let bulk = null; // Bulk Generate (maks. 300 hasil, lintas akun)
let license = null;
let assistant = null;
let updater = null;
let toolWins = null; // Alat Google Flow di jendela aplikasi (browser tetap tersembunyi)
let labWins = null; // Alat Kreatif offline (pengganti alat Google Flow) — jendela src/lab
const sessions = new Map();     // accountId → FlowSession
const statuses = new Map();     // accountId → status terakhir
const allowedFiles = new Set(); // gambar yang dipilih pengguna (dialog / seret)
const allowedVideos = new Set(); // video yang dipilih pengguna (Alat → Frame dari video)
const allowedAudios = new Set(); // musik yang dipilih pengguna (Alat Kreatif → Ribbit)
const logins = new Map();       // accountId → { stop } kartu login yang sedang terbuka
const flowOptions = new Map();  // accountId → pilihan model/rasio yang dibaca dari Flow

const profileDir = (id) => path.join(app.getPath('userData'), 'profiles', id);
const thumbsDir = () => path.join(app.getPath('userData'), 'thumbs');
const THUMB_MAX = 480;
/** Perkecil gambar untuk thumbnail (JPEG, sisi terpanjang THUMB_MAX px). null bila format tidak dikenal. */
function smallThumb(img) {
  if (!img || img.isEmpty()) return null;
  const { width, height } = img.getSize();
  if (!width || !height) return null;
  const k = Math.min(1, THUMB_MAX / Math.max(width, height));
  const out = k < 1 ? img.resize({ width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)), quality: 'good' }) : img;
  return out.toJPEG(82);
}
const jpegUrl = (buf) => 'data:image/jpeg;base64,' + buf.toString('base64');

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

const liveNotes = new Set(); // simpan referensi agar notifikasi tidak dibuang GC sebelum diklik
function notify(title, body, onClick) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, silent: false });
  liveNotes.add(n);
  const drop = () => liveNotes.delete(n);
  n.on('click', () => { drop(); if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } if (onClick) onClick(); });
  n.on('close', drop);
  setTimeout(drop, 10 * 60 * 1000);
  n.show();
}

/** Pemberitahuan pembaruan: notifikasi Windows + kedipkan ikon taskbar bila jendela tidak sedang aktif. */
function notifyUpdate(title, body, st) {
  notify(title, body, () => send('update-show', st));
  if (win && !win.isDestroyed() && !win.isFocused()) { try { win.flashFrame(true); } catch { /* tidak didukung */ } }
}

// Kunci lisensi disimpan terenkripsi (DPAPI Windows lewat safeStorage) bila tersedia
const crypt = {
  encrypt: (s) => (safeStorage.isEncryptionAvailable() ? 'enc:' + safeStorage.encryptString(s).toString('base64') : 'raw:' + s),
  decrypt: (s) => (s.startsWith('enc:') ? safeStorage.decryptString(Buffer.from(s.slice(4), 'base64')) : s.replace(/^raw:/, ''))
};

function accent() {
  try {
    const c = systemPreferences.getAccentColor && systemPreferences.getAccentColor();
    if (c && /^[0-9a-f]{6,8}$/i.test(c)) return '#' + c.slice(0, 6);
  } catch { /* tidak didukung */ }
  return '#0067c0';
}

function account(id) {
  const a = store.data.accounts.find((x) => x.id === id);
  if (!a) throw new Error('UNKNOWN_ACCOUNT');
  return a;
}

function workArea() {
  try { return (win ? screen.getDisplayMatching(win.getBounds()) : screen.getPrimaryDisplay()).workArea; } catch { return { x: 0, y: 0, width: 1366, height: 768 }; }
}
// kartu login: kecil, di tengah jendela aplikasi
function cardBounds() {
  const wa = workArea();
  const width = 460, height = Math.min(700, wa.height - 40);
  const c = win ? win.getBounds() : wa;
  const x = Math.min(Math.max(wa.x, c.x + (c.width - width) / 2), wa.x + wa.width - width);
  const y = Math.min(Math.max(wa.y, c.y + (c.height - height) / 2), wa.y + wa.height - height);
  return { x, y, width, height };
}
function showBounds() {
  const wa = workArea();
  const width = Math.round(wa.width * 0.8), height = Math.round(wa.height * 0.85);
  return { x: wa.x + (wa.width - width) / 2, y: wa.y + (wa.height - height) / 2, width, height };
}

/**
 * Mode tampilan browser untuk akun ini:
 *  - Pengaturan "Tersembunyi" + Mode Otomatis → headless (eksperimental)
 *  - Mode Aman perlu jendela Flow untuk ditekan Generate → jendela diperkecil, ditampilkan saat dibutuhkan
 *  - Headless pernah ditolak Flow untuk akun ini → jendela diperkecil (cadangan otomatis)
 */
function desiredMode(id) {
  const w = store.data.browserWindow;
  if (w !== 'hidden') return w === 'normal' ? 'normal' : 'minimized';
  const a = store.data.accounts.find((x) => x.id === id);
  if (store.data.mode !== 'auto' || !store.data.autoAck || (a && a.headlessFailedAt)) return 'minimized';
  return 'hidden';
}

function session(id) {
  account(id);
  let s = sessions.get(id);
  if (!s) {
    s = new FlowSession({
      profileDir: profileDir(id), flowUrl: FLOW_URL, getBrowser: () => browser.resolveBrowser(store.data.browser),
      getMode: () => desiredMode(id), getShowBounds: showBounds, uploads: uploadSet, known: knownResults(),
      pageReader: (req) => {
        if (store.data.aiPageReader === false || !assistant) return Promise.reject(new Error('PAGE_READER_OFF'));
        return assistant.readPage(req);
      }
    });
    s.on('ai', (ev) => send('activity', aiNote(ev)));
    s.on('results', (projectId, list) => {
      const all = { ...(store.data.results || {}) };
      delete all[projectId];
      // project terbaru di depan; simpan maks. 30 project × 100 hasil
      store.data.results = Object.fromEntries([[projectId, list.slice(0, 100)], ...Object.entries(all)].slice(0, 30));
      store.save();
    });
    s.on('upload', (mediaId) => {
      store.data.uploads = [mediaId, ...(store.data.uploads || []).filter((x) => x !== mediaId)].slice(0, 5000);
      store.save();
    });
    s.on('change', () => refreshStatus(id));
    s.on('login', (state) => send('login', { id, state }));
    // inspeksi pasif kartu login (alamat dari log jaringan) → langkah login Google yang sedang tampil
    s.on('loginStage', (k) => { if (s.loginState === 'card') send('login', { id, state: 'card', stage: k, label: ENTRY_LABELS[k] || k }); });
    sessions.set(id, s);
  }
  return s;
}

// media id gambar referensi yang pernah diunggah aplikasi → tidak ditampilkan di galeri / pratinjau
let uploadSet = null;
function initUploads() { uploadSet = new Set(store.data.uploads || []); }
// hasil generate per project (dibagi semua sesi; project id unik per akun Flow)
let knownMap = null;
function knownResults() {
  if (!knownMap) {
    const r = store.data.results && typeof store.data.results === 'object' ? store.data.results : {};
    knownMap = new Map(Object.entries(r).filter(([, v]) => Array.isArray(v)));
  }
  return knownMap;
}

async function connected(id) {
  const s = session(id);
  if (!s.connected) await s.connect();
  else await s.ensurePage();
  return s;
}

function markHeadlessFailed(id, reason) {
  const a = store.data.accounts.find((x) => x.id === id);
  if (!a || a.headlessFailedAt) return;
  a.headlessFailedAt = Date.now();
  a.headlessReason = String(reason || '').slice(0, 200);
  store.save();
  send('settings', publicSettings());
  send('activity', 'Mode tersembunyi ditolak Google Flow — akun ini memakai jendela diperkecil.');
}

/**
 * Sambungkan akun dengan mode yang benar; cadangan otomatis bila Flow tampak keluar akun di mode tersembunyi;
 * buat project baru bila belum ada (opsi project).
 */
async function connectAccount(id, { project = false, enter = false, onStage } = {}) {
  const s = session(id);
  const want = desiredMode(id);
  if (!s.connected) await s.connect();
  else if (s.mode && s.mode !== want && !((queue.running || bulk.running) && want === 'minimized' && s.mode === 'hidden')) await s.relaunch(want);
  else await s.ensurePage();
  const a = account(id);
  // setelah kartu login: masuk ke Flow dengan inspeksi halaman (lihat FlowSession.enterFlow), bukan tebakan
  if (enter) await enterAccount(id, { onStage });
  // status yang galat (PC sibuk / halaman sedang dimuat) BUKAN tanda keluar akun → baca ulang dulu, jangan langsung
  // meluncurkan ulang browser ke jendela diperkecil
  let st = await s.status();
  if (st.error) st = await s.statusSure(2).catch(() => st);
  if (s.mode === 'hidden' && !st.signedIn && !st.error && a.signedInAt) {
    send('activity', 'Flow tidak terbaca di mode tersembunyi — mencoba jendela diperkecil…');
    await s.relaunch('minimized');
    st = await s.status();
    if (st.signedIn) markHeadlessFailed(id, 'Flow keluar akun di mode tersembunyi');
  }
  if (st.signedIn && !a.signedInAt) { a.signedInAt = Date.now(); store.save(); }
  if (project && st.signedIn && !st.projectId && store.data.autoProject) {
    send('activity', 'Membuat project baru di Google Flow…');
    await createProject(id).catch((e) => send('activity', projectNote(e)));
  }
  return s;
}

/**
 * Masuk ke Google Flow lewat inspeksi halaman. Mode tersembunyi macet (halaman tidak bergerak) atau Google meminta
 * login lagi padahal kartu login baru saja berhasil (sesi Google tidak terbaca tanpa jendela di sebagian PC) →
 * sekali lagi di jendela diperkecil, walau akun ini belum pernah tercatat masuk (login pertama).
 */
const ENTRY_FALLBACK = new Set(['ENTRY_STALLED', 'ENTRY_TIMEOUT', 'LOGIN_NEEDS_USER']);
async function enterAccount(id, { onStage } = {}) {
  const s = session(id);
  const run = () => s.enterFlow({ email: account(id).email || null, onStage });
  try {
    const r = await run();
    send('activity', `Masuk ke Google Flow: ${r.label}${r.steps ? ` (${r.steps} langkah dari inspeksi halaman)` : ''}.`);
    return r;
  } catch (e) {
    if (s.mode !== 'hidden' || !ENTRY_FALLBACK.has(e.message)) throw e;
    send('activity', `Masuk ke Flow macet di mode tersembunyi (${e.detail || e.message}) — mencoba jendela diperkecil…`);
    await s.relaunch('minimized');
    const r = await run();
    markHeadlessFailed(id, 'Masuk ke Flow macet di mode tersembunyi: ' + (e.detail || e.message));
    return r;
  }
}

/**
 * Buat project Flow baru. Mode tersembunyi tidak menemukan tombol "New project" → coba sekali lagi di jendela
 * diperkecil (akun baru kadang tampil berbeda tanpa jendela).
 */
async function createProject(id) {
  const s = session(id);
  try { return await s.newProject(); } catch (e) {
    if (e.message !== 'NEW_PROJECT_NOT_FOUND' || s.mode !== 'hidden') throw e;
    send('activity', 'Tombol "New project" tidak terbaca di mode tersembunyi — mencoba jendela diperkecil…');
    await s.relaunch('minimized');
    const r = await s.newProject();
    markHeadlessFailed(id, 'Project baru gagal di mode tersembunyi');
    return r;
  }
}
// catatan aktivitas AI pembaca halaman
const AI_ACT = { click: 'klik', done: 'selesai', wait: 'menunggu halaman', blocked: 'Flow tidak tersedia' };
const AI_ERR = { LICENSE_REQUIRED: 'butuh lisensi', DAILY_LIMIT: 'batas harian tercapai', NETWORK: 'tidak ada koneksi', PAGE_READER_OFF: 'dimatikan',
  NO_MODEL: 'model belum diatur admin', NO_API_KEY: 'kunci API belum diatur admin', PROVIDER_ERROR: 'model AI sedang bermasalah' };
function aiNote(ev) {
  if (ev.error) return `AI pembaca halaman tidak dipakai (${AI_ERR[ev.error] || ev.error}) — memakai cara biasa.`;
  return `AI membaca halaman${ev.model ? ` (${ev.model})` : ''}: ${AI_ACT[ev.action] || ev.action}${ev.label ? ` "${ev.label}"` : ''}${ev.reason ? ` — ${ev.reason}` : ''}`;
}
const projectNote = (e) => 'Project baru belum dibuat: ' + e.message + (e.detail ? ` (${e.detail})` : '');

async function refreshStatus(id) {
  const s = sessions.get(id);
  const st = s ? await s.status() : { connected: false };
  const prev = statuses.get(id);
  statuses.set(id, st);
  const acc = store.data.accounts.find((a) => a.id === id);
  if (acc && st.account && acc.email !== st.account) { acc.email = st.account; store.save(); send('settings', publicSettings()); }
  if (JSON.stringify(prev) !== JSON.stringify(st)) send('statuses', Object.fromEntries(statuses));
  return st;
}

// Saat Bulk/antrean berjalan, status dibaca lebih jarang (tiap ±20 dtk, bukan 4 dtk) agar 7 browser tidak dibebani
// panggilan DevTools tambahan di tengah generate.
let pollTick = 0;
async function pollStatuses() {
  pollTick++;
  if (((bulk && bulk.running) || (queue && queue.running)) && pollTick % 5) return;
  for (const id of sessions.keys()) {
    if (sessions.get(id).connected) await refreshStatus(id).catch(() => {});
  }
}


function publicSettings() {
  const d = store.data;
  return {
    accounts: d.accounts, activeAccountId: d.activeAccountId, theme: d.theme, browser: d.browser, browserWindow: d.browserWindow,
    autoProject: d.autoProject, aiPageReader: d.aiPageReader !== false, studio: d.studio,
    downloadDir: d.downloadDir, mode: d.mode, autoAck: d.autoAck, auto: d.auto, downloads: d.downloads.slice(0, 300)
  };
}

function addDownload(rec) {
  store.data.downloads.unshift(rec);
  store.data.downloads = store.data.downloads.slice(0, 300);
  store.save();
  send('settings', publicSettings());
}

function checkImage(p) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || !IMAGE_EXT[path.extname(p).toLowerCase()]) return false;
  try { const st = fs.statSync(p); return st.isFile() && st.size <= 30 * 1024 * 1024; } catch { return false; }
}


/** Daftarkan berkas pilihan pengguna untuk Alat (gambar → allowedFiles, video → allowedVideos). */
function registerToolFiles(paths, kind) {
  const list = (Array.isArray(paths) ? paths : []).filter((p) => (kind === 'video' ? tools.checkVideo(p) : checkImage(p)));
  list.forEach((p) => (kind === 'video' ? allowedVideos : allowedFiles).add(p));
  return list;
}

/** Permintaan chat: gambar (path pilihan pengguna) → data URL JPEG kecil untuk model yang mendukung gambar. */
function chatRequest(req) {
  const out = { messages: req.messages, model: req.model, mode: req.mode };
  if (req.imagePath) {
    const p = req.imagePath;
    if (!allowedFiles.has(p) || !checkImage(p)) throw new Error('INVALID_IMAGE');
    let img = nativeImage.createFromPath(p);
    if (img.isEmpty()) throw new Error('INVALID_IMAGE');
    const { width, height } = img.getSize();
    const k = Math.min(1, 1024 / Math.max(width, height));
    if (k < 1) img = img.resize({ width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)), quality: 'good' });
    out.image = jpegUrl(img.toJPEG(85));
  }
  return out;
}

function insideDownloads(p) {
  const rel = path.relative(path.resolve(store.data.downloadDir), path.resolve(p));
  return (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) || store.data.downloads.some((d) => d.path === p);
}

// ---------- IPC ----------
// Saluran yang boleh dipakai sebelum lisensi aktif
const UNGATED = new Set(['app:info', 'license:activate', 'license:verify', 'license:deactivate', 'update:check', 'update:download', 'update:install', 'shell:external', 'settings:set']);

function handle(channel, fn) {
  ipcMain.handle(channel, async (e, ...args) => {
    if (!win || e.sender !== win.webContents) throw new Error('FORBIDDEN');
    try {
      if (!UNGATED.has(channel) && !license.licensed) throw new Error('LICENSE_REQUIRED');
      return { ok: true, data: await fn(...args) };
    } catch (err) { return { ok: false, error: err && err.message ? err.message : String(err), detail: err && err.detail ? String(err.detail).slice(0, 300) : undefined }; }
  });
}

// Jendela Alat Kreatif (src/lab) memakai saluran sendiri "lab:*" — hanya dari jendela alat milik aplikasi.
const LAB_UNGATED = new Set(['lab:info']);
const DATA_IMAGE_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
function handleLab(channel, fn) {
  ipcMain.handle(channel, async (e, ...args) => {
    const tool = labWins && labWins.toolOf(e.sender);
    if (!tool) throw new Error('FORBIDDEN');
    try {
      if (!LAB_UNGATED.has(channel) && !license.licensed) throw new Error('LICENSE_REQUIRED');
      return { ok: true, data: await fn(tool, e.sender, ...args) };
    } catch (err) { return { ok: false, error: err && err.message ? err.message : String(err), detail: err && err.detail ? String(err.detail).slice(0, 300) : undefined }; }
  });
}
function registerLabFiles(paths) {
  const list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string') : [];
  return {
    images: registerToolFiles(list, 'image').slice(0, 60),
    videos: registerToolFiles(list, 'video').slice(0, 30),
    audios: list.filter(tools.checkAudio).slice(0, 4).map((p) => (allowedAudios.add(p), p))
  };
}
function readToolFile(p) {
  const ext = path.extname(String(p)).toLowerCase();
  if (tools.AUDIO_EXT[ext]) {
    if (!tools.checkAudio(p) || !(allowedAudios.has(p) || insideDownloads(p))) throw new Error('INVALID_FILE');
    return { name: path.basename(p), mime: tools.AUDIO_EXT[ext], data: fs.readFileSync(p) };
  }
  const isVideo = !!tools.VIDEO_EXT[ext];
  const ok = isVideo ? tools.checkVideo(p) && (allowedVideos.has(p) || insideDownloads(p)) : checkImage(p) && ext !== '.heic' && (allowedFiles.has(p) || insideDownloads(p));
  if (!ok) throw new Error(ext === '.heic' ? 'UNSUPPORTED_FORMAT' : 'INVALID_FILE');
  if (!isVideo && fs.statSync(p).size > tools.MAX_IMAGE_READ) throw new Error('FILE_TOO_LARGE');
  return { name: path.basename(p), mime: isVideo ? tools.VIDEO_EXT[ext] : IMAGE_EXT[ext], data: fs.readFileSync(p) };
}
const LAB_PICK = {
  image: { title: 'Pilih gambar', filters: [{ name: 'Gambar', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }] },
  video: { title: 'Pilih video', filters: [{ name: 'Video', extensions: ['mp4', 'webm', 'mov', 'm4v'] }] },
  audio: { title: 'Pilih musik', filters: [{ name: 'Audio', extensions: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac', 'weba'] }] },
  media: { title: 'Pilih gambar / video', filters: [{ name: 'Gambar & video', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'webm', 'mov', 'm4v'] }] }
};

function registerLabIpc() {
  handleLab('lab:info', (tool) => ({
    tool, version: app.getVersion(), platform: process.platform, accent: accent(), dark: nativeTheme.shouldUseDarkColors,
    licensed: license.licensed, alatDir: path.join(store.data.downloadDir, 'Alat')
  }));
  handleLab('lab:catalog', async (tool, sender, force) => ({ models: await assistant.catalog(!!force), selected: assistant.model }));
  handleLab('lab:pick', async (tool, sender, kind, multi) => {
    const k = LAB_PICK[kind] ? kind : 'image';
    const r = await dialog.showOpenDialog(labWins.windowOf(sender) || win, {
      title: LAB_PICK[k].title, defaultPath: store.data.downloadDir, filters: LAB_PICK[k].filters,
      properties: ['openFile', ...(multi ? ['multiSelections'] : [])]
    });
    if (r.canceled) return { images: [], videos: [], audios: [] };
    return registerLabFiles(r.filePaths);
  });
  handleLab('lab:register', (tool, sender, paths) => registerLabFiles(paths));
  handleLab('lab:read', (tool, sender, p) => readToolFile(p));
  handleLab('lab:save', (tool, sender, o) => {
    const file = tools.saveOutput(path.join(store.data.downloadDir, 'Alat'), o || {});
    if (/\.(png|jpe?g|webp|gif)$/i.test(file)) allowedFiles.add(file);
    if (/\.(webm|mp4|mov)$/i.test(file)) allowedVideos.add(file);
    send('tool', { state: 'saved', name: path.basename(file), path: file, quiet: true });
    return file;
  });
  // Bantuan AI: model chat yang terdaftar di admin (fungsi prompt-chat) — teks + gambar opsional (data URL / berkas pilihan)
  handleLab('lab:ai', (tool, sender, req) => {
    const o = req && typeof req === 'object' ? req : {};
    const prompt = typeof o.prompt === 'string' ? o.prompt.trim().slice(0, 5800) : '';
    if (!prompt) throw new Error('EMPTY_MESSAGE');
    const history = (Array.isArray(o.history) ? o.history : []).slice(-8)
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map((m) => ({ role: m.role, content: m.content.slice(0, 5800) }));
    let image;
    if (typeof o.image === 'string') {
      if (o.image.length > 4000000 || !DATA_IMAGE_RE.test(o.image)) throw new Error('INVALID_IMAGE');
      image = o.image;
    } else if (typeof o.imagePath === 'string') image = chatRequest({ imagePath: o.imagePath }).image;
    return assistant.chat({ messages: [...history, { role: 'user', content: prompt }], model: typeof o.model === 'string' && o.model ? o.model : assistant.model || undefined, mode: o.mode, image });
  });
  // Hasil alat → Studio (prompt + gambar referensi) / Bulk (daftar prompt) di jendela utama
  handleLab('lab:toStudio', (tool, sender, o) => {
    const x = o && typeof o === 'object' ? o : {};
    const images = (Array.isArray(x.images) ? x.images : []).filter((p) => typeof p === 'string' && allowedFiles.has(p) && checkImage(p)).slice(0, 10);
    const kind = x.kind === 'video' ? 'video' : x.kind === 'image' ? 'image' : null;
    send('lab', { type: 'studio', prompt: typeof x.prompt === 'string' ? x.prompt.slice(0, 8000) : '', images, kind });
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
    return { images: images.length };
  });
  handleLab('lab:toBulk', (tool, sender, o) => {
    const prompts = (Array.isArray(o && o.prompts) ? o.prompts : []).filter((p) => typeof p === 'string' && p.trim()).map((p) => p.replace(/\s+/g, ' ').trim().slice(0, 2000)).slice(0, 300);
    if (!prompts.length) throw new Error('EMPTY_MESSAGE');
    send('lab', { type: 'bulk', prompts, kind: o.kind === 'video' ? 'video' : o.kind === 'image' ? 'image' : null });
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
    return { prompts: prompts.length };
  });
  handleLab('lab:show', (tool, sender, p) => {
    if (typeof p !== 'string' || !insideDownloads(p) || !fs.existsSync(p)) throw new Error('INVALID_FILE');
    shell.showItemInFolder(p);
    return true;
  });
}

function registerIpc() {
  registerLabIpc();
  handle('app:info', () => ({
    version: app.getVersion(), platform: process.platform, accent: accent(), browsers: browser.findBrowsers(),
    settings: publicSettings(), statuses: Object.fromEntries(statuses), queue: queue.state(), bulk: bulk.state(), webUrl: WEB_URL,
    license: license.state(), update: updater.state(), chrome: { customTitlebar: CUSTOM_TITLEBAR, mica: MICA },
    flowOptions: Object.fromEntries(flowOptions)
  }));

  // Lisensi
  handle('license:activate', (key) => license.activate(key));
  handle('license:verify', () => license.verify());
  handle('license:deactivate', async () => {
    queue.stop();
    bulk.stop();
    return license.deactivate();
  });

  // Asisten Prompt (chat AI lewat server FLOW CONNECT)
  handle('assistant:model', (id) => {
    if (typeof id === 'string' && (id === '' || /^[0-9a-f-]{36}$/i.test(id))) {
      assistant.model = id; store.data.aiChatModel = id; store.save();
    }
    return assistant.model;
  });
  handle('assistant:catalog', (force) => assistant.catalog(!!force));
  handle('assistant:chat', (req) => assistant.chat(chatRequest(req || {})));
  handle('skills:catalog', async (force) => (await assistant.skills(!!force)).map((x) => {
    const sk = skillstore.sanitizeSkill(x, { prefix: 'admin' });
    return sk && { ...sk, id: 'admin-' + String(x.id || sk.id).replace(/^admin-/, '').slice(0, 50), source: 'admin' };
  }).filter(Boolean));
  handle('skills:mine', () => store.data.mySkills);
  handle('skills:save', (skill) => {
    const sk = skillstore.sanitizeSkill(skill);
    if (!sk) throw new Error('INVALID_SKILL');
    if (!/^my-/.test(sk.id)) sk.id = 'my-' + crypto.randomUUID();
    store.data.mySkills = skillstore.upsert(store.data.mySkills, sk);
    store.save();
    return store.data.mySkills;
  });
  handle('skills:remove', (id) => {
    store.data.mySkills = store.data.mySkills.filter((x) => x.id !== id);
    store.save();
    return store.data.mySkills;
  });
  handle('skills:export', async (ids) => {
    const list = Array.isArray(ids) && ids.length ? store.data.mySkills.filter((x) => ids.includes(x.id)) : store.data.mySkills;
    if (!list.length) throw new Error('NO_SKILLS');
    const r = await dialog.showSaveDialog(win, {
      title: 'Ekspor skill', defaultPath: path.join(app.getPath('documents'), list.length === 1 ? `Skill - ${safeName(list[0].name)}.json` : 'Skill FLOW CONNECT.json'),
      filters: [{ name: 'Skill FLOW CONNECT', extensions: ['json'] }]
    });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, JSON.stringify(skillstore.exportDoc(list), null, 2));
    return r.filePath;
  });
  handle('skills:import', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Impor skill', properties: ['openFile'], filters: [{ name: 'Skill FLOW CONNECT', extensions: ['json'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    if (fs.statSync(r.filePaths[0]).size > 2 * 1024 * 1024) throw new Error('INVALID_SKILL_FILE');
    const list = skillstore.parseImport(fs.readFileSync(r.filePaths[0], 'utf8'));
    let mine = store.data.mySkills;
    for (const sk of list.reverse()) mine = skillstore.upsert(mine, /^my-/.test(sk.id) ? sk : { ...sk, id: 'my-' + crypto.randomUUID() });
    store.data.mySkills = mine;
    store.save();
    return { list: store.data.mySkills, added: list.length };
  });

  // Studio → Alat
  // Alat Google Flow: bawaan dibuka di jendela aplikasi (browser akun tetap tersembunyi);
  // { browser: true } = cara lama, tab baru di browser akun yang ditampilkan.
  handle('flow:openTool', async (id, url, opts) => {
    account(id);
    const o = opts && typeof opts === 'object' ? opts : {};
    if (o.browser) { const s = await connected(id); return { how: 'browser', ...(await s.openTool(url)) }; }
    const s = session(id);
    const name = typeof o.name === 'string' ? o.name.slice(0, 60) : '';
    return toolWins.openTool(id, url, name, s.flowHost);
  });
  // Alat Kreatif (offline + bantuan AI) — pengganti alat Google Flow yang sering macet dimuat
  handle('lab:launch', (id) => labWins.openLab(String(id || '')));
  handle('tools:pick', async (kind) => {
    const video = kind === 'video';
    const r = await dialog.showOpenDialog(win, {
      title: video ? 'Pilih video' : 'Pilih gambar', defaultPath: store.data.downloadDir,
      properties: ['openFile', ...(kind === 'images' ? ['multiSelections'] : [])],
      filters: [video ? { name: 'Video', extensions: Object.keys(tools.VIDEO_EXT).map((e) => e.slice(1)) } : { name: 'Gambar', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
    });
    if (r.canceled) return [];
    return registerToolFiles(r.filePaths, video ? 'video' : 'image').slice(0, kind === 'images' ? 50 : 1);
  });
  handle('tools:register', (paths) => ({
    images: registerToolFiles(paths, 'image').slice(0, 50),
    videos: registerToolFiles(paths, 'video').slice(0, 1)
  }));
  handle('tools:read', (p) => {
    if (tools.AUDIO_EXT[path.extname(String(p)).toLowerCase()]) throw new Error('INVALID_FILE');
    return readToolFile(p);
  });
  handle('tools:save', (o) => {
    const file = tools.saveOutput(path.join(store.data.downloadDir, 'Alat'), o || {});
    allowedFiles.add(file);
    return file;
  });
  const accLabel = (id) => (store.data.accounts.find((a) => a.id === id) || {}).label || '';
  handle('tools:renamePlan', (o) => tools.renamePlan(store.data.downloads, o || {}, accLabel));
  handle('tools:rename', (o) => {
    const plan = tools.renamePlan(store.data.downloads, o || {}, accLabel);
    const r = tools.applyRename(store.data.downloads, plan);
    store.save();
    send('settings', publicSettings());
    return r;
  });

  // Pembaruan aplikasi
  handle('update:check', () => updater.check());
  handle('update:download', async () => {
    const r = await updater.download();
    if (r && r.url) await shell.openExternal(r.url);
    return updater.state();
  });
  handle('update:install', () => updater.install(beforeUpdateQuit));
  handle('settings:set', (patch) => {
    store.set(patch || {});
    nativeTheme.themeSource = store.data.theme;
    updateTitlebar();
    return publicSettings();
  });
  handle('auto:ack', (agree) => {
    store.data.autoAck = agree ? new Date().toISOString() : null;
    store.data.mode = agree ? 'auto' : 'safe';
    if (!agree) { queue.stop(); bulk.stop(); }
    store.save();
    return publicSettings();
  });

  // Akun
  handle('accounts:add', (label) => {
    const name = String(label || '').trim().slice(0, 40) || `Akun ${store.data.accounts.length + 1}`;
    const acc = { id: crypto.randomUUID(), label: name, email: null, createdAt: Date.now() };
    store.data.accounts.push(acc);
    if (!store.data.activeAccountId) store.data.activeAccountId = acc.id;
    store.save();
    return publicSettings();
  });
  handle('accounts:rename', (id, label) => {
    account(id).label = String(label || '').trim().slice(0, 40) || account(id).label;
    store.save();
    return publicSettings();
  });
  handle('accounts:remove', async (id, deleteProfile) => {
    account(id);
    const s = sessions.get(id);
    if (s) { await s.closeBrowser(); sessions.delete(id); }
    if (toolWins) await toolWins.forget(id).catch(() => {}); // sesi salinan di jendela alat ikut dihapus
    statuses.delete(id);
    store.data.accounts = store.data.accounts.filter((a) => a.id !== id);
    store.data.queue = store.data.queue.filter((j) => j.accountId !== id || j.status === 'running');
    if (store.data.activeAccountId === id) store.data.activeAccountId = store.data.accounts[0] ? store.data.accounts[0].id : null;
    store.save();
    if (deleteProfile) {
      await new Promise((r) => setTimeout(r, 1500));
      fs.rmSync(profileDir(id), { recursive: true, force: true });
    }
    send('statuses', Object.fromEntries(statuses));
    return publicSettings();
  });
  // Kartu login Google → (otomatis) sambung tersembunyi → project baru
  handle('accounts:login', async (id) => {
    const s = session(id);
    if (logins.has(id)) throw new Error('LOGIN_IN_PROGRESS');
    if (queue.running) throw new Error('QUEUE_RUNNING');
    if (bulk.running) throw new Error('BULK_RUNNING');
    const ctl = { stop: false };
    logins.set(id, ctl);
    try {
      const r = await s.loginCard({ card: cardBounds(), shouldStop: () => ctl.stop });
      if (!r.ok) { send('login', { id, state: 'closed' }); return { ok: false, status: await refreshStatus(id) }; }
      send('login', { id, state: 'connecting' });
      const onStage = (c) => send('login', { id, state: 'entering', stage: c.state, label: c.label });
      // Google masih butuh pengguna (kata sandi / verifikasi / pilih akun) → kartu login dibuka lagi TEPAT di halaman
      // itu (sekali), lalu inspeksi dilanjutkan
      for (let round = 0; ; round++) {
        try { await connectAccount(id, { enter: true, onStage }); break; } catch (e) {
          if (e.message !== 'LOGIN_NEEDS_USER' || round >= 1) throw e;
          send('activity', `Google meminta tindakan Anda: ${e.detail || ''} — kartu login dibuka lagi.`);
          const url = e.url && /^https:\/\/accounts\.google\.com\//.test(e.url) ? e.url : undefined;
          const r2 = await s.loginCard({ card: cardBounds(), shouldStop: () => ctl.stop, url });
          if (!r2.ok) { send('login', { id, state: 'closed' }); return { ok: false, status: await refreshStatus(id) }; }
          send('login', { id, state: 'connecting' });
        }
      }
      const st = await s.statusSure(3).catch(() => s.status());
      if (st.signedIn) { const a = account(id); a.signedInAt = Date.now(); delete a.headlessFailedAt; store.save(); }
      let projectError = null;
      if (store.data.autoProject && !st.projectId && st.signedIn) {
        send('login', { id, state: 'project' });
        await createProject(id).catch((e) => { projectError = { code: e.message, detail: e.detail || null }; send('activity', projectNote(e)); });
      }
      const fin = await refreshStatus(id);
      send('login', { id, state: fin.signedIn ? 'done' : 'not-signed-in' });
      return { ok: !!fin.signedIn, status: fin, projectError };
    } catch (e) {
      if (Array.isArray(e.trace) && e.trace.length) send('activity', 'Jejak inspeksi masuk Flow: ' + e.trace.map((t) => t.label + (t.target ? ` [${t.target}]` : '')).join(' → '));
      send('login', { id, state: 'error', error: e.message });
      throw e;
    } finally { logins.delete(id); }
  });
  handle('accounts:loginCancel', (id) => { const c = logins.get(id); if (c) c.stop = true; });
  // cadangan: jendela browser biasa tanpa kendali (bila kartu login bermasalah)
  handle('accounts:loginWindow', async (id) => {
    if (logins.has(id)) throw new Error('LOGIN_IN_PROGRESS');
    await session(id).openForLogin(); // semua proses lama profil ini ditutup dulu (lihat FlowSession.freeProfile)
  });
  // Google tetap menolak login di profil ini → buat ulang profil browser akun ini (akun lain tidak tersentuh)
  handle('accounts:resetProfile', async (id) => {
    const a = account(id);
    if (logins.has(id)) throw new Error('LOGIN_IN_PROGRESS');
    if (queue.running || (bulk.running && bulk.batch && bulk.batch.accounts.some((x) => x.id === id))) throw new Error(queue.running ? 'QUEUE_RUNNING' : 'BULK_RUNNING');
    const s = session(id);
    await s.freeProfile();
    s.disconnect();
    if (toolWins) await toolWins.forget(id).catch(() => {});
    await new Promise((r) => setTimeout(r, 800));
    fs.rmSync(profileDir(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
    delete a.signedInAt; delete a.headlessFailedAt; delete a.headlessReason;
    store.save();
    await refreshStatus(id).catch(() => {});
    return publicSettings();
  });
  handle('accounts:resetHeadless', (id) => {
    const a = account(id);
    delete a.headlessFailedAt;
    delete a.headlessReason;
    store.save();
    return publicSettings();
  });
  handle('accounts:connect', async (id) => {
    await connectAccount(id, { project: true });
    return refreshStatus(id);
  });
  handle('accounts:disconnect', async (id, close) => {
    const s = session(id);
    if (close) await s.closeBrowser(); else s.disconnect();
    return refreshStatus(id);
  });

  // Google Flow
  handle('flow:status', (id) => refreshStatus(id));
  handle('flow:show', async (id) => { const s = await connected(id); await s.bringToFront(); });
  handle('flow:navigate', async (id, url) => { const s = await connected(id); await s.navigate(url); });
  handle('flow:listMedia', async (id, projectId) => (await connected(id)).listMedia(projectId));
  handle('flow:thumb', async (id, item) => {
    if (!item || !/^[A-Za-z0-9-]{1,128}$/.test(item.mediaId || '')) throw new Error('INVALID_MEDIA_ID');
    fs.mkdirSync(thumbsDir(), { recursive: true });
    const hit = fs.readdirSync(thumbsDir()).find((f) => f.startsWith(item.mediaId + '.'));
    let buffer, mime;
    if (hit) {
      buffer = fs.readFileSync(path.join(thumbsDir(), hit));
      mime = { '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' }[path.extname(hit)] || 'image/jpeg';
      if (buffer.length > 160 * 1024 && /png|jpeg/.test(mime)) { // cache lama berukuran penuh → perkecil sekali
        const small = smallThumb(nativeImage.createFromBuffer(buffer));
        if (small) {
          try { fs.unlinkSync(path.join(thumbsDir(), hit)); fs.writeFileSync(path.join(thumbsDir(), item.mediaId + '.jpg'), small); } catch { /* biarkan */ }
          return jpegUrl(small);
        }
      }
    } else {
      const s = await connected(id);
      const fresh = async () => { const m = await s.getMedia(item.mediaId).catch(() => ({})); return m.image || null; }; // URL dari record media (as29s)
      let url = item.image || await fresh();
      if (!url) return null;
      try { ({ buffer, mime } = await s.fetchMedia(url)); } catch (e) {
        const again = item.image ? await fresh() : null; // URL bertanda tangan kedaluwarsa → minta yang baru
        if (!again || again === url) throw e;
        ({ buffer, mime } = await s.fetchMedia(again));
      }
      if (!/^image\//.test(mime)) return null;
      const small = /png|jpeg/.test(mime) ? smallThumb(nativeImage.createFromBuffer(buffer)) : null;
      if (small) { fs.writeFileSync(path.join(thumbsDir(), item.mediaId + '.jpg'), small); return jpegUrl(small); }
      fs.writeFileSync(path.join(thumbsDir(), item.mediaId + ({ 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' }[mime] || '.jpg')), buffer);
    }
    return `data:${mime};base64,${buffer.toString('base64')}`;
  });
  // thumbnail file unduhan (gambar & video) → { url } | { missing: true } | null; disimpan di cache per isi file
  handle('files:thumb', async (p) => {
    const rec = store.data.downloads.find((d) => d.path === p);
    if (!rec) throw new Error('INVALID_FILE');
    let stat;
    try { stat = fs.statSync(p); } catch { return { missing: true }; }
    fs.mkdirSync(thumbsDir(), { recursive: true });
    const key = crypto.createHash('sha1').update(p + '|' + stat.size + '|' + stat.mtimeMs).digest('hex').slice(0, 24);
    const cache = path.join(thumbsDir(), 'dl-' + key + '.jpg');
    if (fs.existsSync(cache)) return { url: jpegUrl(fs.readFileSync(cache)) };
    let small = null;
    // Windows/macOS: thumbnail sistem (juga untuk video)
    try { small = smallThumb(await nativeImage.createThumbnailFromPath(p, { width: THUMB_MAX, height: THUMB_MAX })); } catch { /* tidak didukung */ }
    if (!small && /\.(png|jpe?g)$/i.test(p) && stat.size < 64 * 1024 * 1024) small = smallThumb(nativeImage.createFromPath(p));
    if (!small && rec.mediaId && /^[A-Za-z0-9-]{1,128}$/.test(rec.mediaId)) { // video: poster dari Flow yang pernah dimuat galeri
      const hit = fs.readdirSync(thumbsDir()).find((f) => f.startsWith(rec.mediaId + '.'));
      if (hit) small = smallThumb(nativeImage.createFromPath(path.join(thumbsDir(), hit)));
    }
    if (!small) return null;
    fs.writeFileSync(cache, small);
    return { url: jpegUrl(small) };
  });
  handle('flow:download', async (id, item) => {
    const acc = account(id);
    const file = await (await connected(id)).download(item, path.join(store.data.downloadDir, safeName(acc.label)));
    addDownload({ path: file, name: path.basename(file), mediaId: item.mediaId, accountId: id, at: Date.now() });
    return file;
  });
  const checkImages = (images) => {
    const imgs = (images || []).filter((p) => allowedFiles.has(p) && checkImage(p));
    if ((images || []).length !== imgs.length) throw new Error('INVALID_IMAGE');
    return imgs;
  };
  handle('flow:newProject', async (id) => {
    await connectAccount(id);
    await createProject(id);
    return refreshStatus(id);
  });
  handle('flow:scan', async (id) => {
    const s = await connectAccount(id);
    const r = await s.scanSettings();
    flowOptions.set(id, { ...r, at: Date.now() });
    return flowOptions.get(id);
  });
  // MODE AMAN: masukkan setelan, gambar & prompt ke Flow; pengguna sendiri yang menekan Generate
  // gambar diunggah ke Flow dulu (ditunggu sampai tersimpan), lalu prompt ditulis dengan chip "@" ke gambar itu
  handle('flow:send', async (id, { prompt, images, tags, options }) => {
    const imgs = checkImages(images);
    if (!imgs.length && !(prompt || '').trim()) throw new Error('NOTHING_TO_SEND');
    checkFrames(options ? sanitizeStudio(options) : null, imgs);
    const s = await connectAccount(id, { project: true });
    const r = await s.prepare({ prompt: (prompt || '').trim(), images: imgs, tags: sanitizeTags(tags, imgs), options: options || null }, (t) => send('activity', t));
    return { settings: r.settings, refs: r.prep.refs, mentions: r.prep.mentions };
  });
  handle('flow:afterSend', async (id, show) => {
    const s = session(id);
    if (!s.connected) return;
    if (show) await s.bringToFront(); else await s.endWork();
  });
  // MODE OTOMATIS: setelan → gambar → prompt → Generate → (tunggu & unduh), dengan cadangan headless → jendela diperkecil
  handle('flow:run', async (id, { prompt, images, tags, options, waitResults }) => {
    if (store.data.mode !== 'auto' || !store.data.autoAck) throw new Error('AUTO_MODE_DISABLED');
    if (bulk.running && bulk.batch && bulk.batch.accounts.some((a) => a.id === id)) throw new Error('BULK_RUNNING');
    const imgs = checkImages(images);
    if (!imgs.length && !(prompt || '').trim()) throw new Error('NOTHING_TO_SEND');
    checkFrames(options ? sanitizeStudio(options) : null, imgs);
    const s = await connectAccount(id);
    const res = await s.generate({ prompt: (prompt || '').trim(), images: imgs, tags: sanitizeTags(tags, imgs), options: options || null }, {
      onLog: (t) => send('activity', t), wait: !!waitResults, timeoutMs: store.data.auto.timeoutMin * 60000,
      onFallback: (v) => markHeadlessFailed(id, v.error)
    });
    const files = [];
    if (res.items && store.data.auto.autoDownload) {
      for (const item of res.items) {
        send('activity', 'Mengunduh hasil…');
        const file = await s.download(item, path.join(store.data.downloadDir, safeName(account(id).label)));
        files.push(file);
        addDownload({ path: file, name: path.basename(file), mediaId: item.mediaId, accountId: id, at: Date.now() });
      }
    }
    if (res.items) notify('Hasil Google Flow siap', `${res.items.length} hasil${files.length ? ' sudah diunduh' : ''}.`);
    refreshStatus(id).catch(() => {});
    return { click: res.click, settings: res.settings, refs: res.refs, mentions: res.mentions, items: res.items || null, files, fellBack: res.fellBack, mode: res.mode, projectId: res.projectId };
  });

  // Antrean Mode Otomatis
  handle('queue:add', (job) => {
    const imgs = (job.images || []).filter((p) => allowedFiles.has(p) && checkImage(p));
    if ((job.images || []).length !== imgs.length) throw new Error('INVALID_IMAGE');
    queue.add({ prompts: job.prompts, images: imgs, tags: sanitizeTags(job.tags, imgs), accountId: job.accountId, options: job.options || null });
    return queue.state();
  });
  handle('queue:remove', (id) => { queue.remove(id); return queue.state(); });
  handle('queue:retry', (id) => { queue.retry(id); return queue.state(); });
  handle('queue:clear', () => { queue.clearFinished(); return queue.state(); });
  handle('queue:start', () => {
    if (bulk.running) throw new Error('BULK_RUNNING');
    queue.start().catch((e) => send('activity', e.message));
    return queue.state();
  });

  // Saldo kredit Google Flow per akun (dibaca dari panel "Account details" Flow; hanya membaca)
  // Baca saldo kredit: sambungkan akun otomatis (seperti Bulk). Flow tampak keluar akun di mode tersembunyi →
  // coba sekali lagi di jendela diperkecil walau akun belum pernah ditandai masuk (signedInAt kosong).
  handle('flow:credits', async (id) => {
    if (bulk.running) throw new Error('BULK_RUNNING');
    if (queue.running) throw new Error('QUEUE_RUNNING');
    if (logins.has(id)) throw new Error('LOGIN_IN_PROGRESS');
    account(id);
    const s = await connectAccount(id);
    let st = await s.status();
    if (!st.signedIn && s.mode === 'hidden') {
      await s.relaunch('minimized');
      st = await s.status();
      if (st.signedIn) markHeadlessFailed(id, 'Flow keluar akun di mode tersembunyi');
    }
    await refreshStatus(id).catch(() => {});
    if (!st.signedIn) throw new Error('NOT_SIGNED_IN');
    if (!account(id).signedInAt) { account(id).signedInAt = Date.now(); store.save(); }
    const credits = await s.readCredits();
    const a = account(id);
    a.credits = { value: credits, at: Date.now() };
    store.save();
    send('settings', publicSettings());
    return a.credits;
  });

  // Bulk Generate
  const bulkInput = (input) => {
    const o = input && typeof input === 'object' ? input : {};
    return { ...o, images: checkImages(o.images), options: o.options ? sanitizeStudio(o.options) : store.data.studio };
  };
  handle('bulk:state', () => bulk.state());
  handle('bulk:plan', (input) => bulk.plan(bulkInput(input)));
  handle('bulk:start', (input) => bulk.start(bulkInput(input)));
  handle('bulk:stop', () => { bulk.stop(); return bulk.state(); });
  handle('bulk:resume', (input) => bulk.resume(input || {}));
  handle('bulk:clear', () => { bulk.clear(); return bulk.state(); });
  handle('queue:stop', () => { queue.stop(); return queue.state(); });

  // Berkas
  // max: Studio 10 gambar; Bulk (satu gambar per prompt) sampai 300
  const pickMax = (m) => Math.min(300, Math.max(1, Number(m) || 10));
  handle('files:pickImages', async (max) => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Pilih gambar referensi', properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Gambar', extensions: Object.keys(IMAGE_EXT).map((e) => e.slice(1)) }]
    });
    const list = r.canceled ? [] : r.filePaths.filter(checkImage).slice(0, pickMax(max));
    list.forEach((p) => allowedFiles.add(p));
    return list;
  });
  handle('files:register', (paths, max) => {
    const list = (Array.isArray(paths) ? paths : []).filter(checkImage).slice(0, pickMax(max));
    list.forEach((p) => allowedFiles.add(p));
    return list;
  });
  handle('files:preview', (p) => {
    if (!allowedFiles.has(p) || !checkImage(p)) throw new Error('INVALID_IMAGE');
    const mime = IMAGE_EXT[path.extname(p).toLowerCase()];
    if (fs.statSync(p).size > 8 * 1024 * 1024 || mime === 'image/heic') return null;
    return `data:${mime};base64,${fs.readFileSync(p).toString('base64')}`;
  });
  handle('files:pickFolder', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Pilih folder unduhan', properties: ['openDirectory', 'createDirectory'], defaultPath: store.data.downloadDir });
    if (r.canceled || !r.filePaths[0]) return publicSettings();
    store.set({ downloadDir: r.filePaths[0] });
    return publicSettings();
  });
  handle('files:pickBrowser', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Pilih file browser (chrome.exe / msedge.exe)', properties: ['openFile'] });
    if (r.canceled || !r.filePaths[0]) return publicSettings();
    store.set({ browser: { prefer: 'custom', customPath: r.filePaths[0] } });
    return publicSettings();
  });
  handle('files:open', async (p) => {
    if (!insideDownloads(p)) throw new Error('FORBIDDEN');
    const err = await shell.openPath(p);
    if (err) throw new Error(err);
  });
  handle('files:show', (p) => {
    if (!insideDownloads(p)) throw new Error('FORBIDDEN');
    shell.showItemInFolder(p);
  });
  handle('files:openDownloads', async () => {
    fs.mkdirSync(store.data.downloadDir, { recursive: true });
    await shell.openPath(store.data.downloadDir);
  });
  handle('files:forget', (p) => {
    store.data.downloads = store.data.downloads.filter((d) => d.path !== p);
    store.save();
    return publicSettings();
  });
  handle('shell:external', (url) => {
    if (!EXTERNAL_OK.some((ok) => url === ok || url.startsWith(ok + '/'))) throw new Error('FORBIDDEN');
    return shell.openExternal(url);
  });
}

// ---------- Jendela & menu ----------
function buildMenu() {
  const go = (page) => () => send('navigate', page);
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'Berkas',
      submenu: [
        { label: 'Tambah akun Google…', accelerator: 'CmdOrCtrl+N', click: go('accounts:add') },
        { label: 'Pilih gambar referensi…', accelerator: 'CmdOrCtrl+O', click: go('studio:pick') },
        { type: 'separator' },
        { label: 'Buka folder unduhan', accelerator: 'CmdOrCtrl+Shift+D', click: () => shell.openPath(store.data.downloadDir) },
        { type: 'separator' },
        { label: 'Pengaturan', accelerator: 'CmdOrCtrl+,', click: go('settings') },
        { type: 'separator' },
        isMac ? { role: 'close', label: 'Tutup jendela' } : { role: 'quit', label: 'Keluar' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo', label: 'Urungkan' }, { role: 'redo', label: 'Ulangi' }, { type: 'separator' },
        { role: 'cut', label: 'Potong' }, { role: 'copy', label: 'Salin' }, { role: 'paste', label: 'Tempel' },
        { role: 'selectAll', label: 'Pilih semua' }
      ]
    },
    {
      label: 'Tampilan',
      submenu: [
        { label: 'Beranda', accelerator: 'CmdOrCtrl+1', click: go('home') },
        { label: 'Akun', accelerator: 'CmdOrCtrl+2', click: go('accounts') },
        { label: 'Studio', accelerator: 'CmdOrCtrl+3', click: go('studio') },
        { label: 'Studio → Alat', click: go('studio:alat') },
        { label: 'Studio → Skill', click: go('studio:skill') },
        { label: 'Asisten Prompt', accelerator: 'CmdOrCtrl+4', click: go('assistant') },
        { label: 'Otomatis', accelerator: 'CmdOrCtrl+5', click: go('auto') },
        { label: 'Unduhan', accelerator: 'CmdOrCtrl+6', click: go('downloads') },
        { type: 'separator' },
        { role: 'resetZoom', label: 'Ukuran asli' }, { role: 'zoomIn', label: 'Perbesar' }, { role: 'zoomOut', label: 'Perkecil' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Layar penuh' },
        ...(app.isPackaged ? [] : [{ role: 'reload', label: 'Muat ulang' }, { role: 'toggleDevTools', label: 'Alat pengembang' }])
      ]
    },
    {
      label: 'Bantuan',
      submenu: [
        { label: 'Panduan penggunaan', click: go('help') },
        { label: 'Situs FLOW CONNECT', click: () => shell.openExternal(WEB_URL) },
        { label: 'Kode sumber (GitHub)', click: () => shell.openExternal(REPO_URL) },
        { label: 'Periksa pembaruan…', click: () => { send('navigate', 'settings'); updater.check(); } },
        { type: 'separator' },
        {
          label: 'Tentang FLOW CONNECT Desktop',
          click: () => dialog.showMessageBox(win, {
            type: 'info', title: 'Tentang', message: `FLOW CONNECT Desktop ${app.getVersion()}`,
            detail: 'Mengendalikan Google Flow di browser Anda sendiri. Proses generate tetap dilakukan Google Flow dengan akun Google Anda.\n\nTidak berafiliasi dengan Google.'
          })
        }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function titlebarColors() {
  const dark = nativeTheme.shouldUseDarkColors;
  return { color: MICA ? '#00000000' : (dark ? '#0d0f14' : '#eef0f5'), symbolColor: dark ? '#e8eaf0' : '#1b1d24', height: 40 };
}
function updateTitlebar() {
  if (!win || !CUSTOM_TITLEBAR) return;
  try { win.setTitleBarOverlay(titlebarColors()); } catch { /* tidak didukung */ }
}

function createWindow() {
  const dark = nativeTheme.shouldUseDarkColors;
  win = new BrowserWindow({
    width: 1320, height: 840, minWidth: 980, minHeight: 640, show: false,
    title: 'FLOW CONNECT Desktop',
    backgroundColor: MICA ? '#00000000' : (dark ? '#0d0f14' : '#eef0f5'),
    ...(MICA ? { backgroundMaterial: 'mica' } : {}),
    ...(CUSTOM_TITLEBAR ? { titleBarStyle: 'hidden', titleBarOverlay: titlebarColors() } : {}),
    icon: path.join(__dirname, '..', 'renderer', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, '..', 'preload', 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false }
  });
  if (CUSTOM_TITLEBAR) win.removeMenu(); // pintasan papan ketik ditangani tampilan
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  if (SMOKE) runSmoke();
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (EXTERNAL_OK.some((ok) => url === ok || url.startsWith(ok + '/'))) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('closed', () => { win = null; if (toolWins) toolWins.closeAll(); if (labWins) labWins.closeAll(); });
  labWins = createLabWindows({ electron: require('electron'), icon: path.join(__dirname, '..', 'renderer', 'icon.png'), dark: () => nativeTheme.shouldUseDarkColors });
  toolWins = createToolWindows({
    electron: require('electron'),
    getSession: (id) => connectAccount(id),
    account: (id) => store.data.accounts.find((a) => a.id === id),
    downloadDir: () => store.data.downloadDir,
    send,
    icon: path.join(__dirname, '..', 'renderer', 'icon.png'),
    dark: () => nativeTheme.shouldUseDarkColors,
    onSaved: (p) => allowedFiles.add(p)
  });
  // kembali ke aplikasi → periksa pembaruan bila sudah lama (tanpa harus klik "Periksa pembaruan")
  win.on('focus', () => { try { win.flashFrame(false); } catch { /* tidak didukung */ } if (updater) updater.nudge(); });
}

function runSmoke() {
  const fail = (why) => { console.error('SMOKE GAGAL:', why); app.exit(1); };
  setTimeout(() => fail('timeout'), 45000);
  win.webContents.on('console-message', (e) => { const m = e.message || ''; if ((e.level === 'error' || e.level === 3) && !/favicon/.test(m)) console.error('[renderer]', m); });
  win.webContents.once('did-finish-load', async () => {
    try {
      await new Promise((r) => setTimeout(r, 1500));
      // 1) tanpa lisensi → layar aktivasi
      const gate = await win.webContents.executeJavaScript(`!!document.querySelector('#gate') && !document.querySelector('[data-page="home"]')`);
      if (!gate) return fail('layar lisensi tidak tampil');
      // 2) kunci palsu ditolak server lisensi (cek koneksi ke Supabase; galat jaringan hanya peringatan)
      try { await license.activate('FC-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA'); return fail('kunci palsu diterima'); }
      catch (e) { if (e.message === 'NETWORK') console.warn('SMOKE: server lisensi tidak terjangkau'); else if (e.message !== 'INVALID_KEY') return fail('respons lisensi: ' + e.message); else console.log('SMOKE: server lisensi menolak kunci palsu (OK)'); }
      // 3) lisensi uji → tampilan utama
      store.data.license = { key: 'raw:FC-SMOKE-TESTS-00000-00000-00000', hint: 'FC-SMOKE…00000', info: { ok: true, label: 'Uji asap', email: 'smoke@test' }, checkedAt: Date.now(), error: null };
      license.emit('change', license.state());
      await new Promise((r) => setTimeout(r, 500));
      const pages = [];
      for (const p of ['home', 'accounts', 'studio', 'auto', 'downloads', 'settings']) {
        const h1 = await win.webContents.executeJavaScript(`(async () => { document.querySelector('[data-page="${p}"]').click(); await new Promise(r => setTimeout(r, 150)); const h = document.querySelector('#page h1'); return h ? h.textContent : null; })()`);
        if (!h1) return fail('halaman ' + p + ' kosong');
        pages.push(h1);
      }
      const hasBridge = await win.webContents.executeJavaScript('typeof window.fc === "object" && typeof require === "undefined" && typeof process === "undefined"');
      if (!hasBridge) return fail('preload/isolasi tidak sesuai');
      console.log('SMOKE OK:', pages.join(' | '), '| update:', updater.state().state, '| browser:', browser.findBrowsers().map((b) => b.name).join(', ') || '-');
      app.exit(0);
    } catch (e) { fail(e.message); }
  });
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

app.whenReady().then(async () => {
  store = new Store(app.getPath('userData'), path.join(app.getPath('downloads'), 'FLOW CONNECT'));
  initUploads();
  nativeTheme.themeSource = store.data.theme;
  queue = new AutomationQueue({ store, getSession: (id) => connectAccount(id), onDownloaded: addDownload, onFallback: (id, v) => markHeadlessFailed(id, v && v.error) });
  queue.on('update', (st) => send('queue', st));
  queue.on('job-failed', (j) => notify('Tugas otomatis gagal', `${j.prompt.slice(0, 60)} — ${j.error}`));
  queue.on('finished', ({ done, failed }) => { if (done + failed) notify('Antrean otomatis selesai', `${done} berhasil, ${failed} gagal.`); });
  bulk = new BulkRunner({ store, getSession: (id) => connectAccount(id), onDownloaded: addDownload, onFallback: (id, v) => markHeadlessFailed(id, v && v.error), isBusy: () => queue.running });
  let bulkSent = 0, bulkTimer = null;
  const bulkSend = () => { bulkSent = Date.now(); bulkTimer = null; send('bulk', bulk.state()); };
  // banyak perubahan kecil berturut-turut → dikirim maks. ±3×/detik (batch bisa berisi 300 tugas)
  bulk.on('update', () => { if (Date.now() - bulkSent > 300) bulkSend(); else if (!bulkTimer) bulkTimer = setTimeout(bulkSend, 300); });
  bulk.on('activity', (t) => send('bulk-activity', t));
  bulk.on('finished', ({ items, target, failed, replaced, skipped, stopped, ms, perItemMs, kind }) => {
    const fmt = (v) => { const t = Math.round(v / 1000); return t >= 3600 ? `${Math.floor(t / 3600)} j ${Math.floor((t % 3600) / 60)} m` : t >= 60 ? `${Math.floor(t / 60)} m ${t % 60} d` : `${t} d`; };
    const unit = kind === 'video' ? 'video' : 'gambar';
    notify(stopped ? 'Bulk Generate dihentikan' : 'Bulk Generate selesai', `${items}/${target} ${unit}${failed ? `, ${failed} gagal${replaced ? ` (${replaced} diganti)` : ''}` : ''}${skipped ? `, ${skipped} terlewat` : ''} · total ${fmt(ms)}${perItemMs ? ` · rata-rata ${fmt(perItemMs)}/${unit}` : ''}.`);
  });
  license = new LicenseManager({ store, version: app.getVersion(), crypt });
  assistant = new Assistant({ license });
  assistant.model = typeof store.data.aiChatModel === 'string' ? store.data.aiChatModel : '';
  license.on('change', (st) => {
    send('license', st);
    if (!license.licensed) { queue.stop(); bulk.stop(); }
  });
  updater = new Updater({ app });
  updater.on('change', (st) => send('update', st));
  updater.on('available', (st) => notifyUpdate('Pembaruan FLOW CONNECT tersedia', st.portable ? `Versi ${st.version} tersedia. Klik untuk mengunduh versi baru.` : `Versi ${st.version} siap. Klik "Update sekarang" — tanpa instal ulang.`, st));
  updater.on('ready', (st) => notifyUpdate('Pembaruan siap dipasang', `Versi ${st.version} sudah diunduh. Klik "Mulai ulang & perbarui".`, st));
  for (const ev of ['resume', 'unlock-screen']) { try { powerMonitor.on(ev, () => setTimeout(() => updater.nudge(), 15000)); } catch { /* tidak didukung */ } }
  registerIpc();
  buildMenu();
  createWindow();
  nativeTheme.on('updated', () => { send('theme', nativeTheme.shouldUseDarkColors); updateTitlebar(); });
  if (systemPreferences.on) {
    try { systemPreferences.on('accent-color-changed', () => send('accent', accent())); } catch { /* tidak didukung */ }
  }

  // Sambung ulang otomatis ke browser akun yang masih terbuka dari sesi sebelumnya
  for (const a of store.data.accounts) {
    if (await browser.existingDebugPort(profileDir(a.id))) session(a.id).connect().catch(() => {});
  }
  setInterval(() => { pollStatuses().catch(() => {}); }, 4000);
  if (!SMOKE) { license.start(); updater.start(); }
});

function beforeUpdateQuit() {
  queue.stop();
  if (bulk) bulk.stop();
  if (store) store.flush();
  for (const s of sessions.values()) s.disconnect();
}

app.on('window-all-closed', () => {
  // Browser Google Flow dibiarkan terbuka agar proses yang berjalan tidak terputus.
  if (store) store.flush();
  for (const s of sessions.values()) s.disconnect();
  app.quit();
});
