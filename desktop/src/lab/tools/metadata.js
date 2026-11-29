// Cek Metadata — alur & tampilan sama persis dengan BLEA-AI (src/auth/MetadataCheckPage.jsx):
//   1 Upload Media → 2 Scan Metadata → 3 Remove AI → 4 Download Bersih.
// Scan = pembaca container biner (metadata-core.js, port 1:1 BLEA) + inspeksi visual & tag oleh model vision
// terdaftar (mergeAiScanFindings). Bila model AI tidak tersedia → scan biner saja (buildBinaryOnlyScan), tetap lengkap.
// Bila ada tag buatan AI, cap miring "AI DETECTED" tampil di atas gambar. Pembersihan lossless di perangkat (tanpa kredit/server).
import { h, ic, section, check, toast, errText, ai, aiState, io, persisted, canvas, seek, loadVideoBlob } from '../core.js';
import {
  scanMediaMetadata, stripMediaMetadata, mergeAiScanFindings, buildBinaryOnlyScan, compactScanSummary,
  METADATA_MAX_FILE_BYTES, formatBytesCompact
} from '../metadata-core.js';

const MAX_MB = Math.round(METADATA_MAX_FILE_BYTES / (1024 * 1024));
const DETECTS = [
  'C2PA / Content Credentials (JUMBF, caBX, OpenAI Sora / DALL-E)',
  'Alibaba Wan / Qwen AIGC, Kling, Seedance, Hailuo, Runway',
  'ComfyUI workflow JSON, Stable Diffusion parameters, Midjourney',
  'Google Veo / Imagen / SynthID, IPTC DigitalSourceType, EXIF & XMP'
];

/** Sama dengan parseAiScanJson BLEA (src/lib/metadataJobs.js): JSON, atau tebakan dari teks bebas. */
export function parseAiScanJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const stripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const candidates = [stripped];
  const a = stripped.indexOf('{'), b = stripped.lastIndexOf('}');
  if (a >= 0 && b > a) candidates.push(stripped.slice(a, b + 1));
  for (const c of candidates) {
    try { const p = JSON.parse(c); if (p && typeof p === 'object' && !Array.isArray(p)) return p; } catch { /* kandidat berikutnya */ }
  }
  return {
    ai_detected: /terdeteksi|ai[-_\s]generated|c2pa|comfyui|sora|midjourney|stable diffusion|wan|kling|veo|imagen|dall-e|flux|runway/i.test(raw),
    confidence: 'sedang', visual_assessment: raw.slice(0, 500), detected_models: [], metadata_tags_to_remove: [], summary: raw.slice(0, 300)
  };
}

/** Prompt inspektur (sama dengan handleMetadataScan BLEA). */
export function scanPrompt({ name, mediaKind, summary, size, frames }) {
  const list = (summary.entries || []).slice(0, 40).map((e) => `- [${e.group}] ${e.key}: ${e.value} (${e.location})`).join('\n');
  return [
    'Kamu adalah analis forensik media & metadata AI untuk FLOW CONNECT. Jawab HANYA dalam JSON valid tanpa markdown tambahan.',
    `File: "${name}" | Tipe: ${mediaKind === 'video' ? 'Video' : 'Gambar'} (${summary.formatLabel || 'media'}) | Ukuran: ${size} byte | Frame visual terlampir: ${frames}`,
    '',
    'Tugasmu:',
    '1. Amati visual gambar / frame video terlampir secara teliti (cari ciri generasi AI, watermark/logo generator AI seperti Sora, Veo, Wan, Kling, Midjourney, DALL-E, Runway, Gemini, dll).',
    '2. Periksa seluruh daftar tag metadata file di bawah ini — temukan setiap NAMA MODEL AI, nama generator, workflow (ComfyUI/A1111/Flux), C2PA/JUMBF, AIGC, XMP, EXIF Software/CreatorTool/Artist/UserComment, atau atom video (udta/meta/ilst/hdlr/Tags/WritingApp) yang menandakan AI atau perlu dihapus.',
    '3. Kembalikan JSON persis berformat:',
    '{',
    '  "ai_detected": true/false,',
    '  "confidence": "tinggi" | "sedang" | "rendah",',
    '  "visual_assessment": "penjelasan singkat hasil pembacaan visual gambar/frame video dalam Bahasa Indonesia",',
    '  "detected_models": ["Daftar nama model / generator AI yang ditemukan"],',
    '  "metadata_tags_to_remove": [{"tag": "nama tag/chunk", "value": "isi/nama model", "category": "kategori", "model_name": "nama model jika ada", "reason": "alasan tag ini menandakan AI dan akan dihapus"}],',
    '  "summary": "ringkasan 1-2 kalimat dalam Bahasa Indonesia"',
    '}',
    '',
    list ? `Daftar tag metadata mentah yang diekstrak dari file:\n${list}`
      : 'Daftar tag metadata mentah dari file: (tidak ada tag metadata biner yang ditemukan di header/container file).'
  ].join('\n');
}

