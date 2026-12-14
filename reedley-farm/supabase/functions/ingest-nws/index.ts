import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// National Weather Service: 7-day forecast periods and active alerts for each farm. No key needed.

const UA = { "User-Agent": "FarmManagementSystem/1.0 (faraosolutions.org)", Accept: "application/geo+json" };

Deno.serve(async (_req: Request) => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: farms, error } = await supabase.from("farms").select("id, name, latitude, longitude");
  if (error) return json({ ok: false, error: error.message }, 500);

  const results: unknown[] = [];
  for (const f of farms ?? []) {
    const out: Record<string, unknown> = { farm: f.name };
    const pt = `${Number(f.latitude).toFixed(4)},${Number(f.longitude).toFixed(4)}`;
    try {
      const p = await fetch(`https://api.weather.gov/points/${pt}`, { headers: UA });
      out.points_status = p.status;
      if (p.ok) {
        const furl = (await p.json()).properties?.forecast;
        const fr = await fetch(furl, { headers: UA });
        out.forecast_status = fr.status;
        if (fr.ok) {
          const periods = (await fr.json()).properties?.periods ?? [];
          const rows = periods.map((x: any) => ({
            farm_id: f.id, start_time: x.startTime, end_time: x.endTime, name: x.name, is_daytime: x.isDaytime,
            temperature: x.temperature, temperature_unit: x.temperatureUnit, precip_chance: x.probabilityOfPrecipitation?.value ?? null,
            wind_speed: x.windSpeed, wind_direction: x.windDirection, short_forecast: x.shortForecast, detailed_forecast: x.detailedForecast,
            fetched_at: new Date().toISOString(),
          }));
          if (rows.length) {
            await supabase.from("nws_forecast_periods").delete().eq("farm_id", f.id);
            const ins = await supabase.from("nws_forecast_periods").insert(rows);
            if (ins.error) out.forecast_db_error = ins.error.message;
          }
          out.forecast_periods = rows.length;
        }
      }
      const a = await fetch(`https://api.weather.gov/alerts/active?point=${pt}`, { headers: UA });
      out.alerts_status = a.status;
      if (a.ok) {
        const feats = (await a.json()).features ?? [];
        const rows = feats.map((x: any) => ({
          id: x.properties.id, farm_id: f.id, event: x.properties.event, severity: x.properties.severity, urgency: x.properties.urgency,
          certainty: x.properties.certainty, headline: x.properties.headline, description: x.properties.description, instruction: x.properties.instruction,
          onset: x.properties.onset, ends: x.properties.ends, expires: x.properties.expires, sender: x.properties.senderName,
          last_seen: new Date().toISOString(),
        }));
        if (rows.length) {
          const up = await supabase.from("weather_alerts").upsert(rows, { onConflict: "id" });
          if (up.error) out.alerts_db_error = up.error.message;
        }
        out.active_alerts = rows.length;
      }
    } catch (e) {
      out.error = String(e).slice(0, 300);
    }
    results.push(out);
  }
  return json({ ok: true, results });
});
