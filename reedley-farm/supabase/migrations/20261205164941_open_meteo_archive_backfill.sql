insert into public.data_sources (id, name, kind, docs_url, requires_key, notes)
values ('open_meteo_archive','Open-Meteo Historical Archive','weather','https://open-meteo.com/en/docs/historical-weather-api',false,'Reanalysis history; lags real time by several days')
on conflict (id) do nothing;

create or replace function public.ingest_open_meteo_archive(p_start date, p_end date)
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
  perform extensions.http_set_curlopt('CURLOPT_TIMEOUT', '60');
  for f in select id, latitude, longitude, timezone from public.farms loop
    select * into resp from extensions.http_get(format(
      'https://archive-api.open-meteo.com/v1/archive?latitude=%s&longitude=%s&start_date=%s&end_date=%s&daily=%s&timezone=%s&temperature_unit=fahrenheit&precipitation_unit=inch&wind_speed_unit=mph',
      f.latitude, f.longitude, p_start, p_end, array_to_string(vars, ','), replace(f.timezone, '/', '%2F')));
    if resp.status <> 200 then
      raise warning 'Open-Meteo archive returned % for farm %: %', resp.status, f.id, left(resp.content, 200);
      continue;
    end if;
    j := resp.content::jsonb;
    foreach v in array vars loop
      insert into public.observations (farm_id, source_id, variable, unit, observed_at, value, is_forecast)
      select f.id, 'open_meteo_archive', v, j->'daily_units'->>v,
             (t.d::date::timestamp at time zone f.timezone),
             (val.x)::text::double precision,
             false
      from jsonb_array_elements_text(j->'daily'->'time') with ordinality t(d, ord)
      join jsonb_array_elements(j->'daily'->v) with ordinality val(x, ord) using (ord)
      where jsonb_typeof(val.x) = 'number'
      on conflict on constraint observations_unique
      do update set value = excluded.value, fetched_at = now();
      get diagnostics i = row_count;
      total := total + i;
    end loop;
  end loop;
  return total;
end $$;

revoke execute on function public.ingest_open_meteo_archive(date, date) from public, anon, authenticated;

select cron.schedule('ingest-open-meteo-archive', '40 9 * * 1', $c$select public.ingest_open_meteo_archive((current_date - 21), (current_date - 1))$c$);
