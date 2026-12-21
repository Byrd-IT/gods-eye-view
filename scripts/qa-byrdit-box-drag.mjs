#!/usr/bin/env node
/* Byrd-IT box-drag regression gate (card t_482c0d7e).
 *
 * Drawing a box in GEV must never move the map. This drives the REAL page
 * with REAL pointer input (mouse presses, and touch through CDP
 * Input.dispatchTouchEvent) in the Byrd-IT box tools (CAPTURE, SPLAT build areas, TOOLS > Draw Box; the Recent imagery / drone-plan boxes share the splat-areas tool) and fails when the
 * camera moves or no region results:
 *
 *   control   an UNARMED drag must move the camera (proves the gate can see it)
 *   capture   CAPTURE button -> region overlay -> drag a box (mouse, phone touch)
 *   draw box  TOOLS -> Draw -> Box shape -> drag (mouse, phone touch)
 *   areas     SPLAT TOOLS -> Show build areas -> Draw box -> drag (mouse, phone touch)
 *
 * Runs on S3 (Tesla P4; owner GPU rule: aborts when the renderer is not the
 * P4) against a built GEV, normally the live service or a worktree preview:
 *
 *   node scripts/qa-byrdit-box-drag.mjs [base-url] [out-dir]
 *
 * Env: GEV_QA_USER (X-GEV-User, default byrdit = the owner), GEV_QA_BASE_URL
 * (base URL when no argument is given), PLAYWRIGHT_MODULE (path to
 * playwright/index.mjs when `playwright` is not resolvable). Nothing is saved
 * or sent: the capture is cancelled before Send and the area draft is
 * discarded. Exit 0 = all pass, 1 = a check failed, 2 = could not run.
 */
import { mkdirSync, writeFileSync } from 'node:fs';

// The base URL is private (a real host on the real network), so it is never
// written here: give it as the first argument or in GEV_QA_BASE_URL. The
// fallback is a documentation-range placeholder. `?welcome=0` skips the
// first-launch dialog unless the caller gave a query string already.
const rawBase =
  process.argv[2] || process.env.GEV_QA_BASE_URL || 'http://203.0.113.101:3000';
const BASE = /[?&]/.test(rawBase)
  ? rawBase
  : `${rawBase.replace(/\/+$/, '')}/?welcome=0`;
const OUT = process.argv[3] || './qa-artifacts/box-drag';
const USER = process.env.GEV_QA_USER || 'byrdit';
mkdirSync(OUT, { recursive: true });

const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || 'playwright'
);
/* Self-test (GEV_QA_MUTANT): puts a known fault into the page so the gate can be
 * seen to fail. overlay-passthrough = the capture overlay stops owning the
 * pointer (the three capture checks must fail). */
