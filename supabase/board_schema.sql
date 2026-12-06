-- trading with PRKMN — Free Board Schema (Anonymous + Verified Member IDs)
-- Supabase Dashboard -> SQL Editor -> New query -> 전체 붙여넣고 Run

create extension if not exists pgcrypto with schema extensions;

create table if not exists public.board_posts (
  id bigserial primary key,
  user_id uuid references auth.users(id) on delete set null,
  author text not null check (char_length(trim(author)) between 1 and 20),
  pw_hash text not null default '',
  title text not null check (char_length(trim(title)) between 1 and 120),
  content text not null check (char_length(trim(content)) between 1 and 5000),
  created_at timestamptz not null default now()
);

create table if not exists public.board_comments (
  id bigserial primary key,
  post_id bigint not null references public.board_posts(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  author text not null check (char_length(trim(author)) between 1 and 20),
  pw_hash text not null default '',
  content text not null check (char_length(trim(content)) between 1 and 1000),
  created_at timestamptz not null default now()
);

-- Safe migrations if tables already exist
alter table public.board_posts add column if not exists user_id uuid references auth.users(id) on delete set null;
alter table public.board_posts add column if not exists images text[] not null default '{}';
alter table public.board_comments add column if not exists user_id uuid references auth.users(id) on delete set null;

-- Allow empty text content if at least one image is attached
alter table public.board_posts drop constraint if exists board_posts_content_check;
alter table public.board_posts add constraint board_posts_content_check
  check (char_length(trim(content)) between 0 and 5000);

-- Public Storage bucket for pasted board images (max 2MB, image MIME types only)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'board-images',
  'board-images',
  true,
  2097152,
  array['image/png', 'image/jpeg', 'image/webp', 'image/gif']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Public can view board images" on storage.objects;
create policy "Public can view board images"
  on storage.objects for select
  to anon, authenticated
  using (bucket_id = 'board-images');

drop policy if exists "Anyone can upload board images" on storage.objects;
create policy "Anyone can upload board images"
  on storage.objects for insert
  to anon, authenticated
  with check (
    bucket_id = 'board-images'
    and name ~ '^[0-9]+_[a-z0-9]+\.(jpg|jpeg|png|webp|gif)$'
  );

create index if not exists idx_board_posts_created on public.board_posts (created_at desc);
create index if not exists idx_board_comments_post on public.board_comments (post_id, created_at asc);

alter table public.board_posts enable row level security;
alter table public.board_comments enable row level security;

revoke all on public.board_posts from anon, authenticated;
revoke all on public.board_comments from anon, authenticated;

-- Public read-only views (exposes is_member badge & user_id for own-post check, never pw_hash)
drop view if exists public.board_posts_public;
create view public.board_posts_public as
select
  p.id,
  p.user_id,
  (p.user_id is not null) as is_member,
  p.author,
  p.title,
  p.content,
  p.images,
  p.created_at,
  (select count(*)::int from public.board_comments c where c.post_id = p.id) as comment_count
from public.board_posts p;

drop view if exists public.board_comments_public;
create view public.board_comments_public as
select
  c.id,
  c.post_id,
  c.user_id,
  (c.user_id is not null) as is_member,
  c.author,
  c.content,
  c.created_at
from public.board_comments c;

grant usage on schema public to anon, authenticated;
grant select on public.board_posts_public to anon, authenticated;
grant select on public.board_comments_public to anon, authenticated;

-- Create post: if logged in, server forces author = user's ID and sets user_id = auth.uid()
drop function if exists public.create_board_post(text, text, text, text);
create or replace function public.create_board_post(
  p_author text,
  p_password text,
  p_title text,
  p_content text,
  p_images text[] default '{}'
) returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  new_id bigint;
  uid uuid := auth.uid();
  final_author text;
  final_hash text;
  clean_imgs text[] := coalesce(p_images, '{}');
begin
  if char_length(trim(coalesce(p_title, ''))) < 1 then
    raise exception '제목을 입력해주세요.';
  end if;
  if char_length(trim(coalesce(p_content, ''))) < 1 and coalesce(array_length(clean_imgs, 1), 0) = 0 then
    raise exception '내용 또는 이미지를 입력해주세요.';
  end if;
  if coalesce(array_length(clean_imgs, 1), 0) > 5 then
    raise exception '이미지는 최대 5장까지 첨부할 수 있습니다.';
  end if;
  if exists (
    select 1
    from unnest(clean_imgs) as u
    where u !~ '^https://vxxbsauhveuplvvwczof\.supabase\.co/storage/v1/object/public/board-images/[0-9]+_[a-z0-9]+\.(jpg|jpeg|png|webp|gif)$'
  ) then
    raise exception '허용되지 않은 이미지 경로입니다.';
  end if;

  if uid is not null then
    final_author := left(split_part(coalesce(auth.jwt()->>'email', ''), '@', 1), 20);
    if char_length(trim(final_author)) < 1 then
      final_author := left(trim(coalesce(p_author, 'member')), 20);
    end if;
    final_hash := '';
  else
    if char_length(trim(coalesce(p_author, ''))) < 1 then
      raise exception '닉네임을 입력해주세요.';
    end if;
    if char_length(coalesce(p_password, '')) < 4 then
      raise exception '비밀번호는 4자 이상 입력해주세요.';
    end if;
    final_author := left(trim(p_author), 20);
    final_hash := extensions.crypt(p_password, extensions.gen_salt('bf', 10));
  end if;

  insert into public.board_posts (user_id, author, pw_hash, title, content, images)
  values (
    uid,
    final_author,
    final_hash,
    left(trim(p_title), 120),
    left(trim(coalesce(p_content, '')), 5000),
    clean_imgs
  )
  returning id into new_id;

  return new_id;
end;
$$;

-- Update post: member can edit own post without password; anonymous needs matching password
create or replace function public.update_board_post(
  p_id bigint,
  p_password text default '',
  p_title text default '',
  p_content text default '',
  p_images text[] default '{}'
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  updated_count int;
  uid uuid := auth.uid();
  clean_imgs text[] := coalesce(p_images, '{}');
begin
  if char_length(trim(coalesce(p_title, ''))) < 1 then
    raise exception '제목을 입력해주세요.';
  end if;
  if char_length(trim(coalesce(p_content, ''))) < 1 and coalesce(array_length(clean_imgs, 1), 0) = 0 then
    raise exception '내용 또는 이미지를 입력해주세요.';
  end if;
  if coalesce(array_length(clean_imgs, 1), 0) > 5 then
    raise exception '이미지는 최대 5장까지 첨부할 수 있습니다.';
  end if;
  if exists (
    select 1
    from unnest(clean_imgs) as u
    where u !~ '^https://vxxbsauhveuplvvwczof\.supabase\.co/storage/v1/object/public/board-images/[0-9]+_[a-z0-9]+\.(jpg|jpeg|png|webp|gif)$'
  ) then
    raise exception '허용되지 않은 이미지 경로입니다.';
  end if;

  update public.board_posts
  set
    title = left(trim(p_title), 120),
    content = left(trim(coalesce(p_content, '')), 5000),
    images = clean_imgs
  where id = p_id
    and (
      (uid is not null and user_id = uid)
      or (
        user_id is null
        and pw_hash <> ''
        and (
          (pw_hash like '$2%' and pw_hash = extensions.crypt(coalesce(p_password, ''), pw_hash))
          or pw_hash = encode(sha256(convert_to(coalesce(p_password, ''), 'utf8')), 'hex')
        )
      )
    );

  get diagnostics updated_count = row_count;
  return updated_count > 0;
end;
$$;

-- Delete post: member can delete own post without password; anonymous needs matching password
create or replace function public.delete_board_post(
  p_id bigint,
  p_password text default ''
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  deleted_count int;
  uid uuid := auth.uid();
begin
  delete from public.board_posts
  where id = p_id
    and (
      (uid is not null and user_id = uid)
      or (
        user_id is null
        and pw_hash <> ''
        and (
          (pw_hash like '$2%' and pw_hash = extensions.crypt(coalesce(p_password, ''), pw_hash))
          or pw_hash = encode(sha256(convert_to(coalesce(p_password, ''), 'utf8')), 'hex')
        )
      )
    );
  get diagnostics deleted_count = row_count;
  return deleted_count > 0;
end;
$$;

-- Create comment: if logged in, server forces author = user's ID and sets user_id = auth.uid()
create or replace function public.create_board_comment(
  p_post_id bigint,
  p_author text,
  p_password text,
  p_content text
) returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  new_id bigint;
  uid uuid := auth.uid();
  final_author text;
  final_hash text;
begin
  if char_length(trim(coalesce(p_content, ''))) < 1 then
    raise exception '댓글 내용을 입력해주세요.';
  end if;

  if uid is not null then
    final_author := left(split_part(coalesce(auth.jwt()->>'email', ''), '@', 1), 20);
    if char_length(trim(final_author)) < 1 then
      final_author := left(trim(coalesce(p_author, 'member')), 20);
    end if;
    final_hash := '';
  else
    if char_length(trim(coalesce(p_author, ''))) < 1 then
      raise exception '닉네임을 입력해주세요.';
    end if;
    if char_length(coalesce(p_password, '')) < 4 then
      raise exception '비밀번호는 4자 이상 입력해주세요.';
    end if;
    final_author := left(trim(p_author), 20);
    final_hash := extensions.crypt(p_password, extensions.gen_salt('bf', 10));
  end if;

  insert into public.board_comments (post_id, user_id, author, pw_hash, content)
  values (
    p_post_id,
    uid,
    final_author,
    final_hash,
    left(trim(p_content), 1000)
  )
  returning id into new_id;

  return new_id;
end;
$$;

-- Delete comment: member can delete own comment without password; anonymous needs matching password
create or replace function public.delete_board_comment(
  p_id bigint,
  p_password text default ''
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  deleted_count int;
  uid uuid := auth.uid();
begin
  delete from public.board_comments
  where id = p_id
    and (
      (uid is not null and user_id = uid)
      or (
        user_id is null
        and pw_hash <> ''
        and (
          (pw_hash like '$2%' and pw_hash = extensions.crypt(coalesce(p_password, ''), pw_hash))
          or pw_hash = encode(sha256(convert_to(coalesce(p_password, ''), 'utf8')), 'hex')
        )
      )
    );
  get diagnostics deleted_count = row_count;
  return deleted_count > 0;
end;
$$;

grant execute on function public.create_board_post(text, text, text, text, text[]) to anon, authenticated;
grant execute on function public.update_board_post(bigint, text, text, text, text[]) to anon, authenticated;
grant execute on function public.delete_board_post(bigint, text) to anon, authenticated;
grant execute on function public.create_board_comment(bigint, text, text, text) to anon, authenticated;
grant execute on function public.delete_board_comment(bigint, text) to anon, authenticated;

-- Account withdrawal: requires deleting all authored board posts first
create or replace function public.delete_my_account()
returns boolean
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  uid uuid := auth.uid();
  post_cnt int;
begin
  if uid is null then
    raise exception '로그인이 필요합니다.';
  end if;

  select count(*)::int into post_cnt
  from public.board_posts
  where user_id = uid;

  if post_cnt > 0 then
    raise exception '작성한 게시글 %개를 모두 삭제한 뒤 탈퇴할 수 있습니다.', post_cnt;
  end if;

  delete from auth.users where id = uid;
  return true;
end;
$$;

grant execute on function public.delete_my_account() to authenticated;

notify pgrst, 'reload schema';
