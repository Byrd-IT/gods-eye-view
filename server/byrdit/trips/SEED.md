# Seeding the example trip

The example trip is not added by any code path: it is uploaded once through the
API, as any other client would. Copy the file, never modify the original:

    cp /home/brandonabyrd/.hermes/profiles/audis_assistant/workspace/\
       Orange_Beach_Dec1_2026_Baker40_RunA_GEV.geojson /tmp/OrangeBeach.geojson

## Through the public proxy (a real login, so it gets an owner)

    curl -sS -X POST https://gev.byrd-it.com/api/byrdit/trips \
      -u '<user>:<password>' \
      -H 'X-Requested-With: gev' \
      -H 'Content-Type: application/json' \
      --data-binary @<(node -e '
        const fs = require("node:fs");
        const content = fs.readFileSync("/tmp/OrangeBeach.geojson", "utf8");
        process.stdout.write(JSON.stringify({
          name: "Orange Beach Dec 1 2026 — Baker 40 Run A",
          format: "geojson",
          content,
          meta: { source: "Baker40", run: "A", example: true },
        }));
      ')

## On the server itself (owner `local`)

    cd ~/gev-data 2>/dev/null || true
    curl -sS -X POST http://127.0.0.1:4173/api/byrdit/trips \
      -H 'X-Requested-With: gev' \
      -H 'Content-Type: application/json' \
      --data-binary @/tmp/trip-body.json

A write needs `X-Requested-With: gev` (and, from a browser, a same-origin
`Origin`). From a directly addressed LAN client (http://10.10.99.104:4173) the
proxy sends no login header, so the trip is owned by `local`; only `local` may
later rename or delete it. Check the result with:

    curl -sS http://127.0.0.1:4173/api/byrdit/trips | head -c 400

## The share list (optional)

Sharing reads a names-only array; create it once if the picker should offer
anyone:

    printf '%s\n' '["byrdit"]' > ~/gev-data/trips/users.json

Only login names, never passwords: the server reads nothing else for sharing.
