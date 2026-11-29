// Panggilan chat ke provider OpenAI-compatible, plus jalur khusus Cloudflare Workers AI.
// Modul murni (tanpa Deno API) supaya bisa diuji dengan `node --test`.

const CF_BASE_RE = /^(https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/)([^/]*)(\/ai)\/v1$/

/** Base URL Cloudflare Workers AI (…/accounts/<akun>/ai/v1)? */
export function isCloudflareBase(base) {
  return CF_BASE_RE.test(String(base ?? ''))
}

/** Cloudflare tanpa Account ID yang valid (baris bawaan sebelum admin mengisinya). */
export function cloudflareAccountMissing(base) {
  const m = String(base ?? '').match(CF_BASE_RE)
  return !!m && !/^[A-Za-z0-9]{16,64}$/.test(m[2])
}

/** Endpoint native Workers AI: …/accounts/<akun>/ai/run/<model> (model mis. @cf/meta/llama-4-scout-17b-16e-instruct). */
export function cloudflareRunUrl(base, model) {
  const m = String(base ?? '').match(CF_BASE_RE)
  if (!m || cloudflareAccountMissing(base)) return null
  const id = String(model ?? '')
  if (!/^@[a-z0-9-]+\/[A-Za-z0-9._\-/]+$/.test(id) || id.includes('..')) return null
  return `${m[1]}${m[2]}${m[3]}/run/${id}`
}

/** Buang blok penalaran <think>…</think> yang ikut tertulis di jawaban sebagian model. */
export function cleanReply(text) {
  let s = typeof text === 'string' ? text : Array.isArray(text)
    ? text.map((p) => (typeof p === 'string' ? p : p?.type === 'text' ? String(p.text ?? '') : '')).join('')
    : text == null ? '' : String(text)
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, '')
  // blok penalaran tanpa pembuka (template chat sudah membuka <think>)
  if (/<\/think>/i.test(s)) s = s.slice(s.toLowerCase().lastIndexOf('</think>') + 8)
  return s.trim()
}

/** Jawaban endpoint native Workers AI → { reply, usage }. */
export function nativeReply(out) {
  const r = out?.result
  if (!r) return { reply: '', usage: {} }
  let reply = ''
  if (typeof r.response === 'string') reply = r.response
  else if (r.response != null && typeof r.response === 'object') reply = JSON.stringify(r.response)
  else if (r.choices?.[0]) reply = r.choices[0].message?.content ?? r.choices[0].text ?? ''
  else if (typeof r.output_text === 'string') reply = r.output_text
  return { reply: cleanReply(reply), usage: r.usage ?? {} }
}

const errMessage = (out) => String(out?.error?.message ?? out?.message ?? out?.errors?.[0]?.message ?? (typeof out?.error === 'string' ? out.error : '')).slice(0, 300)

/**
 * Kirim chat. Untuk Cloudflare: coba endpoint OpenAI-compatible dulu, lalu endpoint native /ai/run
 * bila model menolak format OpenAI (mis. gambar) atau jawabannya kosong. Galat kunci (401/403) dan
 * kuota (429) tidak diulang. timeoutMs = batas waktu SELURUH panggilan (kedua endpoint bersama-sama).
 * @returns {Promise<{ok:boolean, reply:string, usage:object, status:number, errText:string|null, via:'openai'|'native'}>}
 */
export async function chatCall({ fetchFn = fetch, base, secret, payload, headers = {}, timeoutMs = 90_000 }) {
  const cf = isCloudflareBase(base)
  if (cf && cloudflareAccountMissing(base)) {
    return { ok: false, reply: '', usage: {}, status: 503, errText: 'CLOUDFLARE_ACCOUNT_MISSING', via: 'openai' }
  }
  const until = Date.now() + timeoutMs
  const remaining = () => until - Date.now()
  let first
  try {
    const res = await fetchFn(`${base}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const out = await res.json().catch(() => null)
    if (res.ok && out?.choices?.[0]) {
      const reply = cleanReply(out.choices[0].message?.content)
      first = { ok: !!reply, reply, usage: out.usage ?? {}, status: res.status, errText: reply ? null : 'EMPTY_REPLY', via: 'openai' }
    } else {
      first = { ok: false, reply: '', usage: {}, status: res.status, errText: `HTTP ${res.status}: ${errMessage(out)}`, via: 'openai' }
    }
  } catch (e) {
    first = { ok: false, reply: '', usage: {}, status: 0, errText: `NETWORK: ${e?.message ?? e}`.slice(0, 300), via: 'openai' }
  }
  if (first.ok || !cf || [401, 403, 429].includes(first.status) || first.status === 0) return first
  const url = cloudflareRunUrl(base, payload.model)
  if (!url || remaining() < 3_000) return first
  try {
    const body = { messages: payload.messages, max_tokens: payload.max_tokens }
    if (payload.temperature != null) body.temperature = payload.temperature
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1, remaining())),
    })
    const out = await res.json().catch(() => null)
    if (res.ok && out?.success !== false && out?.result) {
      const { reply, usage } = nativeReply(out)
      if (reply) return { ok: true, reply, usage, status: res.status, errText: null, via: 'native' }
      return first
    }
    // galat native lebih jelas untuk kunci/kuota; selain itu pertahankan galat pertama
    if ([401, 403, 429].includes(res.status)) return { ok: false, reply: '', usage: {}, status: res.status, errText: `HTTP ${res.status}: ${errMessage(out)}`, via: 'native' }
    return first
  } catch {
    return first
  }
}

/**
 * Model Workers AI yang BUKAN model chat walau berkategori "Text Generation":
 * Clef/Clairic (model keputusan — butuh state + schema), Llama Guard (moderasi),
 * varian *-lora (butuh adaptor LoRA). Disembunyikan dari "Ambil model".
 */
export function isNonChatModel(id) {
  return /(^|\/)(clef|clairic)(-[a-z0-9.-]+)?$|llama-guard|-lora$/i.test(String(id ?? ''))
}

const truthyFlag = (v) => v === true || v === 'true' || v === 1 || v === '1'

/**
 * Urutan model yang dicoba untuk satu permintaan chat: pilihan pengguna → bawaan admin → model lain
 * (bila ada gambar: hanya model yang bisa membaca gambar). Model yang tidak aktif / tidak ada tidak
 * lagi menggagalkan permintaan — langsung memakai cadangan.
 * @param {any[]} all  model aktif, sudah urut (is_default desc, sort)
 */
export function fallbackChain(all, wantedId, hasImage, max = 3) {
  const list = (Array.isArray(all) ? all : []).filter((m) => m && m.provider?.kind === 'openai_compat' && !isNonChatModel(m.model_id))
  const vis = (m) => truthyFlag(m?.config?.vision)
  const wanted = list.find((m) => m.id === wantedId)
  const def = list.find((m) => m.is_default)
  const rest = list.filter((m) => !hasImage || vis(m))
  // pilihan pengguna selalu dicoba dulu (walau tanpa label "gambar") — admin bisa saja belum menandainya
  return [wanted, def && (!hasImage || vis(def)) ? def : null, ...rest]
    .filter((m, i, a) => m && a.indexOf(m) === i)
    .slice(0, max)
}
