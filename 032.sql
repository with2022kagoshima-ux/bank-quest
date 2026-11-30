create table if not exists public.sns_posts (
  id uuid primary key default gen_random_uuid(),
  dest text not null,
  title text,
  caption text,
  privacy text,
  url text,
  ext_id text,
  status text not null default 'success',
  live_id text,
  created_by text,
  created_at timestamptz not null default now()
);
create index if not exists sns_posts_created on public.sns_posts (created_at desc);
alter table public.sns_posts enable row level security;
drop policy if exists sns_posts_all on public.sns_posts;
create policy sns_posts_all on public.sns_posts for all to authenticated using (true) with check (true);
