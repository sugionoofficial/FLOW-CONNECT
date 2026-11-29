-- FLOW CONNECT — Provider Cloudflare Workers AI (OpenAI-compatible).
-- Base URL: https://api.cloudflare.com/client/v4/accounts/<Account ID>/ai/v1
-- Baris ini dibuat NONAKTIF dengan Account ID kosong. Admin menghubungkannya di
-- situs → Admin → Provider & Model → kartu "Cloudflare Workers AI" → Hubungkan
-- (isi Account ID + API Token templat "Workers AI"; token disimpan di Supabase Vault).
-- Setelah terhubung, model di bawah langsung dipakai Asisten Prompt, skill
-- "Rekayasa balik prompt" (gambar), Alat Kreatif (Lab) dan AI pembaca halaman.

insert into public.ai_providers (id, name, kind, base_url, enabled, notes) values
  ('cloudflare', 'Cloudflare Workers AI', 'openai_compat',
   'https://api.cloudflare.com/client/v4/accounts//ai/v1', false,
   'Workers AI — gratis 10.000 neuron/hari, lalu bayar sesuai pemakaian (paket Workers Paid). Hubungkan dengan Account ID + API Token.')
on conflict (id) do nothing;

-- Model chat bawaan (harga = setelah kuota gratis harian habis, USD per 1 juta token).
insert into public.ai_models (provider_id, model_id, label, category, enabled, is_default, sort, price_note, config) values
  ('cloudflare', '@cf/meta/llama-4-scout-17b-16e-instruct', 'Llama 4 Scout 17B', 'chat', true, false, 10,
   'Gratis 10.000 neuron/hari · lalu $0.27 / $0.85 per 1 jt token',
   '{"vision": 1, "input_per_m": 0.27, "output_per_m": 0.85, "output_modalities": ["text"]}'::jsonb),
  ('cloudflare', '@cf/google/gemma-4-26b-a4b-it', 'Gemma 4 26B', 'chat', true, false, 20,
   'Gratis 10.000 neuron/hari · lalu $0.10 / $0.30 per 1 jt token',
   '{"vision": 1, "input_per_m": 0.10, "output_per_m": 0.30, "output_modalities": ["text"]}'::jsonb),
  ('cloudflare', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'Llama 3.3 70B Fast', 'chat', true, false, 30,
   'Gratis 10.000 neuron/hari · lalu $0.293 / $2.253 per 1 jt token',
   '{"input_per_m": 0.293, "output_per_m": 2.253, "output_modalities": ["text"]}'::jsonb),
  ('cloudflare', '@cf/zai-org/glm-4.7-flash', 'GLM 4.7 Flash', 'chat', true, false, 40,
   'Gratis 10.000 neuron/hari · lalu $0.0605 / $0.40 per 1 jt token',
   '{"input_per_m": 0.0605, "output_per_m": 0.40, "output_modalities": ["text"]}'::jsonb)
on conflict (provider_id, model_id, category) do nothing;

-- "ready" di aplikasi: kunci tersimpan DAN (untuk Cloudflare) Account ID sudah diisi.
create or replace function public.ai_catalog()
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', m.id, 'provider', p.id, 'provider_name', p.name, 'model', m.model_id, 'label', m.label,
    'category', m.category, 'is_default', m.is_default, 'price_note', m.price_note,
    'ready', p.key_secret_id is not null and p.base_url !~ '^https://api\.cloudflare\.com/client/v4/accounts//',
    'vision', coalesce(m.config->>'vision', 'false') in ('true', '1')
  ) order by m.category, m.sort, m.label), '[]'::jsonb)
  from public.ai_models m join public.ai_providers p on p.id = m.provider_id
  where m.enabled and p.enabled;
$$;
grant execute on function public.ai_catalog() to anon, authenticated;
