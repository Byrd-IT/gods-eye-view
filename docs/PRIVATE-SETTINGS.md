# Private names and addresses: aliases in the code, real values in the private settings

This repository is public. Private information (internal addresses, host and login names, the owner's site names,
home coordinates, contact details) is **not** kept here. The code and tests carry a neutral alias, and the real value is
read from the private settings file (the checkout's `.env`, which is never committed) or from the environment.

| Setting key | Alias in the code (the default) | What it does | Restart |
|---|---|---|---|
| `VITE_GEV_SITE_NAME` | `Ranch` | name in the map-layer group titles "<name> builds" and "<name> splats" | yes |
| `VITE_GEV_SPLAT_GROUP_NAME` | `Example` | name of the second splat group, "<name> splats" | yes |
| `VITE_GEV_SPLAT_GROUP_PREFIX` | `odm-sp-example-` | layer-id prefix that files a splat build under that group | yes |
| `VITE_GEV_ACCOUNT_SITE` | `the main site` | "Sign in through <site> to ..." messages | yes |
| `VITE_GEV_SECURE_URL` | `https://gev.example.com` | the secure address the "point at the sky" message asks for | yes |
| `GEV_COVERAGE_ORIGIN` | `http://10.250.0.103:8791` | private origin of the coverage proxy (never taken from a request) | yes |
| `GEV_COVERAGE_NAS_ROOT` | `/mnt/example_share/map_builds` | NAS folder of the coverage models (key already existed) | yes |
| `GEV_WAYBACK_CONTACT` | `+https://gev.example.com; admin@example.com` | contact part of the User-Agent sent to the imagery provider | yes |
| `GEV_FISHING_USERS` | unset = the owner login `byrdit` only | logins that may see the fishing-candidates layer | yes |
| `GEV_LOITER_USERS` | `byrdit,alice` | logins that may see the loiter-candidates layer (key already existed) | yes |
| `GEV_ODM_ORIGIN` (env or `~/.config/gev/publish_odm_3d.env`) | `http://10.250.0.101:8480/hires` | tile server address used by `scripts/publish_odm_3d.py` | no |
| `GEV_DIR`, `GEV_CELESTRAK_HALT_FILE` | `~/gods-eye-view` | where `scripts/celestrak-halt-check.sh` looks | no |

Test fixtures use the same kind of aliases: documentation-style addresses (`10.250.0.x`), `example.com` names and
shifted coordinates. A real value must never be added to a test; add an alias and, if the code needs the real one, a
setting key in this table.

A check keeps it that way: a `pre-push` hook and the hourly `vc-drift-check` run scan the public repositories for the
private patterns and say so in plain words. The pattern list is private and is not in any repository.