export async function mount(ctx) {
  const S = persisted('metadata', { visual: true });
  // idle | ready | scanning | scanned | removing | cleaned
  let phase = 'idle', progress = 0, progressLabel = '';
  let file = null; // { path, name, mime, bytes, size, kind, url }
  let scanResult = null, cleanResult = null, cleanUrl = '';
  let error = '', notice = '', aiWarning = '';
  let previewEl = null, previewSrc = '';

  ctx.stage.classList.add('scroll');
  ctx.bar.classList.add('hidden');

  const revoke = () => { if (file && file.url) URL.revokeObjectURL(file.url); if (cleanUrl) URL.revokeObjectURL(cleanUrl); cleanUrl = ''; };
  function resetAll() {
    revoke();
    file = null; scanResult = null; cleanResult = null; previewEl = null; previewSrc = '';
    phase = 'idle'; progress = 0; progressLabel = ''; error = ''; notice = ''; aiWarning = '';
    draw();
  }
  const setProgress = (p, label) => { progress = p; if (label != null) progressLabel = label; draw(); };

  async function pick() {
    const s = await io.pick('media');
    const p = s.images[0] || s.videos[0];
    if (p) await selectFile(p);
  }

  async function selectFile(p) {
    error = ''; notice = ''; aiWarning = ''; scanResult = null; cleanResult = null; progress = 0; progressLabel = '';
    try {
      const { name, mime, blob } = await io.blob(p);
      if (blob.size <= 0) { error = 'File kosong tidak dapat dipindai.'; return draw(); }
      if (blob.size > METADATA_MAX_FILE_BYTES) { error = `Ukuran file terlalu besar (${formatBytesCompact(blob.size)}). Batas maksimal adalah ${MAX_MB} MB.`; return draw(); }
      const isVideo = (mime || '').startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv)$/i.test(name || '');
      revoke();
      file = { path: p, name, mime: mime || '', bytes: new Uint8Array(await blob.arrayBuffer()), size: blob.size, kind: isVideo ? 'video' : 'image', blob, url: URL.createObjectURL(blob) };
      previewEl = null; phase = 'ready';
    } catch (e) { error = errText(e); }
    draw();
  }

  /** Frame visual untuk model AI: gambar penuh (sisi ≤960) atau 3 frame video (12% · 50% · 85%) dijajarkan. */
  async function visualFrame() {
    const toJpeg = (src, w, hh, max) => {
      const k = Math.min(1, max / Math.max(w, hh));
      const c = canvas(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(hh * k)));
      c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
      return c;
    };
    if (file.kind === 'image') {
      const bmp = await createImageBitmap(file.blob);
      try { return { url: toJpeg(bmp, bmp.width, bmp.height, 960).toDataURL('image/jpeg', 0.85), frames: 1 }; } finally { bmp.close(); }
    }
    // pakai Blob berkas yang sama (tanpa salinan), lalu lepas video & URL sementaranya
    const v = await loadVideoBlob(file.blob);
    try {
      const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
      const points = dur >= 1.2 ? [dur * 0.12, dur * 0.5, dur * 0.85] : [0];
      const w = v.videoWidth || 640, hh = v.videoHeight || 360;
      const shots = [];
      for (const t of points) { if (dur > 0) await seek(v, Math.min(Math.max(0, t), Math.max(0, dur - 0.05))); shots.push(toJpeg(v, w, hh, 480)); }
      const strip = canvas(shots.reduce((a, c) => a + c.width, 0) + (shots.length - 1) * 6, Math.max(...shots.map((c) => c.height)));
      const g = strip.getContext('2d');
      g.fillStyle = '#000'; g.fillRect(0, 0, strip.width, strip.height);
      let x = 0; for (const c of shots) { g.drawImage(c, x, 0); x += c.width + 6; }
      return { url: strip.toDataURL('image/jpeg', 0.85), frames: shots.length };
    } finally {
      const u = v.src; v.removeAttribute('src'); v.load(); if (u && u.startsWith('blob:')) URL.revokeObjectURL(u);
    }
  }

  async function handleScan() {
    if (!file || phase === 'scanning' || phase === 'removing') return;
    error = ''; notice = ''; aiWarning = '';
    phase = 'scanning';
    setProgress(25, 'Membaca struktur biner & tag metadata file…');
    let report = null, summary = {};
    try {
      report = await scanMediaMetadata(file.bytes, { fileName: file.name, mimeType: file.mime });
      if (!report.supported) {
        phase = 'ready'; progress = 0; progressLabel = '';
        error = report.error || 'Format file tidak didukung.';
        return draw();
      }
      summary = compactScanSummary(report);
      if (!S.visual) {
        scanResult = buildBinaryOnlyScan(summary, 'Analisis visual AI dimatikan.');
      } else {
        setProgress(55, report.mediaKind === 'video' ? 'Mengekstrak frame video & mengirim ke model AI…' : 'Mengirim gambar & daftar tag metadata ke model AI…');
        let frame = null;
        try { frame = await visualFrame(); } catch { frame = null; }
        setProgress(75, 'Model AI sedang membaca visual & memeriksa nama model AI di metadata…');
        try {
          const reply = await ai(scanPrompt({ name: file.name, mediaKind: report.mediaKind, summary, size: file.size, frames: frame ? frame.frames : 0 }), frame ? { image: frame.url } : {});
          const parsed = parseAiScanJson(reply);
          if (!parsed) throw new Error('Model AI tidak memberi jawaban.');
          scanResult = mergeAiScanFindings(summary, parsed, { provider: 'flow-connect', model: aiState.model || 'Model vision terdaftar', mode: 'vision', framesAnalyzed: frame ? frame.frames : 0 });
        } catch (e) {
          // Model AI gagal / tidak tersedia → tetap lanjut dengan pemindai container biner.
          const reason = errText(e) || 'Model AI tidak dapat dihubungi.';
          scanResult = buildBinaryOnlyScan(summary, reason);
          aiWarning = reason;
        }
      }
      phase = 'scanned'; progress = 100; progressLabel = '';
    } catch (e) {
      if (report && report.supported) {
        scanResult = buildBinaryOnlyScan(summary, errText(e)); aiWarning = errText(e);
        phase = 'scanned'; progress = 100; progressLabel = '';
      } else {
        phase = 'ready'; progress = 0; progressLabel = '';
        error = `Gagal memindai file: ${errText(e)}`;
      }
    }
    draw();
  }

  async function handleRemove() {
    if (!file || !scanResult || phase === 'removing') return;
    error = ''; notice = '';
    phase = 'removing';
    setProgress(40, 'Menghapus seluruh metadata AI secara lossless di perangkat Anda…');
    try {
      await new Promise((r) => setTimeout(r, 30)); // beri waktu progres tampil sebelum kerja berat
      const stripped = await stripMediaMetadata(file.bytes, { fileName: file.name, mimeType: scanResult.mimeType || file.mime, asParts: true });
      setProgress(85, 'Memverifikasi hasil bersih (scan ulang)…');
      const mime = stripped.mimeType || scanResult.mimeType || file.mime || 'application/octet-stream';
      const blob = new Blob(stripped.cleanedChunks && stripped.cleanedChunks.length ? stripped.cleanedChunks : [stripped.cleanedBytes], { type: mime });
      if (cleanUrl) URL.revokeObjectURL(cleanUrl);
      cleanUrl = URL.createObjectURL(blob);
      cleanResult = { removedCount: stripped.removedCount, after: stripped.after, cleanedSize: blob.size, ext: stripped.ext, blob };
      phase = 'cleaned'; progress = 100; progressLabel = '';
      notice = `Metadata berhasil dihapus: ${stripped.removedCount} item · ${formatBytesCompact(file.size)} → ${formatBytesCompact(blob.size)}. Klik "Download Hasil Bersih" untuk menyimpan.`;
    } catch (e) {
      phase = 'scanned'; progress = 0; progressLabel = '';
      error = errText(e) || 'Gagal menghapus metadata.';
    }
    draw();
  }

  async function handleDownload() {
    if (!cleanResult) return;
    const base = file.name.replace(/\.[^.]+$/, '') || 'media';
    await io.save(`${base}-clean`, cleanResult.blob, cleanResult.ext);
  }

  async function handlePrimaryAction() {
    if (phase === 'idle') return pick();
    if (phase === 'ready') return handleScan();
    if (phase === 'scanned') return scanResult && scanResult.removable ? handleRemove() : (resetAll(), pick());
    if (phase === 'cleaned') return handleDownload();
  }

  function primaryConfig() {
    if (phase === 'idle') return { label: 'Pilih Gambar / Video', icon: 'upload', tone: 'default' };
    if (phase === 'ready') return { label: 'Scan Metadata', icon: 'file-search', tone: 'default' };
    if (phase === 'scanning') return { label: 'Memindai Metadata…', icon: 'loader-circle', disabled: true, tone: 'default' };
    if (phase === 'scanned') return scanResult && scanResult.removable ? { label: 'Hapus Metadata', icon: 'eraser', tone: 'remove' } : { label: 'Upload File Lain', icon: 'upload', tone: 'default' };
    if (phase === 'removing') return { label: `Membersihkan… (${progress}%)`, icon: 'loader-circle', disabled: true, tone: 'remove' };
    return { label: 'Download Hasil Bersih', icon: 'download', tone: 'download' };
  }

  // ---------- tampilan ----------
  const activeStep = () => (phase === 'idle' ? 1 : phase === 'ready' || phase === 'scanning' ? 2 : phase === 'scanned' || phase === 'removing' ? 3 : 4);
  function steps() {
    const a = activeStep();
    const li = (n, label, done) => h('li.meta-step' + (done ? '.is-done' : '') + (a === n ? '.is-active' : ''), h('span', { text: String(n) }), label);
    return h('ol.meta-steps', { 'aria-label': 'Alur pemeriksaan metadata' },
      li(1, 'Upload Media', !!file), li(2, 'Scan Metadata', !!scanResult), li(3, 'Remove AI', phase === 'cleaned'), li(4, 'Download Bersih', phase === 'cleaned'));
  }
  const alert = (kind, iconName, strong, text) => h('div.meta-alert.is-' + kind, { role: kind === 'error' ? 'alert' : 'status' }, ic(iconName), h('div', strong ? h('strong', { text: strong + ' ' }) : null, text));

  function preview() {
    const src = phase === 'cleaned' && cleanUrl ? cleanUrl : file.url;
    if (!previewEl || previewSrc !== src) {
      previewSrc = src;
      previewEl = file.kind === 'video' ? h('video', { src, controls: true, preload: 'metadata' }) : h('img', { src, alt: file.name, draggable: 'false' });
    }
    const stamp = !!(scanResult && scanResult.aiDetected) && phase !== 'cleaned';
    return h('div.meta-preview-wrap',
      h('div.meta-preview-box' + (stamp ? '.has-ai-stamp' : ''), previewEl,
        stamp ? h('div.meta-ai-stamp-overlay', { 'data-testid': 'ai-detection-stamp', 'aria-label': 'AI DETECTED' }, h('div.meta-ai-stamp', h('span', { text: 'AI DETECTED' }))) : null),
      h('div.meta-file-meta',
        h('strong.meta-file-name', { title: file.name, text: file.name }),
        h('span', { text: `${(scanResult && scanResult.formatLabel) || (file.kind === 'video' ? 'Video' : 'Gambar')} · Asli ${formatBytesCompact(file.size)}${cleanResult ? ` → Bersih ${formatBytesCompact(cleanResult.cleanedSize)}` : ''}` })));
  }

  function leftCard() {
    const cfg = primaryConfig();
    const prim = h('button.meta-primary-btn.is-' + cfg.tone, { type: 'button', 'data-testid': 'metadata-primary-action', disabled: cfg.disabled || null },
      ic(cfg.icon, cfg.icon === 'loader-circle' ? 'spin' : ''), h('span', { text: cfg.label }));
    prim.addEventListener('click', async () => { try { await handlePrimaryAction(); } catch (e) { toast(errText(e), 'err'); } });
    let body;
    if (!file) {
      body = h('div.meta-dropzone', { role: 'button', tabindex: '0' },
        h('div.meta-drop-icon', ic('upload', 'lg')),
        h('strong', { text: 'Seret & lepas gambar atau video di sini' }),
        h('span', { text: 'atau klik untuk memilih file dari perangkat Anda' }),
        h('small', { text: `PNG · JPG/JPEG · WebP · GIF · MP4 · MOV · WebM (maks ${MAX_MB} MB)` }));
      body.addEventListener('click', () => pick().catch((e) => toast(errText(e), 'err')));
      body.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick().catch((er) => toast(errText(er), 'err')); } });
    } else body = preview();
    const busy = phase === 'scanning' || phase === 'removing';
    const fill = h('div.meta-progress-fill'); fill.style.width = progress + '%';
    return h('section.meta-card',
      h('div.meta-card-head',
        h('h2', ic(file ? (file.kind === 'video' ? 'film' : 'image') : 'upload'), file ? 'Media Terpilih' : 'Upload Gambar / Video'),
        file && !busy ? (() => { const b = h('button.meta-reset-btn', { type: 'button' }, ic('refresh-cw'), 'Ganti File'); b.addEventListener('click', () => { resetAll(); pick().catch((e) => toast(errText(e), 'err')); }); return b; })() : null),
      body,
      busy ? h('div.meta-progress-box', { role: 'status' },
        h('div.meta-progress-head', h('span', { text: progressLabel || 'Memproses…' }), h('strong', { text: progress + '%' })),
        h('div.meta-progress-track', fill)) : null,
      h('div.meta-action-footer', prim));
  }

  function verdict() {
    if (!scanResult) return null;
    if (phase === 'cleaned') return h('span.meta-verdict-pill.is-clean', ic('shield-check'), 'Bersih Terverifikasi');
    if (scanResult.aiDetected) return h('span.meta-verdict-pill.is-ai', ic('shield-alert'), 'Metadata AI Terdeteksi');
    if (scanResult.totalEntries > 0) return h('span.meta-verdict-pill.is-warn', ic('triangle-alert'), `Metadata Standar (${scanResult.totalEntries})`);
    return h('span.meta-verdict-pill.is-clean', ic('shield-check'), 'Tidak Ada Metadata AI');
  }

  function rightCard() {
    const r = scanResult;
    let body;
    if (!r) {
      body = h('div.meta-empty-report', ic('file-search', 'xl'), h('h3', { text: 'Belum ada hasil scan' }),
        h('p', { text: file ? 'Klik tombol "Scan Metadata" untuk memeriksa apakah file ini mengandung jejak generator AI, Content Credentials (C2PA), EXIF, atau XMP.' : 'Unggah gambar atau video terlebih dahulu lalu tekan Scan Metadata.' }),
        h('ul.meta-detect-list', DETECTS.map((t) => h('li', { text: t }))));
    } else {
      const cleaned = phase === 'cleaned' && cleanResult;
      body = h('div.meta-report-body',
        cleaned ? h('div.meta-cleaned-summary',
          h('div.meta-cleaned-stat', h('span', { text: 'Metadata Sebelum' }), h('strong', { text: `${r.totalEntries} item (${r.aiEntriesCount} AI)` })),
          h('div.meta-cleaned-stat', h('span', { text: 'Berhasil Dihapus' }), h('strong', { text: `${cleanResult.removedCount ?? r.totalEntries} item` })),
          h('div.meta-cleaned-stat', h('span', { text: 'Verifikasi Setelah' }), h('strong.is-clean-txt', { text: cleanResult.after && cleanResult.after.aiDetected ? 'Masih ada sisa' : `${(cleanResult.after && cleanResult.after.totalEntries) ?? 0} tersisa · Bersih` }))) : null,
        r.aiEngine && r.aiEngine.model ? h('div.meta-cf-engine-box',
          h('div.meta-cf-engine-top',
            h('span.meta-cf-engine-badge', ic('bot'), 'Dipindai dengan model vision'),
            h('code.meta-cf-model-id', { text: r.aiEngine.model }),
            r.framesAnalyzed > 0 ? h('span.meta-cf-frames', ic('eye'), `${r.framesAnalyzed} frame visual dibaca`) : null),
          r.visualAssessment ? h('p.meta-cf-visual', h('strong', { text: 'Analisis Visual AI: ' }), r.visualAssessment) : null,
          r.aiSummary && r.aiSummary !== r.visualAssessment ? h('p.meta-cf-visual', { text: r.aiSummary }) : null) : null,
        r.aiDetected
          ? h('div.meta-ai-box',
            h('div.meta-ai-box-head', ic('shield-alert', 'lg'),
              h('div', h('strong', { text: 'Terdeteksi Nama Model / Jejak Buatan AI' }),
                h('p', r.visualOnlyWarning
                  ? ['Analisis visual AI mengindikasikan konten ini berpotensi buatan AI, namun ', h('strong', { text: 'tidak ditemukan tag metadata biner' }), ' di dalam file untuk dihapus.']
                  : phase === 'cleaned'
                    ? `Ditemukan ${r.aiEntriesCount} indikator AI dari total ${r.totalEntries} metadata. Semua tag di bawah ini sudah dihapus dari file bersih.`
                    : [`Ditemukan ${r.aiEntriesCount} indikator AI dari total ${r.totalEntries} metadata. Semua tag di bawah ini akan dihapus saat Anda menekan `, h('strong', { text: 'Hapus Metadata' }), '.']))),
            r.detectedTools.length ? h('div.meta-tool-chips', r.detectedTools.map((t) => h('span.meta-tool-chip', { text: t }))) : null,
            r.aiSignals.length ? h('ul.meta-reasons', r.aiSignals.map((t) => h('li', { text: t }))) : null)
          : r.totalEntries > 0
            ? h('div.meta-warn-box', ic('triangle-alert', 'lg'), h('div', h('strong', { text: 'Tidak ditemukan nama model AI pada gambar/video ini' }),
              h('p', { text: `Namun file ini memiliki ${r.totalEntries} metadata standar (EXIF / XMP / Tag Container) yang tercantum di bawah dan siap dihapus.` })))
            : h('div.meta-clean-box', ic('shield-check', 'lg'), h('div', h('strong', { text: 'File sudah bersih' }),
              h('p', { text: r.aiSkipped ? 'Pemindai container tidak menemukan metadata AI, nama model, C2PA, EXIF, maupun tag tersembunyi.' : 'AI dan pemindai container tidak menemukan metadata AI, nama model, C2PA, EXIF, maupun tag tersembunyi.' }))),
        r.entries.length ? h('div.meta-entries-wrap',
          h('div.meta-entries-head',
            h('h3', { text: phase === 'cleaned' ? `Metadata yang Telah Dihapus (${r.entries.length})` : `Tag & Metadata yang Akan Dihapus (${r.entries.length})` }),
            phase === 'cleaned' ? h('span.meta-stripped-note', { text: 'Semua item berikut telah dihapus' }) : null),
          h('div.meta-entries-list', r.entries.map((e) => h('div.meta-entry' + (e.isAi ? '.is-ai' : '') + (phase === 'cleaned' ? '.is-removed' : ''),
            h('div.meta-entry-top',
              h('span.meta-entry-group', { text: e.group }),
              h('code.meta-entry-key', { text: e.key }),
              e.modelName ? h('span.meta-entry-model-tag', { text: e.modelName }) : null,
              e.isAi ? h('span.meta-entry-ai-tag', { text: 'AI Indicator' }) : null,
              h('span.meta-entry-action-tag' + (phase === 'cleaned' ? '.is-done' : e.willRemove === false ? '.is-visual' : ''),
                { text: phase === 'cleaned' ? 'Sudah Dihapus' : e.willRemove === false ? 'Analisis Visual' : 'Akan Dihapus' })),
            h('p.meta-entry-val', { text: e.value }),
            e.reason ? h('p.meta-entry-reason', { text: e.reason }) : null,
            h('span.meta-entry-loc', { text: e.location })))))
          : null);
    }
    return h('section.meta-card',
      h('div.meta-card-head', h('h2', ic('file-search'), 'Hasil Scan Metadata'), verdict()),
      body);
  }

  function draw() {
    const scroll = ctx.stage.scrollTop;
    ctx.stage.replaceChildren(h('div.meta-page',
      steps(),
      error ? alert('error', 'triangle-alert', 'Terjadi masalah:', error) : null,
      aiWarning ? alert('warn', 'triangle-alert', 'Pemindaian AI dilewati:', aiWarning + ' Metadata biner tetap dibaca & siap dibersihkan tanpa model AI.') : null,
      notice ? alert('success', 'circle-check', '', notice) : null,
      h('div.meta-grid', leftCard(), rightCard())));
    ctx.stage.scrollTop = scroll;
    side();
  }

  let sideBuilt = false;
  function side() {
    if (sideBuilt) return;
    sideBuilt = true;
    ctx.side.replaceChildren(
      section('Cek Metadata AI', 'shield-check',
        h('div.faint.small', { text: `Unggah gambar (PNG, JPG, WebP, GIF) atau video (MP4, MOV, WebM) maks. ${MAX_MB} MB. Pemindai memeriksa seluruh tag metadata (EXIF, XMP, IPTC, C2PA, nama model AI), menampilkan daftar tag yang akan dihapus, lalu membersihkannya secara lossless — piksel & kualitas tidak berubah.` })),
      section('Analisis visual AI', 'scan-eye',
        check('Periksa visual & tag dengan model AI', S.visual, (v) => { S.visual = v; S.$save(); }),
        h('div.faint.small', { text: 'Model vision terdaftar ikut membaca gambar/frame video & daftar tag. Bila model tidak tersedia, pemindaian visual dilewati dan metadata tetap dibersihkan oleh pemindai container biner.' })),
      section('Yang dideteksi', 'list-checks', h('ul.meta-side-list', DETECTS.map((t) => h('li', { text: t })))),
      section('Cap AI DETECTED', 'stamp', h('div.faint.small', { text: 'Bila ditemukan tag buatan AI, cap miring "AI DETECTED" muncul di atas gambar. Cap hilang setelah metadata dihapus.' })));
  }

  ctx.onDrop((s) => { const p = s.images[0] || s.videos[0]; if (p && phase !== 'scanning' && phase !== 'removing') selectFile(p); });
  draw();
}