const MUTANT = process.env.GEV_QA_MUTANT || '';
const results = [];
const note = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`);
};

const browser = await chromium.launch({
  headless: true,
  args: [
    '--use-gl=angle',
    '--use-angle=gl-egl',
    '--ignore-gpu-blocklist',
    '--enable-gpu',
    '--no-sandbox',
  ],
});

/** A page with the owner identity on same-origin requests only (fonts stay CORS-clean). */
async function open(kind) {
  const phone = kind === 'phone';
  const ctx = await browser.newContext({
    viewport: phone
      ? { width: 390, height: 844 }
      : { width: 1366, height: 768 },
    ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}),
  });
  await ctx.route(new URL(BASE).origin + '/**', (route) =>
    route.continue({
      headers: { ...route.request().headers(), 'x-gev-user': USER },
    }),
  );
  const page = await ctx.newPage();
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 120000 });
  const gl = await page.evaluate(() => {
    const g = document.createElement('canvas').getContext('webgl2');
    const d = g?.getExtension('WEBGL_debug_renderer_info');
    return d ? String(g.getParameter(d.UNMASKED_RENDERER_WEBGL)) : 'none';
  });
  if (!/Tesla P4\b/i.test(gl)) {
    console.log(
      `ABORT: renderer is "${gl}", not the Tesla P4 (owner GPU rule)`,
    );
    await browser.close();
    process.exit(2);
  }
  await page.waitForFunction(
    () =>
      window.__godsEyeView &&
      document.getElementById('loading-screen')?.classList.contains('hidden'),
    null,
    { timeout: 180000 },
  );
  await page.waitForTimeout(4000);
  if (MUTANT === 'overlay-passthrough') {
    await page.addStyleTag({
      content:
        '.gev-capture-select, .gev-capture-select * { pointer-events: none !important; }',
    });
  }
  await page
    .getByRole('button', { name: 'NOT NOW' })
    .click({ timeout: 2000 })
    .catch(() => {});
  // The example site at street scale looking straight down: ground under every press.
  await page.evaluate(() => {
    const c = window.__godsEyeView.viewer.camera;
    const lon = (-95.6 * Math.PI) / 180;
    const lat = (32.6 * Math.PI) / 180;
    const h = 3000;
    const e2 = 0.00669437999014;
    const N = 6378137 / Math.sqrt(1 - e2 * Math.sin(lat) ** 2);
    const P = c.position.constructor;
    c.setView({
      destination: new P(
        (N + h) * Math.cos(lat) * Math.cos(lon),
        (N + h) * Math.cos(lat) * Math.sin(lon),
        (N * (1 - e2) + h) * Math.sin(lat),
      ),
      orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
    });
  });
  await page.waitForTimeout(5000);
  return { ctx, page, phone, gl };
}

const camera = (page) =>
  page.evaluate(() => {
    const c = window.__godsEyeView.viewer.camera;
    return [
      c.positionWC.x,
      c.positionWC.y,
      c.positionWC.z,
      c.heading,
      c.pitch,
    ].map(Number);
  });
const moved = (a, b) =>
  a.some((v, i) => Math.abs(v - b[i]) > 1e-7 * Math.max(1, Math.abs(v)));

/** One press-drag-release with the real input device of the page. */
async function drag(h, from, to) {
  const { page, phone, ctx } = h;
  const steps = 12;
  const at = (i) => [
    from[0] + ((to[0] - from[0]) * i) / steps,
    from[1] + ((to[1] - from[1]) * i) / steps,
  ];
  if (!phone) {
    await page.mouse.move(...from);
    await page.mouse.down();
    await page.waitForTimeout(150);
    for (let i = 1; i <= steps; i++) {
      await page.mouse.move(...at(i));
      // No pause after the last step: a finger lifts right after its last move.
      if (i < steps) await page.waitForTimeout(30);
    }
    await page.mouse.up();
  } else {
    const cdp = await ctx.newCDPSession(page);
    const touch = (type, p) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: type === 'touchEnd' ? [] : [{ x: p[0], y: p[1], id: 1 }],
      });
    await touch('touchStart', from);
    await page.waitForTimeout(150);
    for (let i = 1; i <= steps; i++) {
      await touch('touchMove', at(i));
      // No pause after the last step: a finger lifts right after its last move.
      if (i < steps) await page.waitForTimeout(30);
    }
    await touch('touchEnd');
    await cdp.detach().catch(() => {});
  }
  await page.waitForTimeout(1500);
}

/** Presses near the top of a horizon-level view: sky, nothing to pick. */
const SKY_POINTS = {
  desktop: [
    [450, 40],
    [780, 260],
  ],
  phone: [
    [90, 40],
    [300, 240],
  ],
};
const POINTS = {
  desktop: [
    [450, 260],
    [780, 480],
  ],
  phone: [
    [90, 250],
    [300, 450],
  ],
};

async function control(kind, sky = false) {
  const h = await open(kind);
  if (sky) {
    await h.page.evaluate(() => {
      const c = window.__godsEyeView.viewer.camera;
      c.setView({ orientation: { heading: 0, pitch: -0.03, roll: 0 } });
    });
    await h.page.waitForTimeout(3000);
  }
  const before = await camera(h.page);
  await drag(h, ...(sky ? SKY_POINTS : POINTS)[kind]);
  const after = await camera(h.page);
  note(
    `control${sky ? ' (sky press)' : ''} (${kind}): an unarmed drag moves the camera`,
    moved(before, after),
    'without this the gate is blind',
  );
  await h.ctx.close();
}

async function capture(kind) {
  const h = await open(kind);
  const { page } = h;
  await page.waitForSelector('#gev-capture-button', { timeout: 60000 });
  await page.evaluate(() =>
    document.getElementById('gev-capture-button').click(),
  );
  await page.waitForSelector('.gev-capture-select', { timeout: 60000 });
  await page.waitForTimeout(500);
  const [from, to] = POINTS[kind];
  const top = await page.evaluate(
    ([x, y]) => document.elementFromPoint(x, y)?.className?.toString() ?? '',
    from,
  );
  const popoverBefore = await page.evaluate(
    () => document.querySelector('.gev-capture-popover')?.textContent ?? '',
  );
  const before = await camera(page);
  await drag(h, from, to);
  const after = await camera(page);
  await page
    .waitForFunction(
      () =>
        /Selected area: box/.test(
          document.querySelector('.gev-capture-popover')?.textContent ?? '',
        ),
      null,
      { timeout: 20000 },
    )
    .catch(() => {});
  const popover = await page.evaluate(
    () =>
      document
        .querySelector('.gev-capture-popover')
        ?.textContent.replace(/\s+/g, ' ') ?? '',
  );
  const tag = `capture (${kind})`;
  note(
    `${tag}: the overlay owns the press point`,
    /gev-capture-select-stage/.test(top),
    top,
  );
  note(
    `${tag}: the camera does not move`,
    !moved(before, after),
    moved(before, after)
      ? `before=${before.map((v) => v.toPrecision(10))} after=${after.map((v) => v.toPrecision(10))}`
      : '',
  );
  note(
    `${tag}: a box region results`,
    /Selected area: box/.test(popover) &&
      !/Selected area: box/.test(popoverBefore),
    popover.slice(0, 80),
  );
  await page.evaluate(() =>
    [...document.querySelectorAll('.gev-capture-popover button')]
      .find((b) => b.textContent.trim() === 'Cancel')
      ?.click(),
  );
  await h.ctx.close();
}

async function areas(kind, sky = false) {
  const h = await open(kind);
  const { page, phone } = h;
  const tag = `areas${sky ? ' pressed in the sky' : ''} (${kind})`;
  if (!phone) {
    await page.click('.ui-rail__item[aria-label="SPLAT TOOLS"]');
    await page.waitForTimeout(800);
    await page.getByRole('button', { name: 'Show build areas' }).click();
    await page
      .getByRole('button', { name: 'Draw box' })
      .waitFor({ state: 'visible', timeout: 60000 });
    await page.getByRole('button', { name: 'Draw box' }).click();
  } else {
    // The phone shell keeps the card in a sheet: arm it through the DOM, then
    // close the sheet by its backdrop like a finger would, and draw on the map.
    await page.locator('#mobile-tab-bar button', { hasText: 'Layers' }).tap();
    await page.waitForTimeout(800);
    await page.evaluate(() =>
      [...document.querySelectorAll('button')]
        .find((b) => /Show build areas/.test(b.textContent))
        ?.click(),
    );
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('button')].some(
          (b) => b.textContent.trim() === 'Draw box' && !b.disabled,
        ),
      null,
      { timeout: 60000 },
    );
    await page.evaluate(() =>
      [...document.querySelectorAll('button')]
        .find((b) => b.textContent.trim() === 'Draw box')
        ?.click(),
    );
    await page.waitForTimeout(800);
    if (
      await page.evaluate(
        () =>
          (document
            .getElementById('mobile-sheet-backdrop')
            ?.getBoundingClientRect().width ?? 0) > 0,
      )
    )
      await page.touchscreen.tap(195, 200);
    await page.waitForTimeout(1000);
  }
  const armed = await page.evaluate(() =>
    document.body.classList.contains('gev-drone-box'),
  );
  note(`${tag}: Draw box is armed`, armed);
  if (sky) {
    await page.evaluate(() => {
      const c = window.__godsEyeView.viewer.camera;
      c.setView({ orientation: { heading: 0, pitch: -0.03, roll: 0 } });
    });
    await page.waitForTimeout(3000);
  }
  const statusText = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[role=status]')]
        .map((e) => e.textContent.trim())
        .filter((t) => /acres drawn/i.test(t))
        .join(' / '),
    );
  const liveBefore = await statusText();
  const ownsPress = await page.evaluate(
    ([x, y]) =>
      document.elementFromPoint(x, y) === window.__godsEyeView.viewer.canvas,
    (sky ? SKY_POINTS : POINTS)[kind][0],
  );
  note(`${tag}: the press lands on the map canvas`, ownsPress);
  const before = await camera(page);
  await drag(h, ...(sky ? SKY_POINTS : POINTS)[kind]);
  const after = await camera(page);
  const live = await statusText();
  note(
    `${tag}: the camera does not move`,
    !moved(before, after),
    moved(before, after)
      ? `before=${before.map((v) => v.toPrecision(10))} after=${after.map((v) => v.toPrecision(10))}`
      : '',
  );
  if (!sky)
    note(
      `${tag}: a box region results`,
      /acres drawn/i.test(live) && live !== liveBefore,
      live,
    );
  await page.evaluate(() =>
    [...document.querySelectorAll('.gev-splat-areas button')]
      .find((b) => b.textContent.trim() === 'Discard')
      ?.click(),
  );
  await h.ctx.close();
}

/** TOOLS > Draw with the Box shape chosen (upstream draw tool, drag = box). */
async function drawBox(kind, sky = false) {
  const h = await open(kind);
  const { page, phone } = h;
  const tag = `draw box${sky ? ' pressed in the sky' : ''} (${kind})`;
  if (!phone) {
    await page.click('.ui-rail__item[aria-label="TOOLS"]');
    await page.waitForTimeout(1000);
    await page.click('#draw-toggle');
    await page.waitForSelector('button[aria-label="Box"]', { timeout: 30000 });
    await page.click('button[aria-label="Box"]');
  } else {
    await page.locator('#mobile-tab-bar button', { hasText: 'Layers' }).tap();
    await page.waitForTimeout(800);
    await page.evaluate(() => document.getElementById('draw-toggle')?.click());
    await page.waitForSelector('button[aria-label="Box"]', {
      state: 'attached',
      timeout: 30000,
    });
    await page.evaluate(() =>
      document.querySelector('button[aria-label="Box"]')?.click(),
    );
    await page.waitForTimeout(800);
    if (
      await page.evaluate(
        () =>
          (document
            .getElementById('mobile-sheet-backdrop')
            ?.getBoundingClientRect().width ?? 0) > 0,
      )
    )
      await page.touchscreen.tap(195, 200);
    await page.waitForTimeout(1000);
  }
  const armed = await page.evaluate(
    () =>
      document.body.classList.contains('gev-drawing') &&
      document
        .querySelector('button[aria-label="Box"]')
        ?.getAttribute('aria-checked') === 'true',
  );
  note(`${tag}: Draw is on with the Box shape`, armed);
  if (sky) {
    // Look at the horizon so the press lands on sky: no ground under it.
    await page.evaluate(() => {
      const c = window.__godsEyeView.viewer.camera;
      c.setView({ orientation: { heading: 0, pitch: -0.03, roll: 0 } });
    });
    await page.waitForTimeout(3000);
  }
  const idsBefore = await page.evaluate(() =>
    (window.__godsEyeView.annotations?.list?.() ?? []).map((m) => m.id),
  );
  const marksBefore = idsBefore.length;
  const ownsPress = await page.evaluate(
    ([x, y]) =>
      document.elementFromPoint(x, y) === window.__godsEyeView.viewer.canvas,
    (sky ? SKY_POINTS : POINTS)[kind][0],
  );
  note(`${tag}: the press lands on the map canvas`, ownsPress);
  const before = await camera(page);
  await drag(h, ...(sky ? SKY_POINTS : POINTS)[kind]);
  const after = await camera(page);
  note(
    `${tag}: the camera does not move`,
    !moved(before, after),
    moved(before, after)
      ? `before=${before.map((v) => v.toPrecision(10))} after=${after.map((v) => v.toPrecision(10))}`
      : '',
  );
  const marks = await page.evaluate(
    () => window.__godsEyeView.annotations?.list?.() ?? [],
  );
  if (!sky)
    note(
      `${tag}: a box region results`,
      marks.length > marksBefore,
      `annotations ${marksBefore} -> ${marks.length}`,
    );
  // Remove only the mark this run drew, never one that was already there.
  await page.evaluate((keep) => {
    const a = window.__godsEyeView.annotations;
    for (const m of a.list?.() ?? [])
      if (!keep.includes(m.id)) a.remove?.(m.id);
  }, idsBefore);
  await h.ctx.close();
}

try {
  // GEV_QA_ONLY (capture|areas|draw) narrows the tool scenarios; the camera
  // controls (mouse AND touch) always run first so the gate is never blind.
  const ONLY = process.env.GEV_QA_ONLY || '';
  const scenarios = {
    capture: [() => capture('desktop'), () => capture('phone')],
    areas: [
      () => areas('desktop'),
      () => areas('phone'),
      () => areas('desktop', true),
      () => areas('phone', true),
    ],
    draw: [
      () => drawBox('desktop'),
      () => drawBox('phone'),
      () => drawBox('desktop', true),
      () => drawBox('phone', true),
    ],
  };
  if (ONLY && !scenarios[ONLY]) {
    console.log(
      `ABORT: GEV_QA_ONLY must be one of ${Object.keys(scenarios).join('|')}, got "${ONLY}"`,
    );
    process.exit(2);
  }
  const runs = [
    () => control('desktop'),
    () => control('phone'),
    () => control('desktop', true),
    () => control('phone', true),
    ...Object.entries(scenarios)
      .filter(([k]) => !ONLY || k === ONLY)
      .flatMap(([, v]) => v),
  ];
  for (const run of runs) {
    try {
      await run();
    } catch (error) {
      note(
        'scenario ran to the end',
        false,
        String(error?.message ?? error).split('\n')[0],
      );
    }
  }
} finally {
  await browser.close();
}
if (!results.length) {
  console.log('ABORT: no checks ran');
  process.exit(2);
}
const failed = results.filter((r) => !r.ok);
writeFileSync(
  `${OUT}/report.json`,
  JSON.stringify(
    { base: BASE, at: new Date().toISOString(), results },
    null,
    1,
  ),
);
console.log(
  `\n${results.length - failed.length}/${results.length} checks passed`,
);
process.exit(failed.length ? 1 : 0);
