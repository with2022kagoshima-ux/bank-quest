-- SNS投稿の予約（Instagram / TikTok はサーバーが時間に投稿する）
create table if not exists public.sns_scheduled (
  id uuid primary key default gen_random_uuid(),
  dest text not null,
  run_at timestamptz not null,
  video_path text not null,
  thumb_path text,
  thumb_ms integer,
  title text,
  caption text not null default '',
  opts jsonb not null default '{}'::jsonb,
  live_id text,
  status text not null default 'pending',
  ext_id text,
  result text,
  post_url text,
  created_by text,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  done_at timestamptz
);
create index if not exists sns_scheduled_due on public.sns_scheduled (status, run_at);
alter table public.sns_scheduled enable row level security;
drop policy if exists sns_scheduled_all on public.sns_scheduled;
create policy sns_scheduled_all on public.sns_scheduled for all to authenticated using (true) with check (true);
update storage.buckets set allowed_mime_types = array['video/mp4','video/quicktime','image/jpeg','image/png'] where id = 'sns-tmp';
