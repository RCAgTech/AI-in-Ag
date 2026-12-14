import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { fromUrl } from "npm:geotiff@2.1.3";

// Returns raw RGB pixels from a USDA NAIP aerial photo (0.6 m) for a UTM zone 11 window.
// Source: Microsoft Planetary Computer, collection "naip" (free, no key).
// Body: { id: string, e0: number, n0: number, e1: number, n1: number }  (UTM metres, e0<e1, n0<n1)
// Response: application/octet-stream, interleaved RGB bytes; georeference in the X-Georef header.

const STAC = "https://planetarycomputer.microsoft.com/api/stac/v1";
const SAS = "https://planetarycomputer.microsoft.com/api/sas/v1/token";

Deno.serve(async (req: Request) => {
  try {
    const o = await req.json();
    const item = await (await fetch(`${STAC}/collections/naip/items/${o.id}`)).json();
    const href = item.assets?.image?.href;
    if (!href) return new Response(JSON.stringify({ ok: false, error: "item not found" }), { status: 404 });
    const token = (await (await fetch(`${SAS}/naip`)).json()).token;
    const img = await (await fromUrl(`${href}?${token}`)).getImage();
    const [ox, oy] = img.getOrigin(), [rx, ry] = img.getResolution();
    const l = Math.max(0, Math.floor((o.e0 - ox) / rx)), r = Math.min(img.getWidth(), Math.ceil((o.e1 - ox) / rx));
    const t = Math.max(0, Math.floor((o.n1 - oy) / ry)), b = Math.min(img.getHeight(), Math.ceil((o.n0 - oy) / ry));
    if (r <= l || b <= t) return new Response(JSON.stringify({ ok: false, error: "window outside image" }), { status: 400 });
    if ((r - l) * (b - t) > 5_000_000) return new Response(JSON.stringify({ ok: false, error: "window too large" }), { status: 400 });
    const data = await img.readRasters({ window: [l, t, r, b], samples: [0, 1, 2], interleave: true }) as Uint8Array;
    const georef = { e0: ox + l * rx, n1: oy + t * ry, res: rx, width: r - l, height: b - t, epsg: Number(img.geoKeys?.ProjectedCSTypeGeoKey ?? 0), datetime: item.properties.datetime };
    return new Response(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), { headers: { "Content-Type": "application/octet-stream", "X-Georef": JSON.stringify(georef) } });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: String(e).slice(0, 400) }), { status: 500 });
  }
});
