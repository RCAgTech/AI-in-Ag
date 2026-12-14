# Reedley College Farm Water Map

Farm management system for the Reedley College school farm (Fresno County, beside the Kings River). It blends free weather, evapotranspiration, satellite and soil data for water management, heat mapping and seasonal planning.

**Rule for this project:** real numbers only. No placeholder or made-up data on the map.

## What's here

| Folder | What it is |
| --- | --- |
| `web/` | The map page: aerial basemap, satellite overlays (wet/dry, greenness, canopy heat), soil layers, click-probe, paddock drawing and the Watering page. `index.html` loads `aerial.jpg` (USDA NAIP 2024) and `sat.json` (Sentinel-2 / Landsat grids). |
| `supabase/migrations/` | Database schema, Open-Meteo feeds and the scheduled jobs, in the order they were applied. |
| `supabase/functions/` | Edge functions (Deno) that pull outside data. |

## Data feeds

| Feed | Where | Schedule | Key needed |
| --- | --- | --- | --- |
| Open-Meteo forecast + 60 days back | `ingest_open_meteo()` (SQL) | every 6 hours | no |
| Open-Meteo archive (2016 onward) | `ingest_open_meteo_archive()` (SQL) | Mondays | no |
| National Weather Service forecast + alerts | `ingest-nws` | hourly | no |
| CIMIS station 39 (Parlier) + Spatial CIMIS | `ingest-cimis` | daily | `CIMIS_APP_KEY` |
| OpenET actual ET | `ingest-openet` | on demand | `OPENET_API_KEY` |
| Sentinel-2 NDMI/NDVI, Landsat surface temp | `satellite-grid` | on demand | no (Planetary Computer) |
| NAIP aerial photo | `aerial-window` | on demand | no (Planetary Computer) |
| Secret name check (never returns values) | `check-secrets` | on demand | no |

## Live project

- Supabase project: `lgpcspznrhzuxadzuvoy` (FaraoSolutionsLLC org, us-west-1)
- Main tables: `farms`, `blocks`, `observations`, `irrigation_events`, `data_sources`, `nws_forecast_periods`, `weather_alerts`; view `farm_dry_days`

## Secrets (never commit these)

Set in Supabase, not in this repo:

- Edge function secrets: `OPENET_API_KEY`, `CIMIS_APP_KEY` (the function also accepts a secret named `CIMIS Water`)
- Vault secret: `functions_anon_key`, used by scheduled jobs to call the edge functions

## Deploying from this repo

```bash
supabase link --project-ref lgpcspznrhzuxadzuvoy
supabase functions deploy ingest-nws ingest-cimis ingest-openet satellite-grid aerial-window check-secrets
```

The migrations are already applied to the live project. Run `supabase db push` only against a fresh project.

## Not in this repo yet

- A `staging` schema in the live database (OpenStreetMap and soil working tables, plus a helper `staging.svgd`) was built by hand while making the map. Its outputs are already baked into `web/index.html`.

## Still to do

1. Draw the paddocks on the map, press **Copy paddock data**, and load them into `blocks`.
2. Run satellite image updates by paddock.
3. Phase 2: mobile app build.
