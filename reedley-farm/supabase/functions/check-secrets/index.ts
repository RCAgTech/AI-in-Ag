import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// Reports the NAMES and rough SHAPE of configured secrets only. Never returns values.
Deno.serve((_req: Request) => {
  const builtin = /^(SUPABASE_|SB_|DENO_|PATH$|HOME$|HOSTNAME$|PORT$|TZ$|VERIFY_JWT$|JWT_|EDGE_RUNTIME|FUNCTIONS_|LD_|RUST_|NPM_|S3_|STORAGE_|LANG$|PWD$|SHLVL$|_$)/;
  const env = Deno.env.toObject();
  const secrets = Object.keys(env).filter((k) => !builtin.test(k)).sort().map((name) => {
    const v = env[name].trim();
    let host: string | null = null;
    try { if (/^https?:\/\//i.test(v)) host = new URL(v).hostname; } catch (_) { /* not a url */ }
    return {
      name,
      length: v.length,
      looks_like_url: host !== null,
      url_host: host,
      has_spaces: /\s/.test(v),
      looks_like_uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
      hex_only: /^[0-9a-f]+$/i.test(v),
    };
  });
  return new Response(JSON.stringify({ secrets }), { headers: { "Content-Type": "application/json" } });
});
