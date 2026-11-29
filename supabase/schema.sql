-- =========================================================
-- CHALK DODGE — Supabase 스키마
-- Supabase 대시보드 > SQL Editor에 전체를 붙여넣고 Run.
-- 여러 번 실행해도 되도록 작성함 (이미 있으면 덮어쓰거나 건너뜀)
-- =========================================================

-- ---------- 1. 테이블 ----------

-- 닉네임. id는 Supabase Auth 사용자 id (익명 로그인 포함)
create table if not exists public.profiles (
  id         uuid primary key references auth.users on delete cascade,
  nickname   text not null check (char_length(btrim(nickname)) between 2 and 12),
  created_at timestamptz not null default now()
);

-- 한 판의 기록. 시드 발급(started) → 제출(submitted) 또는 거부(rejected)
create table if not exists public.runs (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references public.profiles on delete cascade,
  mode          text not null default 'endless',
  seed          bigint not null,
  status        text not null default 'started' check (status in ('started', 'submitted', 'rejected')),
  score         int,
  patterns      int,
  sec           int,
  clk           int,          -- 버틴 게임 시간(ms)
  ticks         int,          -- 실제로 흐른 틱 수
  hp_left       int,
  reject_reason text,
  started_at    timestamptz not null default now(),
  submitted_at  timestamptz
);
create index if not exists runs_board_idx on public.runs (mode, status, score desc, clk desc);
create index if not exists runs_user_idx  on public.runs (user_id, started_at desc);

-- 리플레이(입력 기록). 랭킹 조회 때 무거운 데이터를 읽지 않도록 별도 테이블
create table if not exists public.replays (
  run_id     uuid primary key references public.runs on delete cascade,
  log        jsonb not null,
  created_at timestamptz not null default now()
);

-- ---------- 2. 행 수준 보안 (RLS) ----------
-- 핵심: runs, replays에는 쓰기 정책이 없음 → 브라우저에서는 절대 직접 쓸 수 없고
--       secret 키를 가진 Edge Function만 기록을 만들고 바꿀 수 있음

alter table public.profiles enable row level security;
alter table public.runs     enable row level security;
alter table public.replays  enable row level security;

drop policy if exists "profiles: 누구나 조회"  on public.profiles;
drop policy if exists "profiles: 본인만 생성"  on public.profiles;
drop policy if exists "profiles: 본인만 수정"  on public.profiles;
create policy "profiles: 누구나 조회" on public.profiles for select using (true);
create policy "profiles: 본인만 생성" on public.profiles for insert to authenticated with check (id = (select auth.uid()));
create policy "profiles: 본인만 수정" on public.profiles for update to authenticated using (id = (select auth.uid())) with check (id = (select auth.uid()));

drop policy if exists "runs: 제출된 기록과 본인 기록 조회" on public.runs;
create policy "runs: 제출된 기록과 본인 기록 조회" on public.runs for select
  using (status = 'submitted' or user_id = (select auth.uid()));

drop policy if exists "replays: 제출된 기록의 리플레이 조회" on public.replays;
create policy "replays: 제출된 기록의 리플레이 조회" on public.replays for select
  using (exists (select 1 from public.runs r where r.id = run_id and r.status = 'submitted'));

-- Data API 권한을 명시적으로 부여 (RLS가 실제 범위를 제한함)
grant select on public.profiles, public.runs, public.replays to anon, authenticated;
grant insert, update on public.profiles to authenticated;

-- ---------- 3. 랭킹 함수 ----------
-- 사용자별 최고 기록 1개씩, 점수 → 버틴 게임 시간 → 먼저 제출한 순
-- p_scope: 'all' 전체 / 'daily' 오늘(한국 시간 자정 기준)
-- 브라우저에서: supabase.rpc('ranked', {p_mode, p_scope}).order('rank').limit(10)
--               내 순위는 .eq('user_id', 내 id)
create or replace function public.ranked(p_mode text default 'endless', p_scope text default 'all')
returns table (rank bigint, user_id uuid, name text, patterns int, sec int, score int, clk int, run_id uuid)
language sql stable
set search_path = ''
as $$
  with best as (
    select distinct on (r.user_id) r.*
    from public.runs r
    where r.mode = p_mode
      and r.status = 'submitted'
      and (p_scope <> 'daily'
           or r.submitted_at >= (date_trunc('day', now() at time zone 'Asia/Seoul') at time zone 'Asia/Seoul'))
    order by r.user_id, r.score desc, r.clk desc, r.submitted_at asc
  )
  select row_number() over (order by b.score desc, b.clk desc, b.submitted_at asc) as rank,
         b.user_id, p.nickname as name, b.patterns, b.sec, b.score, b.clk, b.id as run_id
  from best b
  join public.profiles p on p.id = b.user_id
$$;
grant execute on function public.ranked(text, text) to anon, authenticated;

-- ---------- 4. 랭킹 실시간 갱신 ----------
-- 기록이 제출되면 'board' 채널로 알림을 보냄 → 접속 중인 모든 화면의 랭킹이 바로 갱신됨
create or replace function public.notify_board()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = 'submitted' and (old.status is distinct from 'submitted') then
    perform realtime.send(jsonb_build_object('mode', new.mode), 'submitted', 'board', true);
  end if;
  return new;
end;
$$;
drop trigger if exists runs_notify_board on public.runs;
create trigger runs_notify_board after update of status on public.runs
  for each row execute function public.notify_board();

-- ---------- 5. Realtime 채널 권한 ----------
-- 멀티 방(room:코드)과 랭킹 알림(board)은 비공개 채널. 로그인한 사용자만 접속 가능
-- 방: 보내기·받기 모두 허용 / board: 받기만 허용 (보내는 것은 위 트리거뿐)
drop policy if exists "rooms·board: 로그인 사용자 수신" on realtime.messages;
drop policy if exists "rooms: 로그인 사용자 송신"      on realtime.messages;
create policy "rooms·board: 로그인 사용자 수신" on realtime.messages for select to authenticated
  using (
    (realtime.topic() like 'room:%' and realtime.messages.extension in ('broadcast', 'presence'))
    or (realtime.topic() = 'board' and realtime.messages.extension = 'broadcast')
  );
create policy "rooms: 로그인 사용자 송신" on realtime.messages for insert to authenticated
  with check (realtime.topic() like 'room:%' and realtime.messages.extension in ('broadcast', 'presence'));
