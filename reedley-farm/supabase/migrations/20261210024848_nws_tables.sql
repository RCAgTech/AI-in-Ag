create table if not exists public.nws_forecast_periods (
  farm_id uuid not null references public.farms(id) on delete cascade,
  start_time timestamptz not null,
  end_time timestamptz,
  name text,
  is_daytime boolean,
  temperature numeric,
  temperature_unit text,
  precip_chance numeric,
  wind_speed text,
  wind_direction text,
  short_forecast text,
  detailed_forecast text,
  fetched_at timestamptz not null default now(),
  primary key (farm_id, start_time)
);
create table if not exists public.weather_alerts (
  id text primary key,
  farm_id uuid not null references public.farms(id) on delete cascade,
  event text, severity text, urgency text, certainty text,
  headline text, description text, instruction text,
  onset timestamptz, ends timestamptz, expires timestamptz,
  sender text,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now()
);
alter table public.nws_forecast_periods enable row level security;
alter table public.weather_alerts enable row level security;
create policy "signed-in users read nws forecast" on public.nws_forecast_periods for select to authenticated using (true);
create policy "signed-in users read alerts" on public.weather_alerts for select to authenticated using (true);
insert into public.data_sources (id, name, kind, docs_url, requires_key, notes)
values ('nws','National Weather Service','weather','https://www.weather.gov/documentation/services-web-api',false,'Forecast periods and active alerts')
on conflict (id) do nothing;
