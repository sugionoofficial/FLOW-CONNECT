// Jalankan: node --test supabase/functions/prompt-chat/chat-call.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chatCall, cleanReply, cloudflareAccountMissing, cloudflareRunUrl, fallbackChain, isCloudflareBase, isNonChatModel, nativeReply } from './chat-call.mjs'
import { providerError } from './provider-errors.mjs'

const CF = 'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/v1'
const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body })
const msgs = [{ role: 'user', content: [{ type: 'text', text: 'apa ini?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }]

test('Cloudflare: base URL, Account ID, endpoint native', () => {
  assert.equal(isCloudflareBase(CF), true)
  assert.equal(isCloudflareBase('https://openrouter.ai/api/v1'), false)
  assert.equal(cloudflareAccountMissing(CF), false)
  assert.equal(cloudflareAccountMissing('https://api.cloudflare.com/client/v4/accounts//ai/v1'), true)
  assert.equal(cloudflareAccountMissing('https://openrouter.ai/api/v1'), false)
  assert.equal(cloudflareRunUrl(CF, '@cf/meta/llama-4-scout-17b-16e-instruct'),
    'https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/run/@cf/meta/llama-4-scout-17b-16e-instruct')
  assert.equal(cloudflareRunUrl(CF, '../../tokens'), null)
  assert.equal(cloudflareRunUrl(CF, '@cf/../x'), null)
  assert.equal(cloudflareRunUrl('https://openrouter.ai/api/v1', '@cf/meta/x'), null)
})

test('jawaban: buang blok <think>, gabung bagian teks, format native', () => {
  assert.equal(cleanReply('<think>hmm</think>\nPrompt: kucing'), 'Prompt: kucing')
  assert.equal(cleanReply('penalaran panjang</think>{"action":"wait"}'), '{"action":"wait"}')
  assert.equal(cleanReply([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'ab')
  assert.equal(cleanReply(null), '')
  assert.deepEqual(nativeReply({ result: { response: ' halo ', usage: { prompt_tokens: 3, completion_tokens: 1 } } }), { reply: 'halo', usage: { prompt_tokens: 3, completion_tokens: 1 } })
  assert.equal(nativeReply({ result: { choices: [{ message: { content: 'ok' } }] } }).reply, 'ok')
  assert.equal(nativeReply({ result: { response: { action: 'done' } } }).reply, '{"action":"done"}')
  assert.equal(nativeReply(null).reply, '')
})

test('chatCall: OpenAI-compatible sukses langsung (tanpa endpoint native)', async () => {
  const calls = []
  const r = await chatCall({
    fetchFn: async (url, o) => { calls.push({ url, body: JSON.parse(o.body), auth: o.headers.Authorization }); return reply(200, { choices: [{ message: { content: 'Halo' } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }) },
    base: CF, secret: 'tok', payload: { model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', messages: [{ role: 'user', content: 'hai' }], max_tokens: 100, stream: false },
  })
  assert.equal(r.ok, true)
  assert.equal(r.reply, 'Halo')
  assert.equal(r.via, 'openai')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${CF}/chat/completions`)
  assert.equal(calls[0].auth, 'Bearer tok')
})

test('chatCall: Cloudflare menolak format OpenAI → coba endpoint native /ai/run', async () => {
  const urls = []
  const r = await chatCall({
    fetchFn: async (url, o) => {
      urls.push(url)
      if (url.endsWith('/chat/completions')) return reply(400, { success: false, errors: [{ message: 'Type mismatch of image_url' }] })
      const b = JSON.parse(o.body)
      assert.equal(b.max_tokens, 400)
      assert.equal(b.temperature, 0)
      assert.deepEqual(b.messages, msgs)
      return reply(200, { success: true, result: { response: '{"action":"done"}', usage: { prompt_tokens: 9, completion_tokens: 4 } } })
    },
    base: CF, secret: 'tok', payload: { model: '@cf/meta/llama-4-scout-17b-16e-instruct', messages: msgs, max_tokens: 400, temperature: 0, stream: false },
  })
  assert.equal(r.ok, true)
  assert.equal(r.via, 'native')
  assert.equal(r.reply, '{"action":"done"}')
  assert.deepEqual(r.usage, { prompt_tokens: 9, completion_tokens: 4 })
  assert.equal(urls[1], CF.replace(/\/v1$/, '/run/@cf/meta/llama-4-scout-17b-16e-instruct'))
})

test('chatCall: token salah / kuota habis tidak diulang ke endpoint native', async () => {
  for (const [status, msg, code] of [[401, 'Authentication error', 'PROVIDER_AUTH'], [429, 'you have used up your daily free allocation of 10,000 neurons', 'PROVIDER_DAILY_LIMIT']]) {
    let n = 0
    const r = await chatCall({ fetchFn: async () => { n++; return reply(status, { success: false, errors: [{ message: msg }] }) }, base: CF, secret: 't', payload: { model: '@cf/x/y', messages: [] } })
    assert.equal(n, 1)
    assert.equal(r.ok, false)
    assert.equal(providerError(r.status, r.errText), code)
  }
})

test('chatCall: provider lain tidak pernah memanggil endpoint native; Account ID kosong tidak memanggil apa pun', async () => {
  let n = 0
  const r = await chatCall({ fetchFn: async () => { n++; return reply(400, { error: { message: 'bad' } }) }, base: 'https://openrouter.ai/api/v1', secret: 't', payload: { model: 'a/b', messages: [] } })
  assert.equal(n, 1)
  assert.equal(r.errText, 'HTTP 400: bad')
  const m = await chatCall({ fetchFn: async () => { n++; return reply(200, {}) }, base: 'https://api.cloudflare.com/client/v4/accounts//ai/v1', secret: 't', payload: { model: '@cf/a/b', messages: [] } })
  assert.equal(n, 1)
  assert.equal(providerError(m.status, m.errText), 'NO_API_KEY')
})

test('chatCall: jawaban kosong / hanya penalaran → AI_EMPTY_REPLY bila native juga kosong', async () => {
  const r = await chatCall({
    fetchFn: async (url) => url.endsWith('/chat/completions') ? reply(200, { choices: [{ message: { content: '<think>…</think>' } }] }) : reply(200, { success: true, result: { response: '' } }),
    base: CF, secret: 't', payload: { model: '@cf/zai-org/glm-4.7-flash', messages: [] },
  })
  assert.equal(r.ok, false)
  assert.equal(providerError(r.status, r.errText), 'AI_EMPTY_REPLY')
})

test('galat Cloudflare: model tidak ada', () => {
  assert.equal(providerError(400, 'HTTP 400: No such model @cf/foo/bar or task'), 'MODEL_UNAVAILABLE')
  assert.equal(providerError(400, 'HTTP 400: 4006: you have used up your daily free allocation of 10,000 neurons'), 'PROVIDER_DAILY_LIMIT')
})

test('model bukan chat (Clef/Clairic/Llama Guard/LoRA) disaring', () => {
  for (const id of ['@cf/cloudflare/clef', '@cf/cloudflare/clef-flash', '@cf/cloudflare/clef-omni', '@cf/cloudflare/clairic', '@cf/cloudflare/clairic-flash', '@cf/meta/llama-guard-3-8b', '@cf/mistral/mistral-7b-instruct-v0.2-lora']) {
    assert.equal(isNonChatModel(id), true, id)
  }
  for (const id of ['@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/google/gemma-4-26b-a4b-it', '@cf/openai/gpt-oss-120b', 'openrouter/free', 'google/gemma-4-31b-it:free']) {
    assert.equal(isNonChatModel(id), false, id)
  }
})

test('urutan cadangan: pilihan pengguna → bawaan → lainnya; gambar hanya ke model penglihatan', () => {
  const P = { kind: 'openai_compat' }
  const m = (id, model_id, extra = {}) => ({ id, model_id, provider: P, config: {}, ...extra })
  const all = [
    m('d', 'def/model', { is_default: true }),
    m('s', '@cf/meta/llama-4-scout-17b-16e-instruct', { config: { vision: 1 } }),
    m('g', '@cf/google/gemma-4-26b-a4b-it', { config: { vision: '1' } }),
    m('c', '@cf/cloudflare/clef-flash', { config: { vision: 1 } }),
    m('t', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
  ]
  assert.deepEqual(fallbackChain(all, 't', false).map((x) => x.id), ['t', 'd', 's'])
  assert.deepEqual(fallbackChain(all, 't', true).map((x) => x.id), ['t', 's', 'g'])
  // model pilihan tidak aktif lagi / model keputusan Clef → tetap jalan dengan cadangan
  assert.deepEqual(fallbackChain(all, 'tidak-ada', false).map((x) => x.id), ['d', 's', 'g'])
  assert.deepEqual(fallbackChain(all, 'c', true).map((x) => x.id), ['s', 'g'])
  assert.deepEqual(fallbackChain([], 'x', false), [])
  assert.deepEqual(fallbackChain([m('a', 'a', { provider: { kind: 'anthropic' } })], '', false), [])
})

test('chatCall: batas waktu berlaku untuk kedua endpoint Cloudflare bersama-sama', async () => {
  let n = 0
  const r = await chatCall({
    fetchFn: async () => { n++; await new Promise((ok) => setTimeout(ok, 30)); return reply(500, { errors: [{ message: 'lambat' }] }) },
    base: CF, secret: 't', payload: { model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', messages: [] }, timeoutMs: 2_000,
  })
  assert.equal(r.ok, false)
  assert.equal(n, 1) // sisa waktu < 3 dtk → endpoint native tidak dicoba
})
