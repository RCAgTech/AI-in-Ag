import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// Pulls daily OpenET ensemble ET for each farm's centre point and stores it in observations.
// Reads the key from the OPENET_API_KEY secret; the key is never stored in code or the database.

Deno.serve(async (_req: Request) => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  const key = Deno.env.get("OPENET_API_KEY");
  if (!key) return json({ ok: false, error: "OPENET_API_KEY secret is not set" }, 400);

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  const { data: farms, error: farmErr } = await supabase.from("farms").select("id, name, latitude, longitude");
  if (farmErr) return json({ ok: false, error: farmErr.message }, 500);

  const end = new Date();
  const start = new Date(end.getTime() - 90 * 86400000);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const results: unknown[] = [];

  for (const farm of farms ?? []) {
    const res = await fetch("https://openet-api.org/raster/timeseries/point", {
      method: "POST",
      headers: { Authorization: key, "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        date_range: [iso(start), iso(end)],
        interval: "daily",
        geometry: [farm.longitude, farm.latitude],
        model: "Ensemble",
        variable: "ET",
        reference_et: "gridMET",
        units: "in",
        file_format: "JSON",
      }),
    });

    if (!res.ok) {
      results.push({ farm: farm.name, status: res.status, error: (await res.text()).slice(0, 300) });
      continue;
    }

    const series = await res.json();
    const rows = (Array.isArray(series) ? series : [])
      .map((r: Record<string, unknown>) => ({ time: r.time as string, value: Number(r.et ?? r.ET) }))
      .filter((r) => r.time && Number.isFinite(r.value))
      .map((r) => ({
        farm_id: farm.id,
        block_id: null,
        source_id: "openet",
        variable: "actual_et",
        unit: "inch",
        observed_at: `${r.time}T08:00:00Z`,
        value: r.value,
        is_forecast: false,
      }));

    if (rows.length) {
      const { error } = await supabase
        .from("observations")
        .upsert(rows, { onConflict: "farm_id,block_id,source_id,variable,observed_at" });
      if (error) {
        results.push({ farm: farm.name, error: error.message });
        continue;
      }
    }
    results.push({ farm: farm.name, rows: rows.length });
  }

  return json({ ok: true, results });
});
