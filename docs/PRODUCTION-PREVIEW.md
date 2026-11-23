# Production preview deployment recipe (S4)

This is a **proposed, not executed** cutover. Code audit is not proof of runtime
parity. Do not start a second production-configured instance against shared
state, change systemd, or deploy until its operator approves a maintenance
window and the gates below pass. Never install dependencies through a worktree
whose `node_modules` links to the live checkout.

## What changes

As inspected, `gods-eye-view.service` runs the Vite **dev** server from
`/home/brandonabyrd/gods-eye-view`, on `0.0.0.0:4173` with `--strictPort`.
Do not assume loopback-only binding: preserve the current bind during cutover
unless the proxy/network path is separately verified and a bind change approved.
The preview command runs a Node/Vite server and the API plugins, not just static
files; it requires the source tree and development dependencies, including Vite.

`server/standalone/vite.config.js` composes the same provider plugins for dev
and preview. `localProviderPlugins` includes the data providers, history tee and
recorder, key isolation and conditional Gemini; their hooks are wired for both
modes. The standalone Byrd-IT plan library, surfaces, coverage, history, basemap
and wayback, MCP, token fallback, and API-not-found are composed too. API
security headers and host checking have both hooks. This is a hook/composition
inspection, not an exhaustive proof of equal responses, side effects, streaming,
websockets, or upstream availability. Existing `src/tooling/previewServing.test.mjs`
exercises selected routes in a fixture; it does not cover the complete standalone
stack. It starts servers, so it was not run during this audit.

Intentional or relevant differences:

- Vite dev defaults to `development` mode and preview defaults to `production`.
  The standalone config calls `loadEnv(mode, root, '')`, so mode-specific env
  files can alter flags, credentials and state paths. Compare effective settings
  securely without printing values, and explicitly reconcile mode before cutover.

- `/api/setup/*` credential editing is dev-only; preview returns the unknown API
  404. Provider Settings cannot manage keys through these endpoints in preview.
  Arrange a secure out-of-band credential-management procedure before cutover.
- `/__conformance/references/` is dev-only; QA registration and several debugging
  globals/timers are disabled in production bundles (`import.meta.env.DEV`).
- Layer-opacity ownership uses `/src/` stack attribution in dev; bundled code
  falls back to conservative ambiguous ownership, potentially leaving an object
  brighter than its owner's setting. Verify actual affected layers in a browser.
- Panel preview serves `dist/panel` statically, unlike dev's panel middleware;
  main build must precede `npm run build:panel`, because the main build clears
  `dist`. Verify panel explicitly if used.
- Basemap/Wayback HTML flags are rewritten from preview's runtime environment;
  `PHOTON_URL` and browser `VITE_*` values are build-time inputs, so build with
  the intended configuration and rebuild when those change. Never expose keys
  in build output, logs, shell history, or deployment documentation.
- Runtime state and source-relative caches are not automatically shared across
  checkouts: for example rail defaults to `<checkout>/.cache/rail-paths`
  (`server/providers/rail.js`). Preserve existing working directory, environment,
  permissions, data and state paths or explicitly map and validate each one.
  Avoid parallel recorder/writer instances against shared state.

## Preparation and build

1. Record the live commit, clean/dirty state, exact unit and drop-ins with
   `git status`, `git rev-parse HEAD`, `systemctl cat gods-eye-view` and
   `systemctl show` (WorkingDirectory/ExecStart/User/EnvironmentFiles); keep a
   protected copy of the unit and deployment rollback artifacts. Do not print
   environment values or secrets. Confirm the desired reviewed changes have been
   merged, and agree which checkout will actually run; this audit worktree is
   shared and is not a deployable release by itself.
2. Verify Node meets `package.json` engines, dependencies are complete, build
   disk space and RAM are sufficient, and the running rail build is finished.
   Do not touch its cache/lock. Do not run `npm ci` or `npm install` with shared
   `node_modules`; use separately provisioned dependencies if needed.
3. Build a reviewed, fixed release in an isolated checkout and output directory
   on the same filesystem, with the intended build-time configuration supplied
   securely. From that checkout run `npm run build`, then, if MCP panel support
   is needed, `npm run build:panel`. Check both exit statuses, `dist/index.html`,
   representative assets and, when needed, `dist/panel/index.html`. A main build
   empties its output directory; never build over a served `dist` in place. Vite
   uses `node_modules/.vite-build` for build cache; avoid concurrent builds
   sharing that directory. Do not copy `.env` into build artifacts.
4. The deploy operator must decide how the tested artifacts, matching source and
   dependencies reach the existing runtime checkout without disturbing its
   runtime state. Preserve a complete old release and the current unit for
   rollback; coordinate atomically switching artifacts during the maintenance
   window. Do not overwrite the running rail path cache. A checkout switch without
   an explicit state/environment migration is **not** safe.

## Pre-cutover gates

On an isolated fixture with non-production state and credentials, run the
existing preview tests and compare dev versus preview using representative API
success/error/unknown responses, headers, host checks, and feature-flag states.
Include Byrd-IT endpoints, MCP and panel, auth/proxy behavior, POST and streaming
paths, recorder lifecycle, rail data and Cesium assets/workers. Verify built
browser interaction, layer opacity and key-management procedure. Do not infer
production parity from route-hook names. If a live-environment smoke test is
needed, plan it to prevent duplicate recorders and external side effects; obtain
approval and use an isolated port/state. No server was started for this audit.

## Cutover and rollback (operator only, after approval)

Once the release and state-preservation plan are approved and verified, save the
existing unit/drop-ins and use a systemd drop-in to replace only `ExecStart`:

```ini
[Service]
ExecStart=
ExecStart=/home/brandonabyrd/gods-eye-view/node_modules/.bin/vite preview --host 0.0.0.0 --port 4173 --strictPort
```

This assumes the reviewed matching source, dependencies, build and original
runtime configuration are in the existing WorkingDirectory. Otherwise revise
and independently review the entire state migration first. Apply through normal
privileged change control, `systemctl daemon-reload`, then restart the service;
watch `systemctl status` and `journalctl -u gods-eye-view`. Validate the real
proxy/basic-auth path, HTML and hashed assets, API status and security headers,
representative configured integrations, feature flags, panel if used, and the
browser globe/worker/layer behavior. Check startup errors and recorder behavior.
`--strictPort` makes a port conflict fail rather than silently change ports.

If a gate fails, restore the saved release and prior unit/drop-in configuration,
including the original dev `ExecStart` and any affected paths/configuration;
run `systemctl daemon-reload` and restart, then verify service, proxy, routes and
logs. Do not remove or roll back persistent data blindly. If a drop-in was newly
created solely for this change, removing it restores the prior unit only if no
other drop-ins were changed. Record the outcome and do not retry until the cause
is understood.
