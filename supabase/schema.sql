-- ============================================================
-- 像素墙 · Supabase 建表脚本
-- 用法：Supabase 后台左侧 SQL Editor → 整段粘贴 → Run。
-- 可以重复运行，不会清掉已有的画。
-- 所有表都以 pixel_ 开头，和同一个项目里的其他网站互不干扰。
-- ============================================================

-- 画布：整块 256×256，每格 1 字节，存调色板序号（0–31）。
create table if not exists public.pixel_board (
  id         int primary key check (id = 1),
  width      int not null default 256,
  height     int not null default 256,
  data       bytea not null,
  last_id    bigint not null default 0,      -- 最后一次放置记录的 id
  updated_at timestamptz not null default now()
);

insert into public.pixel_board (id, data)
values (1, decode(repeat('00', 256 * 256), 'hex'))
on conflict (id) do nothing;

-- 每一次放置的记录（用于实时推送、“这一格是谁画的”）
create table if not exists public.pixel_log (
  id        bigint generated always as identity primary key,
  x         smallint not null,
  y         smallint not null,
  color     smallint not null,
  user_id   uuid not null,
  nickname  text,
  placed_at timestamptz not null default now()
);
create index if not exists pixel_log_xy on public.pixel_log (x, y, id desc);

-- 每个人上一次放置的时间，用来做冷却
create table if not exists public.pixel_cooldowns (
  user_id uuid primary key,
  last_at timestamptz not null
);

-- ---------- 权限：默认什么都不许，再逐项放开 ----------
alter table public.pixel_board     enable row level security;
alter table public.pixel_log       enable row level security;
alter table public.pixel_cooldowns enable row level security;

revoke all on public.pixel_board, public.pixel_log, public.pixel_cooldowns from anon, authenticated;

-- 放置记录：所有人只读（实时推送靠它）
grant select on public.pixel_log to anon, authenticated;
drop policy if exists "pixel_log 所有人可读" on public.pixel_log;
create policy "pixel_log 所有人可读" on public.pixel_log
  for select to anon, authenticated using (true);

-- 画布表和冷却表不开放直接访问，只能通过下面两个函数。

-- ---------- 读整块画布 ----------
create or replace function public.pixel_get_board()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'width',    b.width,
    'height',   b.height,
    'data',     encode(b.data, 'base64'),
    'last_id',  b.last_id,
    'cooldown_ms', 20000,
    'wait_ms',  coalesce((
      select greatest(0, ceil(extract(epoch from (c.last_at + interval '20 seconds' - now())) * 1000))::int
      from public.pixel_cooldowns c
      where c.user_id = auth.uid()
    ), 0)
  )
  from public.pixel_board b
  where b.id = 1;
$$;

-- ---------- 放一格 ----------
create or replace function public.pixel_place(px int, py int, pcolor int, pname text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  uid    uuid := auth.uid();
  cd     constant interval := interval '20 seconds';
  bw     int;
  bh     int;
  got    timestamptz;
  wait_until timestamptz;
  new_id bigint;
  nm     text := nullif(btrim(coalesce(pname, '')), '');
begin
  if uid is null then
    raise exception '没有拿到身份，请刷新页面' using errcode = '28000';
  end if;

  -- 先锁住画布，所有放置排队进行，保证画布和记录顺序一致
  select width, height into bw, bh from public.pixel_board where id = 1 for update;

  if px < 0 or py < 0 or px >= bw or py >= bh then
    raise exception '坐标超出画布' using errcode = '22023';
  end if;
  if pcolor < 0 or pcolor > 31 then
    raise exception '颜色不在调色板里' using errcode = '22023';
  end if;
  if nm is not null then
    nm := left(nm, 16);
  end if;

  -- 冷却：只有距离上次超过 20 秒才会更新成功
  insert into public.pixel_cooldowns as c (user_id, last_at)
  values (uid, now())
  on conflict (user_id) do update set last_at = now()
    where c.last_at <= now() - cd
  returning last_at into got;

  if got is null then
    select last_at + cd into wait_until from public.pixel_cooldowns where user_id = uid;
    return jsonb_build_object(
      'ok', false,
      'wait_ms', greatest(0, ceil(extract(epoch from (wait_until - now())) * 1000))::int
    );
  end if;

  insert into public.pixel_log (x, y, color, user_id, nickname)
  values (px, py, pcolor, uid, nm)
  returning id into new_id;

  update public.pixel_board
     set data = set_byte(data, py * width + px, pcolor),
         last_id = new_id,
         updated_at = now()
   where id = 1;

  return jsonb_build_object('ok', true, 'id', new_id, 'wait_ms', 20000);
end;
$$;

revoke all on function public.pixel_get_board() from public, anon, authenticated;
revoke all on function public.pixel_place(int, int, int, text) from public, anon, authenticated;
grant execute on function public.pixel_get_board() to anon, authenticated;
grant execute on function public.pixel_place(int, int, int, text) to authenticated;

-- ---------- 打开实时推送 ----------
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'pixel_log'
  ) then
    alter publication supabase_realtime add table public.pixel_log;
  end if;
end $$;

-- ---------- 管理员用：按放置记录重建画布（访客调用不了） ----------
create or replace function public.pixel_rebuild()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  d    bytea := decode(repeat('00', 256 * 256), 'hex');
  r    record;
  max_id bigint;
begin
  for r in
    select distinct on (x, y) x, y, color from public.pixel_log order by x, y, id desc
  loop
    d := set_byte(d, r.y * 256 + r.x, r.color);
  end loop;
  select coalesce(max(id), 0) into max_id from public.pixel_log;
  update public.pixel_board set data = d, last_id = max_id, updated_at = now() where id = 1;
end;
$$;
revoke all on function public.pixel_rebuild() from public, anon, authenticated;

-- ============================================================
-- 管理员常用操作（需要时单独复制出来运行，平时不用管）
--
-- 撤销某个捣乱的人画的所有格子（user_id 在 Table Editor 的 pixel_log 表里查）：
--   delete from public.pixel_log where user_id = '那个人的 user_id';
--   select public.pixel_rebuild();
--   然后让大家刷新页面。
--
-- 清空整块画布：
--   truncate public.pixel_log;
--   select public.pixel_rebuild();
-- ============================================================
