-- 회의록 저장 테이블. 음성은 저장하지 않고, 받아쓴 대화와 정리 결과만 저장합니다.
create table if not exists public.meetings (
  id text primary key,                         -- 앱에서 만든 ID
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title text,
  recorded_at timestamptz not null default now(),
  duration real not null default 0,
  utterances jsonb not null default '[]'::jsonb, -- [{speaker, start, end, text}]
  names jsonb not null default '{}'::jsonb,      -- {"화자 1": "민수"}
  analyses jsonb not null default '{}'::jsonb,   -- {original|brief|detailed: {...}}
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists meetings_user_recorded_idx on public.meetings (user_id, recorded_at desc);

alter table public.meetings enable row level security;

-- 본인 회의록만 보고, 만들고, 고치고, 지울 수 있습니다.
create policy "meetings_select_own" on public.meetings for select to authenticated using ((select auth.uid()) = user_id);
create policy "meetings_insert_own" on public.meetings for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "meetings_update_own" on public.meetings for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "meetings_delete_own" on public.meetings for delete to authenticated using ((select auth.uid()) = user_id);

create or replace function public.touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger meetings_touch before update on public.meetings
for each row execute function public.touch_updated_at();
