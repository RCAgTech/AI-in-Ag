create extension if not exists postgis with schema extensions;
create extension if not exists http with schema extensions;
create extension if not exists pg_cron;

create table public.farms (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  latitude double precision not null,
  longitude double precision not null,
  timezone text not null default 'America/Los_Angeles',
  notes text,
  created_at timestamptz not null default now()
);

create table public.blocks (
  id uuid primary key default gen_random_uuid(),
  farm_id uuid not null references public.farms(id) on delete cascade,
  name text not null,
  crop text,
  acres numeric,
  irrigation_type text,
  soil_water_capacity_in numeric,
  boundary extensions.geometry(MultiPolygon, 4326),
  notes text,
  created_at timestamptz not null default now()
);
create index blocks_farm_idx on public.blocks(farm_id);
create index blocks_boundary_idx on public.blocks using gist(boundary);

create table public.data_sources (
  id text primary key,
  name text not null,
  kind text not null,
  docs_url text,
  requires_key boolean not null default false,
  secret_name text,
  notes text
);

create table public.observations (
  id bigint generated always as identity primary key,
  farm_id uuid not null references public.farms(id) on delete cascade,
  block_id uuid references public.blocks(id) on delete cascade,
  source_id text not null references public.data_sources(id),
  variable text not null,
  unit text,
  observed_at timestamptz not null,
  value double precision not null,
  is_forecast boolean not null default false,
  fetched_at timestamptz not null default now(),
  constraint observations_unique unique nulls not distinct (farm_id, block_id, source_id, variable, observed_at)
);
create index observations_lookup_idx on public.observations(farm_id, variable, observed_at desc);
create index observations_block_idx on public.observations(block_id, variable, observed_at desc);

create table public.irrigation_events (
  id uuid primary key default gen_random_uuid(),
  block_id uuid not null references public.blocks(id) on delete cascade,
  started_at timestamptz not null,
  ended_at timestamptz,
  applied_inches numeric,
  method text,
  notes text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);
create index irrigation_block_idx on public.irrigation_events(block_id, started_at desc);

alter table public.farms enable row level security;
alter table public.blocks enable row level security;
alter table public.data_sources enable row level security;
alter table public.observations enable row level security;
alter table public.irrigation_events enable row level security;

create policy "signed-in users read farms" on public.farms for select to authenticated using (true);
create policy "signed-in users read blocks" on public.blocks for select to authenticated using (true);
create policy "signed-in users read sources" on public.data_sources for select to authenticated using (true);
create policy "signed-in users read observations" on public.observations for select to authenticated using (true);
create policy "signed-in users read irrigation" on public.irrigation_events for select to authenticated using (true);
create policy "signed-in users log irrigation" on public.irrigation_events for insert to authenticated with check (created_by = auth.uid());

insert into public.data_sources (id, name, kind, docs_url, requires_key, secret_name, notes) values
 ('open_meteo','Open-Meteo','weather','https://open-meteo.com/en/docs',false,null,'Free tier is non-commercial'),
 ('nws','National Weather Service','weather','https://www.weather.gov/documentation/services-web-api',false,null,'Needs User-Agent header'),
 ('openet','OpenET','evapotranspiration','https://openet.gitbook.io',true,'OPENET_API_KEY',null),
 ('cimis','CIMIS','weather','https://et.water.ca.gov/',true,'CIMIS_APP_KEY',null),
 ('sentinel','Copernicus Sentinel-1/2','satellite','https://documentation.dataspace.copernicus.eu/APIs/SentinelHub.html',true,'COPERNICUS_CLIENT_ID',null),
 ('manual','Manual / sensor upload','plug-in',null,false,null,'CSV or webhook data');

insert into public.farms (name, latitude, longitude, notes)
values ('Reedley College Farm', 36.6120, -119.4620, 'Approximate centre point; refine when block boundaries are drawn');

create or replace function public.ingest_open_meteo()
returns integer
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  f record;
  resp extensions.http_response;
  j jsonb;
  vars text[] := array['temperature_2m_max','temperature_2m_min','precipitation_sum','et0_fao_evapotranspiration','wind_speed_10m_max'];
  v text;
  i int;
  total int := 0;
begin
  for f in select id, latitude, longitude, timezone from public.farms loop
    select * into resp from extensions.http_get(format(
      'https://api.open-meteo.com/v1/forecast?latitude=%s&longitude=%s&daily=%s&past_days=60&forecast_days=14&timezone=%s&temperature_unit=fahrenheit&precipitation_unit=inch&wind_speed_unit=mph',
      f.latitude, f.longitude, array_to_string(vars, ','), replace(f.timezone, '/', '%2F')));
    if resp.status <> 200 then
      raise warning 'Open-Meteo returned % for farm %', resp.status, f.id;
      continue;
    end if;
    j := resp.content::jsonb;
    foreach v in array vars loop
      insert into public.observations (farm_id, source_id, variable, unit, observed_at, value, is_forecast)
      select f.id, 'open_meteo', v, j->'daily_units'->>v,
             (t.d::date::timestamp at time zone f.timezone),
             (val.x)::text::double precision,
             t.d::date > (now() at time zone f.timezone)::date
      from jsonb_array_elements_text(j->'daily'->'time') with ordinality t(d, ord)
      join jsonb_array_elements(j->'daily'->v) with ordinality val(x, ord) using (ord)
      where jsonb_typeof(val.x) = 'number'
      on conflict on constraint observations_unique
      do update set value = excluded.value, is_forecast = excluded.is_forecast, fetched_at = now();
      get diagnostics i = row_count;
      total := total + i;
    end loop;
  end loop;
  return total;
end $$;

revoke execute on function public.ingest_open_meteo() from public, anon, authenticated;

create view public.farm_dry_days with (security_invoker = true) as
select f.id as farm_id, f.name,
       max(o.observed_at) filter (where o.value >= 0.1) as last_rain_at,
       ((now() at time zone f.timezone)::date
          - (max(o.observed_at) filter (where o.value >= 0.1) at time zone f.timezone)::date) as days_since_rain
from public.farms f
left join public.observations o
  on o.farm_id = f.id and o.variable = 'precipitation_sum' and o.is_forecast = false and o.block_id is null
group by f.id, f.name, f.timezone;

select cron.schedule('ingest-open-meteo', '15 */6 * * *', 'select public.ingest_open_meteo()');
