import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { fromUrl } from "npm:geotiff@2.1.3";

// Reads real satellite pixels for the farm from Microsoft Planetary Computer (free, no key).
//   Sentinel-2 L2A  -> NDMI (moisture), NDVI (greenness)
//   Landsat C2 L2   -> land surface temperature (deg F), NDVI
// Body: { collection: "sentinel-2-l2a" | "landsat-c2-l2", id: string, grid?: {x0,y0,x1,y1,step} }
// Grid units match the farm map: x=(lon+119.474)*80270, y=(36.6205-lat)*100000 (about 1.1 m each).

const STAC = "https://planetarycomputer.microsoft.com/api/stac/v1";
const SAS = "https://planetarycomputer.microsoft.com/api/sas/v1/token";

function toUtm11(lat: number, lon: number): [number, number] {
  const a = 6378137, f = 1 / 298.257223563, k0 = 0.9996;
  const e2 = f * (2 - f), ep2 = e2 / (1 - e2);
  const phi = lat * Math.PI / 180, lam = lon * Math.PI / 180, lam0 = -117 * Math.PI / 180;
  const s = Math.sin(phi), c = Math.cos(phi), t = Math.tan(phi);
  const N = a / Math.sqrt(1 - e2 * s * s), T = t * t, C = ep2 * c * c, A = (lam - lam0) * c;
  const e4 = e2 * e2, e6 = e4 * e2;
  const M = a * ((1 - e2 / 4 - 3 * e4 / 64 - 5 * e6 / 256) * phi - (3 * e2 / 8 + 3 * e4 / 32 + 45 * e6 / 1024) * Math.sin(2 * phi) +
    (15 * e4 / 256 + 45 * e6 / 1024) * Math.sin(4 * phi) - (35 * e6 / 3072) * Math.sin(6 * phi));
  const E = k0 * N * (A + (1 - T + C) * A ** 3 / 6 + (5 - 18 * T + T * T + 72 * C - 58 * ep2) * A ** 5 / 120) + 500000;
  const Nn = k0 * (M + N * t * (A * A / 2 + (5 - T + 9 * C + 4 * C * C) * A ** 4 / 24 + (61 - 58 * T + T * T + 600 * C - 330 * ep2) * A ** 6 / 720));
  return [E, Nn];
}

const b64 = (u8: Uint8Array) => { let s = ""; for (const b of u8) s += String.fromCharCode(b); return btoa(s); };
const checksum = (u8: Uint8Array) => { let a = 1, b = 0; for (const v of u8) { a = (a + v) % 65521; b = (b + a) % 65521; } return b * 65536 + a; };

