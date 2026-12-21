# Private names and addresses: aliases in the code, real values in the private settings

This repository is public. Private information (internal addresses, host and login names, the owner's site names,
home coordinates, contact details) is **not** kept here. The code and tests carry a neutral alias, and the real value is
read from the private settings file (the checkout's `.env`, which is never committed) or from the environment.

| Setting key | Alias in the code (the default) | What it does | Restart |
|---|---|---|---|
| `VITE_GEV_SITE_NAME` | `Ranch` | name in the map-layer group titles "<name> builds" and "<name> splats" | rebuild (build-time values; a restart alone is not enough) |
| `VITE_GEV_SPLAT_GROUP_NAME` | `Example` | name of the second splat group, "<name> splats" | rebuild (build-time values; a restart alone is not enough) |
| `VITE_GEV_SPLAT_GROUP_PREFIX` | `odm-sp-example-` | layer-id prefix (lower-cased before matching) that files a splat build under that group | rebuild (build-time values; a restart alone is not enough) |
| `VITE_GEV_ACCOUNT_SITE` | `the main site` | "Sign in through <site> to ..." messages (read at call time on the server by `accountSite(env)`) | rebuild (build-time values; a restart alone is not enough) |
| `VITE_GEV_SECURE_URL` | `https://gev.example.com` | the secure address the "point at the sky" message asks for | rebuild (build-time values; a restart alone is not enough) |
| `GEV_COVERAGE_ORIGIN` | unset = nothing served (503 `coverage-unavailable`, no fetch); example `http://203.0.113.103:8791` | required private origin of the coverage proxy (never taken from a request) | yes |
| `GEV_COVERAGE_NAS_ROOT` | `/mnt/example_share/map_builds` | NAS folder of the coverage models (key already existed) | yes |
| `GEV_WAYBACK_CONTACT` | `+https://gev.example.com; admin@example.com` | contact part of the User-Agent sent to the imagery provider | yes |
| `GEV_FISHING_USERS` | unset = the owner login `byrdit` only | logins that may see the fishing-candidates layer | yes |
| `GEV_LOITER_USERS` | unset = the owner login `byrdit` only | logins that may see the loiter-candidates layer (key already existed) | yes |
| `GEV_ODM_ORIGIN` (env or `~/.config/gev/publish_odm_3d.env`) | `http://10.250.0.101:8480/hires` | tile server address used by `scripts/publish_odm_3d.py` | no |
| `GEV_DIR`, `GEV_CELESTRAK_HALT_FILE` | `~/gods-eye-view` | where `scripts/celestrak-halt-check.sh` looks; a cron job runs with its own `HOME`, so set `GEV_DIR` in the crontab (or in the job's environment) or the check looks in the wrong place | no |
| `GEV_QA_PLACE` (or `--place "lat,lon"`) | none: required | place the map is pointed at by `scripts/qa-naip-compare.mjs`; must be covered by a historic aerial and recent NAIP, so it is never written in the repo | no |
| `GEV_QA_BASE_URL` (or the first argument / `--url`) | `http://203.0.113.101:3000` | base URL the browser QA scripts drive (`qa-sky-p4.mjs`, `qa-byrdit-box-drag.mjs`) | no |
| `GEV_QA_LAN_IP` (or `--lan-ip`) | `203.0.113.101` | the host's own LAN address, used by `scripts/qa-sky-p4.mjs` for the plain-http insecure-context check (a short-lived proxy listens there) | no |

Test fixtures use the same kind of aliases: private-range example addresses (`10.250.0.x`), `example.com` names and
shifted coordinates. A real value must never be added to a test; add an alias and, if the code needs the real one, a
setting key in this table.

Browser QA scripts take the host they drive from `GEV_QA_BASE_URL` / `GEV_QA_LAN_IP` (or their arguments); the
placeholders above are documentation-range addresses and only answer if something is actually listening there.

A check keeps it that way: a `pre-push` hook and the hourly `vc-drift-check` run scan the public repositories for the
private patterns and say so in plain words. The pattern list is private and is not in any repository.

## Installing the deploy units from the templates

`deploy/*.service` and their drop-ins are templates: `@GEV_USER@` is the account the unit runs as and `@GEV_HOME@`
is that account's home directory. Substitute them while installing, so no login or home path is written in the
repository:

```sh
sed -e "s/@GEV_USER@/$USER/g" -e "s#@GEV_HOME@#$HOME#g" \
  deploy/gev-wayback-cache-sync.service \
  | sudo tee /etc/systemd/system/gev-wayback-cache-sync.service >/dev/null
# drop-in, only with the optional run-ledger wrapper
sudo mkdir -p /etc/systemd/system/gev-wayback-cache-sync.service.d
sed -e "s/@GEV_USER@/$USER/g" -e "s#@GEV_HOME@#$HOME#g" \
  deploy/gev-wayback-cache-sync.service.d/30-collector-ledger.conf \
  | sudo tee /etc/systemd/system/gev-wayback-cache-sync.service.d/30-collector-ledger.conf >/dev/null
sudo systemctl daemon-reload
```

Run the `sed` as the account the unit runs as (or with `$USER`/`$HOME` set to it); `sudo` alone would substitute
root's values. The timer and the shell scripts in `deploy/` carry no private path and are installed as they are.
