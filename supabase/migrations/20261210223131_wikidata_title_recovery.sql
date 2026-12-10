create table if not exists public.wikidata_title_recovery_jobs (
  job_key text primary key,
  status text not null default 'idle',
  paused boolean not null default false,
  started_at timestamptz,
  finished_at timestamptz,
  last_error text,
  updated_at timestamptz not null default now()
);

create table if not exists public.wikidata_title_recovery_queue (
  wikidataid text primary key,
  status text not null default 'pending'
    check (status in ('pending','processing','completed','no_title','missing_entity','failed')),
  attempts integer not null default 0,
  locked_at timestamptz,
  next_retry_at timestamptz not null default now(),
  processed_at timestamptz,
  original_title text,
  original_language text,
  english_title text,
  portuguese_title text,
  translation_provider text,
  changed_fields text[] not null default '{}',
  last_error text,
  updated_at timestamptz not null default now()
);

create index if not exists wikidata_title_recovery_queue_status_idx
  on public.wikidata_title_recovery_queue(status, next_retry_at, wikidataid);

alter table public.wikidata_title_recovery_jobs enable row level security;
alter table public.wikidata_title_recovery_queue enable row level security;
revoke all on public.wikidata_title_recovery_jobs from anon, authenticated;
revoke all on public.wikidata_title_recovery_queue from anon, authenticated;

create or replace function public.seed_wikidata_title_recovery_queue()
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare inserted_count integer;
begin
  insert into public.wikidata_title_recovery_queue (wikidataid, status, attempts, next_retry_at, updated_at)
  select m.wikidataid, 'pending', 0, now(), now()
  from public.movies m
  where nullif(btrim(m.wikidataid), '') is not null
    and (
      nullif(btrim(m.originaltitle), '') is null
      or nullif(btrim(m.title), '') is null
      or nullif(btrim(m.titlept), '') is null
    )
  on conflict (wikidataid) do update
    set status = case
      when public.wikidata_title_recovery_queue.status in ('failed','missing_entity','no_title')
        then 'pending'
      else public.wikidata_title_recovery_queue.status
    end,
    next_retry_at = case
      when public.wikidata_title_recovery_queue.status in ('failed','missing_entity','no_title')
        then now()
      else public.wikidata_title_recovery_queue.next_retry_at
    end,
    updated_at = now();
  get diagnostics inserted_count = row_count;
  return inserted_count;
end;
$$;

create or replace function public.claim_wikidata_title_recovery_batch(p_limit integer default 40)
returns table(wikidataid text, attempts integer)
language sql
security invoker
set search_path = public
as $$
  with picked as (
    select q.wikidataid
    from public.wikidata_title_recovery_queue q
    where q.status = 'pending'
      and q.next_retry_at <= now()
    order by q.wikidataid
    for update skip locked
    limit greatest(1, least(p_limit, 100))
  )
  update public.wikidata_title_recovery_queue q
  set status = 'processing',
      attempts = q.attempts + 1,
      locked_at = now(),
      updated_at = now()
  from picked
  where q.wikidataid = picked.wikidataid
  returning q.wikidataid, q.attempts;
$$;

revoke all on function public.seed_wikidata_title_recovery_queue() from public, anon, authenticated;
revoke all on function public.claim_wikidata_title_recovery_batch(integer) from public, anon, authenticated;
grant execute on function public.seed_wikidata_title_recovery_queue() to service_role;
grant execute on function public.claim_wikidata_title_recovery_batch(integer) to service_role;
