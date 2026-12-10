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
    set status = 'pending',
        attempts = 0,
        locked_at = null,
        next_retry_at = now(),
        processed_at = null,
        last_error = null,
        updated_at = now();
  get diagnostics inserted_count = row_count;
  return inserted_count;
end;
$$;
