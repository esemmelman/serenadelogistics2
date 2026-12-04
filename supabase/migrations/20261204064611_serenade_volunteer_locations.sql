create table serenade_private.volunteer_coordinates (
  member_id uuid primary key,
  address_hash text not null,
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180)
);
revoke all on table serenade_private.volunteer_coordinates from public, anon, authenticated;
alter table serenade_private.volunteer_coordinates enable row level security;

create function public.serenade_volunteer_locations(browser_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $function$
begin
  if browser_token is null or pg_catalog.octet_length(browser_token) <> 64
     or not exists (
       select 1 from serenade_private.browser_access b
       where b.token_hash = extensions.digest(browser_token, 'sha256')
     ) then
    return pg_catalog.jsonb_build_object('status', 'incorrect');
  end if;

  return (
    with signup_names as (
      select pg_catalog.min(clean_name) as label,
             pg_catalog.lower(clean_name) as name_key
      from public.hanukkah_serenading_signups s
      cross join lateral pg_catalog.unnest(
        array[s.full_name] || coalesce(s.additional_names, array[]::text[])
      ) as names(full_name)
      cross join lateral (
        select pg_catalog.regexp_replace(pg_catalog.btrim(names.full_name), '[[:space:]]+', ' ', 'g')
      ) as cleaned(clean_name)
      where clean_name <> ''
      group by pg_catalog.lower(clean_name)
    ),
    member_matches as (
      select s.label, m.id, m.address, count(*) over (partition by s.name_key) as matches
      from signup_names s
      join caring.members m on s.name_key =
        pg_catalog.lower(pg_catalog.regexp_replace(pg_catalog.btrim(m.name_first_last), '[[:space:]]+', ' ', 'g'))
    ),
    mapped as (
      select m.label, m.address, c.latitude as lat, c.longitude as lon
      from member_matches m
      join serenade_private.volunteer_coordinates c on c.member_id = m.id
        and c.address_hash = pg_catalog.encode(extensions.digest(m.address, 'sha256'), 'hex')
      where m.matches = 1
    )
    select pg_catalog.jsonb_build_object(
      'status', 'ok',
      'total', (select count(*) from signup_names),
      'volunteers', coalesce(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(mapped) order by label), '[]'::jsonb)
    )
    from mapped
  );
end;
$function$;

revoke all on function public.serenade_volunteer_locations(text) from public, anon, authenticated;
grant execute on function public.serenade_volunteer_locations(text) to anon;
