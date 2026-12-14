-- Needs a Vault secret named functions_anon_key holding the project's anon key
-- (Dashboard > Project Settings > Vault). It is NOT stored in this repo.
create or replace function public.call_feed_function(fn text, body jsonb default '{}'::jsonb)
returns bigint
language sql
security definer
set search_path = public, extensions, net, vault
as $$
  select net.http_post(
    url := 'https://lgpcspznrhzuxadzuvoy.supabase.co/functions/v1/' || fn,
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'functions_anon_key')),
    body := body,
    timeout_milliseconds := 120000);
$$;
revoke execute on function public.call_feed_function(text, jsonb) from public, anon, authenticated;

select cron.schedule('ingest-nws', '25 * * * *', $c$select public.call_feed_function('ingest-nws')$c$);
select cron.schedule('ingest-cimis', '10 14 * * *', $c$select public.call_feed_function('ingest-cimis', '{"days":14}'::jsonb)$c$);
