-- FLOW CONNECT — matikan model Workers AI yang bukan model chat.
-- "Ambil model" Cloudflare sempat menampilkan semua model "Text Generation", termasuk:
--   • Clef / Clairic  — model keputusan (butuh input {model, state, questions}, bukan pesan chat)
--   • Llama Guard     — model moderasi (hanya menjawab safe/unsafe)
--   • *-lora          — butuh adaptor LoRA milik sendiri
-- Bila dipilih di Asisten Prompt, semua Alat Kreatif & Skill AI ikut gagal
-- ("AiError: Bad input: required properties … 'model,state,questions'").
-- Edge function prompt-chat kini juga melewati model ini dan memakai model cadangan.
update public.ai_models
set enabled = false, is_default = false,
    price_note = left(coalesce(price_note || ' · ', '') || 'Dimatikan: bukan model chat', 120)
where category = 'chat'
  and enabled
  and model_id ~* '((^|/)(clef|clairic)(-[a-z0-9.-]+)?$|llama-guard|-lora$)';