Deno.serve(async (req: Request) => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  try {
    const opts = await req.json();
    const collection: string = opts.collection;
    const id: string = opts.id;
    const g = opts.grid ?? { x0: 440, y0: 140, x1: 1340, y1: 1390, step: 25 };
    if (!["sentinel-2-l2a", "landsat-c2-l2"].includes(collection) || !id) return json({ ok: false, error: "collection and id are required" }, 400);

    const item = await (await fetch(`${STAC}/collections/${collection}/items/${id}`)).json();
    if (!item.assets) return json({ ok: false, error: "item not found", detail: JSON.stringify(item).slice(0, 200) }, 404);
    const token = (await (await fetch(`${SAS}/${collection}`)).json()).token;

    const cols = Math.floor((g.x1 - g.x0) / g.step), rows = Math.floor((g.y1 - g.y0) / g.step);
    const pts: [number, number][] = [];
    let eMin = Infinity, eMax = -Infinity, nMin = Infinity, nMax = -Infinity;
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const x = g.x0 + (c + 0.5) * g.step, y = g.y0 + (r + 0.5) * g.step;
      const [E, N] = toUtm11(36.6205 - y / 100000, x / 80270 - 119.474);
      pts.push([E, N]);
      if (E < eMin) eMin = E; if (E > eMax) eMax = E; if (N < nMin) nMin = N; if (N > nMax) nMax = N;
    }

    const epsgSeen: number[] = [];
    const band = async (key: string): Promise<Float32Array> => {
      const href = item.assets[key]?.href;
      if (!href) throw new Error(`asset ${key} missing`);
      const tiff = await fromUrl(`${href}?${token}`);
      const img = await tiff.getImage();
      epsgSeen.push(Number(img.geoKeys?.ProjectedCSTypeGeoKey ?? 0));
      const [ox, oy] = img.getOrigin(), [rx, ry] = img.getResolution();
      const l = Math.max(0, Math.floor((eMin - ox) / rx) - 1), rgt = Math.min(img.getWidth(), Math.ceil((eMax - ox) / rx) + 2);
      const t = Math.max(0, Math.floor((nMax - oy) / ry) - 1), btm = Math.min(img.getHeight(), Math.ceil((nMin - oy) / ry) + 2);
      const ras = (await img.readRasters({ window: [l, t, rgt, btm] }))[0] as ArrayLike<number>;
      const w = rgt - l, out = new Float32Array(pts.length);
      for (let i = 0; i < pts.length; i++) {
        const px = Math.floor((pts[i][0] - ox) / rx) - l, py = Math.floor((pts[i][1] - oy) / ry) - t;
        out[i] = (px < 0 || py < 0 || px >= w || py >= btm - t) ? NaN : ras[py * w + px];
      }
      return out;
    };

    const n = pts.length;
    const layers: Record<string, unknown> = {};
    const pack = (name: string, vals: Float32Array, lo: number, hi: number, unit: string) => {
      const u8 = new Uint8Array(n); let sum = 0, cnt = 0, mn = Infinity, mx = -Infinity;
      for (let i = 0; i < n; i++) {
        const v = vals[i];
        if (!Number.isFinite(v)) { u8[i] = 255; continue; }
        u8[i] = Math.max(0, Math.min(254, Math.round((v - lo) / (hi - lo) * 254)));
        sum += v; cnt++; if (v < mn) mn = v; if (v > mx) mx = v;
      }
      layers[name] = { unit, lo, hi, valid: cnt, mean: cnt ? +(sum / cnt).toFixed(3) : null, min: cnt ? +mn.toFixed(3) : null, max: cnt ? +mx.toFixed(3) : null, checksum: checksum(u8), b64: b64(u8) };
    };

    if (collection === "sentinel-2-l2a") {
      const [b04, b08, b8a, b11, scl] = await Promise.all([band("B04"), band("B08"), band("B8A"), band("B11"), band("SCL")]);
      const off = Number(item.properties["s2:processing_baseline"] ?? 5) >= 4 ? 1000 : 0;
      const ndmi = new Float32Array(n), ndvi = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const s = scl[i];
        const bad = !(s === 4 || s === 5 || s === 6 || s === 7 || s === 2 || s === 11);
        const r = b04[i] - off, nir = b08[i] - off, n2 = b8a[i] - off, sw = b11[i] - off;
        ndmi[i] = bad || b8a[i] === 0 || b11[i] === 0 || n2 + sw <= 0 ? NaN : (n2 - sw) / (n2 + sw);
        ndvi[i] = bad || b04[i] === 0 || b08[i] === 0 || nir + r <= 0 ? NaN : (nir - r) / (nir + r);
      }
      pack("ndmi", ndmi, -1, 1, "index");
      pack("ndvi", ndvi, -1, 1, "index");
    } else {
      const [st, qa, red, nir] = await Promise.all([band("lwir11"), band("qa_pixel"), band("red"), band("nir08")]);
      const tf = new Float32Array(n), ndvi = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const q = qa[i];
        const bad = !Number.isFinite(q) || (q & 1) !== 0 || (q & 2) !== 0 || (q & 4) !== 0 || (q & 8) !== 0 || (q & 16) !== 0;
        const k = st[i] * 0.00341802 + 149.0;
        tf[i] = bad || !st[i] ? NaN : (k - 273.15) * 9 / 5 + 32;
        const r = red[i] * 0.0000275 - 0.2, ni = nir[i] * 0.0000275 - 0.2;
        ndvi[i] = bad || !red[i] || !nir[i] || r + ni <= 0 ? NaN : (ni - r) / (ni + r);
      }
      pack("temp_f", tf, 20, 147, "deg F");
      pack("ndvi", ndvi, -1, 1, "index");
    }

    return json({ ok: true, id, collection, datetime: item.properties.datetime, cloud_cover: item.properties["eo:cloud_cover"], epsg: [...new Set(epsgSeen)], grid: { ...g, cols, rows }, layers });
  } catch (e) {
    return json({ ok: false, error: String(e).slice(0, 400) }, 500);
  }
});
