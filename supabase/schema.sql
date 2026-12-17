-- =========================================================================
-- Supabase Schema untuk Cloud Auto-Fill Monev (Pengguna PWA / Web)
-- Jalankan SQL ini satu kali di Supabase Dashboard -> SQL Editor
-- =========================================================================

create table if not exists public.cloud_autofill_subscriptions (
  portal_user_id text primary key,
  participant_name text not null default 'Peserta',
  encrypted_token text not null,
  encrypted_refresh_cookie text,
  telegram_chat_id text,
  work_days integer[] not null default '{1,2,3,4,5}',
  timezone text not null default 'WIB',
  auto_fill_time text not null default '23:00',
  holiday_override_date text,
  log_templates jsonb not null default '[]'::jsonb,
  last_template_index integer not null default -1,
  ai_paraphrase_enabled boolean not null default false,
  encrypted_gemini_key text,
  enabled boolean not null default true,
  last_status text,
  last_run_date text,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Migrasi aman jika tabel sudah dibuat sebelumnya
alter table public.cloud_autofill_subscriptions
  add column if not exists encrypted_refresh_cookie text;
alter table public.cloud_autofill_subscriptions
  add column if not exists auto_fill_time text not null default '23:00';
alter table public.cloud_autofill_subscriptions
  add column if not exists log_templates jsonb not null default '[]'::jsonb;
alter table public.cloud_autofill_subscriptions
  add column if not exists last_template_index integer not null default -1;
alter table public.cloud_autofill_subscriptions
  add column if not exists ai_paraphrase_enabled boolean not null default false;
alter table public.cloud_autofill_subscriptions
  add column if not exists encrypted_gemini_key text;

-- Index parsial agar Cron 23:00 WIB hanya memindai peserta yang aktif
create index if not exists idx_cloud_autofill_enabled
  on public.cloud_autofill_subscriptions (portal_user_id)
  where enabled = true;

-- Trigger pembaruan kolom updated_at otomatis (search_path dikunci demi keamanan)
create or replace function public.set_cloud_autofill_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_cloud_autofill_updated_at on public.cloud_autofill_subscriptions;
create trigger trg_cloud_autofill_updated_at
  before update on public.cloud_autofill_subscriptions
  for each row
  execute function public.set_cloud_autofill_updated_at();

-- Aktifkan RLS & blokir seluruh akses langsung dari browser (anon / authenticated).
-- Tabel ini hanya diakses secara aman oleh Vercel Serverless Function di sisi server.
alter table public.cloud_autofill_subscriptions enable row level security;

revoke all on table public.cloud_autofill_subscriptions from anon, authenticated;
grant all on table public.cloud_autofill_subscriptions to service_role;
