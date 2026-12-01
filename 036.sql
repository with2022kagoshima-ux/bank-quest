-- Instagram reels: temporary video storage (deleted after posting)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('sns-tmp','sns-tmp',false,52428800, array['video/mp4','video/quicktime'])
on conflict (id) do update set file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
drop policy if exists sns_tmp_obj on storage.objects;
create policy sns_tmp_obj on storage.objects for all to authenticated using (bucket_id='sns-tmp') with check (bucket_id='sns-tmp');
