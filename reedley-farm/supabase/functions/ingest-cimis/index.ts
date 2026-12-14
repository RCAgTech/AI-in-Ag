import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// CIMIS (new 2026 API on et.water.ca.gov). Key goes in the Ocp-Apim-Subscription-Key header.
// Reads the key from the CIMIS_APP_KEY secret (or the secret named "CIMIS Water").
// Body options: { station?: number, days?: number, probe?: boolean }.

const BASE = "https://et.water.ca.gov";
const DAILY = "day-asce-eto,day-precip,day-air-tmp-max,day-air-tmp-min,day-sol-rad-avg,day-wind-spd-avg,day-rel-hum-avg,day-soil-tmp-avg";

const ITEMS: Record<string, string> = {
  dayasceeto: "reference_et",
  dayprecip: "precipitation",
  dayairtmpmax: "air_temp_max",
  dayairtmpmin: "air_temp_min",
  daysolradavg: "solar_radiation",
  daywindspdavg: "wind_speed_avg",
  dayrelhumavg: "rel_humidity_avg",
  daysoiltmpavg: "soil_temp_avg",
};

Deno.serve(async (req: Request) => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  const key = (Deno.env.get("CIMIS_APP_KEY") ?? Deno.env.get("CIMIS Water") ?? "").trim();
  if (!key) return json({ ok: false, error: "CIMIS_APP_KEY secret is not set" }, 400);
  const scrub = (s: string) => s.split(key).join("***");

  let opts: { station?: number; days?: number; probe?: boolean; lat?: number; lng?: number } = {};
  try { opts = await req.json(); } catch (_) { /* no body */ }
  const days = Math.min(opts.days ?? 60, 365);
  const end = new Date(Date.now() - 86400000);
  const start = new Date(end.getTime() - days * 86400000);
  const iso = (d: Date) => d.toISOString().slice(0, 10);

  const get = async (path: string) => {
    const res = await fetch(BASE + path, { headers: { Accept: "application/json", "Ocp-Apim-Subscription-Key": key } });
    const text = await res.text();
    let body: any = null;
    try { body = JSON.parse(text); } catch (_) { /* not json */ }
    return { status: res.status, body, text: scrub(text) };
  };

  // Find anything that looks like a list of station records and rank by distance.
  const nearest = (body: any, lat: number, lng: number) => {
    const list: any[] = Array.isArray(body) ? body : (body?.Stations ?? body?.stations ?? body?.Data ?? body?.data ?? []);
    const num = (v: unknown) => {
      const s = String(v ?? "");
      const m = s.match(/-?\d+(\.\d+)?\s*$/);
      return m ? Number(m[0]) : NaN;
    };
    const pick = (o: any, re: RegExp) => { for (const k of Object.keys(o)) if (re.test(k)) return o[k]; return undefined; };
    return list.map((s) => {
      const la = num(pick(s, /lat/i)), lo = num(pick(s, /l(o)?ng/i));
      const miles = Math.sqrt(((la - lat) * 69) ** 2 + ((lo - lng) * 55.5) ** 2);
      return { nbr: pick(s, /^station_?nbr$|^stationnbr$|^stationnumber$|nbr$/i), name: pick(s, /^name$|stationname/i), city: pick(s, /city/i), active: pick(s, /isactive|active/i), eto: pick(s, /iseto/i), miles: Math.round(miles * 10) / 10 };
    }).filter((s) => Number.isFinite(s.miles)).sort((a, b) => a.miles - b.miles).slice(0, 8);
  };

  if (opts.probe) {
    const lat = opts.lat ?? 36.612, lng = opts.lng ?? -119.462;
    const all = await get("/StationWeb/GetAllStations");
    const st = opts.station ?? 39;
    const d0 = iso(new Date(end.getTime() - 2 * 86400000));
    const data = await get(`/StationWeb/GetDataByStationNumber?stationNbrs=${st}&startDate=${d0}&endDate=${iso(end)}&isHourly=false&unitOfMeasure=E&dataItems=${DAILY}`);
    const sp = await get(`/SpatialWeb/GetDataBySpatialCoordinates?coordinates=${encodeURIComponent(`lat=${lat},lng=${lng}`)}&startDate=${d0}&endDate=${iso(end)}&unitOfMeasure=E`);
    return json({
      ok: true,
      stations_status: all.status, stations_sample: all.text.slice(0, 500), nearest: all.body ? nearest(all.body, lat, lng) : null,
      data_status: data.status, data_sample: data.text.slice(0, 1400),
      spatial_status: sp.status, spatial_sample: sp.text.slice(0, 900),
    });
  }

  // Walk any JSON shape and collect daily records: objects that have a date plus known item keys.
  const collect = (body: any) => {
    const recs: any[] = [];
    const walk = (o: any) => {
      if (Array.isArray(o)) { o.forEach(walk); return; }
      if (o && typeof o === "object") {
        const keys = Object.keys(o);
        const dateKey = keys.find((k) => /^date$/i.test(k));
        if (dateKey && keys.some((k) => ITEMS[k.toLowerCase().replace(/[^a-z]/g, "")])) recs.push(o);
        else keys.forEach((k) => walk(o[k]));
      }
    };
    walk(body);
    return recs;
  };

  const toRows = (body: any, farmId: string, source: string) => {
    const rows: any[] = [];
    for (const r of collect(body)) {
      const dateKey = Object.keys(r).find((k) => /^date$/i.test(k))!;
      const date = String(r[dateKey]).slice(0, 10);
      for (const k of Object.keys(r)) {
        const variable = ITEMS[k.toLowerCase().replace(/[^a-z]/g, "")];
        if (!variable) continue;
        const v = r[k];
        const raw = v && typeof v === "object" ? (v.Value ?? v.value) : v;
        const n = raw === null || raw === "" || raw === undefined ? NaN : Number(raw);
        if (!Number.isFinite(n)) continue;
        const unit = v && typeof v === "object" ? String(v.Unit ?? v.unit ?? "").replace(/[()]/g, "") : null;
        rows.push({ farm_id: farmId, block_id: null, source_id: source, variable, unit, observed_at: `${date}T08:00:00Z`, value: n, is_forecast: false });
      }
    }
    return rows;
  };

  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: farms, error: farmErr } = await supabase.from("farms").select("id, name, latitude, longitude");
  if (farmErr) return json({ ok: false, error: farmErr.message }, 500);

  const station = opts.station ?? 39;
  const results: unknown[] = [];
  for (const farm of farms ?? []) {
    const out: Record<string, unknown> = { farm: farm.name, station };
    const st = await get(`/StationWeb/GetDataByStationNumber?stationNbrs=${station}&startDate=${iso(start)}&endDate=${iso(end)}&isHourly=false&unitOfMeasure=E&dataItems=${DAILY}`);
    const stRows = st.status === 200 ? toRows(st.body, farm.id, "cimis") : [];
    out.station_status = st.status; out.station_rows = stRows.length;
    if (!stRows.length) out.station_response = st.text.slice(0, 300);

    const sp = await get(`/SpatialWeb/GetDataBySpatialCoordinates?coordinates=${encodeURIComponent(`lat=${farm.latitude},lng=${farm.longitude}`)}&startDate=${iso(start)}&endDate=${iso(end)}&unitOfMeasure=E`);
    const spRows = sp.status === 200 ? toRows(sp.body, farm.id, "cimis_spatial") : [];
    out.spatial_status = sp.status; out.spatial_rows = spRows.length;
    if (!spRows.length) out.spatial_response = sp.text.slice(0, 300);

    const all = [...stRows, ...spRows];
    if (all.length) {
      const { error } = await supabase.from("observations").upsert(all, { onConflict: "farm_id,block_id,source_id,variable,observed_at" });
      if (error) out.db_error = error.message;
    }
    results.push(out);
  }
  return json({ ok: true, results });
});
