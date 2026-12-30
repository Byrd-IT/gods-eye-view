import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import {
  celestrakProxy,
  rocketLaunchesProxy,
} from 'gods-eye-view/server/providers/space';
import { gunzipSync } from 'node:zlib';
import {
  amateurElementSetsUrl,
  celestrakOmmUrl,
  celestrakTleUrl,
  launchLibraryRecentUrl,
  launchLibraryUpcomingUrl,
} from 'gods-eye-view/sources/space';
import { createLaunchSource } from 'gods-eye-view/layers/launches/source';

/** A CelesTrak OMM JSON body, the shape the proxy now fetches. */
const OMM =
  '[{"OBJECT_NAME":"ISS (ZARYA)","NORAD_CAT_ID":25544,"EPOCH":"2026-10-16T18:57:11.728512"}]';

function install(plugin, preview = false) {
  const routes = new Map();
  plugin[preview ? 'configurePreviewServer' : 'configureServer']({
    middlewares: {
      use(route, handler) {
        routes.set(route, handler);
      },
    },
  });
  return async (route, url = '/', method = 'GET', headers = {}) => {
    const res = {
      headersSent: false,
      headers: {},
      writeHead(status, headers) {
        Object.assign(this, { status, headers, headersSent: true });
      },
      // The same-site gates answer 403 through statusCode + setHeader.
      setHeader(name, value) {
        this.headers[name] = value;
      },
      end(body) {
        this.body = body;
        this.status ??= this.statusCode;
      },
    };
    await routes.get(route)({ url, method, headers, socket: {} }, res);
    return res;
  };
}
function isolateDisk(t) {
  t.mock.method(fsp, 'readFile', async () => {
    throw Error('no cache');
  });
  t.mock.method(fsp, 'stat', async () => {
    throw Error('no cache');
  });
  t.mock.method(fsp, 'mkdir', async () => {});
  t.mock.method(fsp, 'writeFile', async () => {});
  t.mock.method(fsp, 'rename', async () => {});
}

/** Disk mock that keeps written files (the halt latch lives on disk) readable. */
function haltableDisk(t) {
  const disk = new Map();
  t.mock.method(fsp, 'writeFile', async (file, text) => {
    disk.set(String(file), String(text));
  });
  t.mock.method(fsp, 'readFile', async (file) => {
    if (disk.has(String(file))) return disk.get(String(file));
    throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
  });
  return disk;
}

/** A response that streams 1 MiB chunks of `text` well past every cap, then ends. */
function oversizedResponse(text) {
  const state = { pulled: 0, cancelled: false };
  const chunk = new TextEncoder().encode(
    text.repeat(Math.ceil((1 << 20) / text.length)),
  );
  const response = new Response(
    new ReadableStream(
      {
        pull(controller) {
          if (++state.pulled > 40) controller.close();
          else controller.enqueue(chunk);
        },
        cancel() {
          state.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    ),
  );
  return { response, state };
}

test('portable requests keep fixed origins, encode group data and preserve the 30-day UTC window', () => {
  const tle = celestrakTleUrl('stations&FORMAT=json');
  assert.equal(tle.origin, 'https://celestrak.org');
  assert.equal(tle.pathname, '/NORAD/elements/gp.php');
  assert.equal(tle.searchParams.get('GROUP'), 'stations&FORMAT=json');
  assert.equal(tle.searchParams.get('FORMAT'), 'csv');
  const omm = celestrakOmmUrl('stations&FORMAT=tle');
  assert.equal(omm.origin, 'https://celestrak.org');
  assert.equal(omm.pathname, '/NORAD/elements/gp.php');
  assert.equal(omm.searchParams.get('GROUP'), 'stations&FORMAT=tle');
  assert.equal(omm.searchParams.get('FORMAT'), 'json');
  assert.equal(
    amateurElementSetsUrl('classfd').href,
    'https://www.mmccants.org/tles/classfd.zip',
  );
  assert.equal(
    amateurElementSetsUrl('../x?y').origin,
    'https://www.mmccants.org',
  );
  const end = new Date('2026-03-01T12:34:56.000Z');
  const url = launchLibraryRecentUrl(end);
  assert.equal(url.origin, 'https://ll.thespacedevs.com');
  assert.equal(url.pathname, '/2.3.0/launches/');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    net__gte: '2026-01-30T12:34:00.000Z',
    net__lte: '2026-03-01T12:34:00.000Z',
    limit: '100',
    mode: 'detailed',
  });
  assert.equal(end.toISOString(), '2026-03-01T12:34:56.000Z');
  const ahead = launchLibraryUpcomingUrl(end);
  assert.equal(ahead.pathname, '/2.3.0/launches/');
  assert.deepEqual(Object.fromEntries(ahead.searchParams), {
    net__gte: '2026-03-01T12:34:00.000Z',
    net__lte: '2026-03-31T12:34:00.000Z',
    ordering: 'net',
    limit: '100',
    mode: 'normal',
  });
});

test('upcoming launches are a feed of their own, with a cache apart from the recent ones', async (t) => {
  isolateDisk(t);
  const asked = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const kind = url.searchParams.has('ordering') ? 'upcoming' : 'recent';
    asked.push(kind);
    return Response.json({ results: [{ id: kind }] });
  });
  const request = install(rocketLaunchesProxy(), false);
  for (const [path, kind] of [
    ['/upcoming', 'upcoming'],
    ['/', 'recent'],
    ['/upcoming', 'upcoming'],
    ['/', 'recent'],
  ])
    assert.equal(
      JSON.parse((await request('/api/launches', path)).body).results[0].id,
      kind,
    );
  assert.deepEqual(asked, ['upcoming', 'recent']);
});

test('exported CelesTrak plugin coalesces GP CSV refreshes, retains stale data, and reads disk in a new instance', async (t) => {
  isolateDisk(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'warn', () => {});
  const csv =
    'OBJECT_NAME,OBJECT_ID,EPOCH,MEAN_MOTION\r\nISS (ZARYA),1998-067A,2026-09-19T00:00:00.000000,15.5';
  let calls = 0,
    release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls++;
    assert.equal(new URL(url).searchParams.get('GROUP'), 'stations');
    assert.equal(new URL(url).searchParams.get('FORMAT'), 'csv');
    await gate;
    return new Response(csv);
  });
  const request = install(celestrakProxy());
  assert.equal((await request('/api/celestrak', '/../bad')).status, 400);
  assert.equal(calls, 0);
  const first = request('/api/celestrak', '/stations');
  const second = request('/api/celestrak', '/stations');
  release();
  for (const res of await Promise.all([first, second]))
    assert.equal(res.body, csv);
  assert.equal(calls, 1);
  assert.equal(
    (await request('/api/celestrak', '/stations')).headers['x-tle-cache'],
    'HIT',
  );
  now += 6 * 3600_000;
  t.mock.method(globalThis, 'fetch', async () => new Response('not a TLE'));
  assert.equal(
    (await request('/api/celestrak', '/stations')).headers['x-tle-cache'],
    'STALE-ERROR',
  );
  // CelesTrak answers JSON errors too: no records means no refresh.
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: 'throttled' }),
  );
  now += 61_000;
  assert.equal(
    (await request('/api/celestrak', '/stations')).headers['x-tle-cache'],
    'STALE-ERROR',
  );
  // Nor does a body cut off partway through its first record replace the
  // good copy (the header alone is not a catalog).
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(csv.slice(0, csv.indexOf('\r\n') + 8)),
  );
  now += 61_000;
  const stale = await request('/api/celestrak', '/stations');
  assert.equal(stale.body, csv);
  assert.equal(stale.headers['x-tle-cache'], 'STALE-ERROR');
  t.mock.method(fsp, 'readFile', async () =>
    JSON.stringify({ at: now, body: csv }),
  );
  t.mock.method(globalThis, 'fetch', async () => {
    throw Error('fresh disk must prevent fetch');
  });
  const disk = await install(celestrakProxy())('/api/celestrak', '/stations');
  assert.equal(disk.headers['x-tle-cache'], 'HIT');
  assert.equal(disk.body, csv);
});

test('CelesTrak answers 502 to an oversized body without caching it, then halts', async (t) => {
  // Byrd-IT fork: an oversized body is a failed refresh, so the halt latch
  // (CelesTrak usage policy) is written and CelesTrak is not asked again.
  isolateDisk(t);
  // The halt latch lives on disk: keep what is written readable.
  const disk = new Map();
  t.mock.method(fsp, 'writeFile', async (file, text) => {
    disk.set(String(file), String(text));
  });
  t.mock.method(fsp, 'readFile', async (file) => {
    if (disk.has(String(file))) return disk.get(String(file));
    throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
  });
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async () => {
    const oversized = oversizedResponse(OMM);
    bodies.push(oversized.state);
    return oversized.response;
  });
  const request = install(celestrakProxy());
  const first = await request('/api/celestrak', '/stations');
  assert.equal(first.status, 502);
  assert.equal(bodies[0].cancelled, true);
  assert.ok(bodies[0].pulled <= 17, 'reading stops at the 16 MiB cap');
  const written = fsp.writeFile.mock.calls.map((call) =>
    String(call.arguments[0]).split(/[\\/]/).pop(),
  );
  assert.ok(written.length > 0, 'the halt latch is written');
  assert.ok(
    written.every((name) => name === 'celestrak-HALT.json'),
    `no cache file is written: ${written.join(', ')}`,
  );
  const second = await request('/api/celestrak', '/stations');
  assert.equal(second.status, 503, 'halted, nothing cached to serve');
  assert.equal(bodies.length, 1, 'halted: CelesTrak is not asked again');
});

for (const preview of [false, true])
  test(`exported launch plugin preserves optional server auth and cache in ${preview ? 'preview' : 'development'}`, async (t) => {
    isolateDisk(t);
    const prior = process.env.LL2_API_TOKEN;
    t.after(() => {
      if (prior === undefined) delete process.env.LL2_API_TOKEN;
      else process.env.LL2_API_TOKEN = prior;
    });
    process.env.LL2_API_TOKEN = ' fixture-token ';
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      calls++;
      assert.equal(url.searchParams.get('limit'), '100');
      assert.equal(options.headers.Authorization, 'Token fixture-token');
      return Response.json({ results: [{ id: 'launch-fixture' }] });
    });
    const request = install(rocketLaunchesProxy(), preview);
    assert.equal((await request('/api/launches', '/', 'POST')).status, 405);
    const first = await request('/api/launches');
    assert.equal(first.headers['X-GEV-Cache'], 'MISS');
    assert.doesNotMatch(first.body, /fixture-token/);
    const hit = await request('/api/launches');
    assert.equal(hit.headers['X-GEV-Cache'], 'HIT');
    assert.equal(hit.body, first.body);
    assert.equal(calls, 1);
  });

const GP_CSV =
  'OBJECT_NAME,OBJECT_ID,EPOCH,MEAN_MOTION\r\nISS (ZARYA),1998-067A,2026-09-19T00:00:00.000000,15.5';

test('CelesTrak gates groups; a refused refresh serves the cached GP CSV stale, latches the halt and asks no group again', async (t) => {
  // Byrd-IT fork: the CelesTrak usage-policy halt latch replaces upstream's
  // Retry-After cooldown. A refusal stops every group until an operator
  // clears the latch (deletes celestrak-HALT.json).
  isolateDisk(t);
  const disk = haltableDisk(t);
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  let fail = false;
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (fail)
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { status: 403, headers: { 'Retry-After': '90' } },
      );
    return new Response(GP_CSV);
  });
  const request = install(celestrakProxy());
  assert.equal(
    (await request('/api/celestrak', '/not-a-supported-group')).status,
    400,
  );
  assert.equal(calls, 0);
  const first = await request('/api/celestrak', '/stations');
  assert.equal(first.headers['x-tle-cache'], 'MISS');
  now += 7 * 3600000;
  fail = true;
  const stale = await request('/api/celestrak', '/stations');
  assert.equal(stale.status, 200);
  assert.equal(stale.body, first.body);
  assert.equal(stale.headers['x-tle-cache'], 'STALE-ERROR');
  assert.ok(stale.headers['X-TLE-Cached-At']);
  assert.equal(cancelled, true);
  const halted = await request('/api/celestrak', '/stations');
  assert.equal(halted.status, 200);
  assert.equal(halted.headers['x-tle-cache'], 'STALE-HALTED');
  const other = await request('/api/celestrak', '/visual');
  assert.equal(other.status, 503);
  assert.equal(other.headers['x-tle-cache'], 'HALTED');
  assert.equal(calls, 2, 'halted: no group is asked again');
  // An operator clears the latch.
  for (const file of [...disk.keys()])
    if (/celestrak-HALT\.json$/.test(file)) disk.delete(file);
  fail = false;
  assert.equal((await request('/api/celestrak', '/visual')).status, 200);
  assert.equal(calls, 3);
});

test('launch proxy honors Retry-After, preserves stale dates and recovers', async (t) => {
  isolateDisk(t);
  t.mock.method(console, 'warn', () => {});
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const kind of ['launches']) {
    for (const retryAfter of ['90', new Date(now + 90000).toUTCString()]) {
      let calls = 0;
      let fail = false;
      let cancelled = false;
      t.mock.method(globalThis, 'fetch', async () => {
        calls++;
        if (fail)
          return new Response(
            new ReadableStream({
              cancel() {
                cancelled = true;
              },
            }),
            {
              status: kind === 'tle' ? 403 : 429,
              headers: { 'Retry-After': retryAfter },
            },
          );
        return new Response(kind === 'tle' ? OMM : '{"results":[]}');
      });
      const request = install(
        kind === 'tle' ? celestrakProxy() : rocketLaunchesProxy(),
      );
      const route = kind === 'tle' ? '/api/celestrak' : '/api/launches';
      const url = kind === 'tle' ? '/stations' : '/';
      if (kind === 'tle') {
        assert.equal(
          (await request(route, '/not-a-supported-group')).status,
          400,
        );
        assert.equal(calls, 0);
      }
      const first = await request(route, url);
      now += 7 * 3600000;
      // Recompute the HTTP-date relative to the clock at the failed refresh.
      const originalFetch = globalThis.fetch;
      t.mock.method(globalThis, 'fetch', async (...args) => {
        const response = await originalFetch(...args);
        if (fail && !/^\d+$/.test(retryAfter))
          response.headers.set(
            'Retry-After',
            new Date(now + 90000).toUTCString(),
          );
        return response;
      });
      fail = true;
      const stale = await request(route, url);
      assert.equal(stale.status, 200);
      assert.equal(stale.body, first.body);
      assert.equal(stale.headers['Retry-After'], '90');
      assert.ok(
        stale.headers[kind === 'tle' ? 'X-TLE-Cached-At' : 'X-GEV-Cached-At'],
      );
      assert.equal(cancelled, true);
      await request(route, url);
      if (kind === 'tle')
        assert.equal((await request(route, '/visual')).status, 502);
      assert.equal(calls, 2, 'cooldown applies across TLE groups');
      now += 91000;
      fail = false;
      assert.equal((await request(route, url)).status, 200);
      assert.equal(calls, 3);
    }
  }
});

test('Space Missions reads the active catalog through the real proxy while unknown groups stay rejected', async (t) => {
  isolateDisk(t);
  const tle = GP_CSV;
  const fetched = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    fetched.push(new URL(url).searchParams.get('GROUP'));
    return new Response(tle);
  });
  const request = install(celestrakProxy());
  // Route the browser source's real request into the middleware.
  const source = createLaunchSource({
    fetchImpl: async (url) => {
      const prefix = '/api/celestrak';
      assert.ok(url.startsWith(`${prefix}/`));
      const res = await request(prefix, url.slice(prefix.length));
      return new Response(res.body, { status: res.status });
    },
  });
  assert.equal(await source.getActiveTle(), tle);
  assert.deepEqual(fetched, ['active']);
  for (const group of ['/not-a-group', '/active-extra', '/../active'])
    assert.equal((await request('/api/celestrak', group)).status, 400);
  assert.deepEqual(fetched, ['active'], 'rejected groups never reach upstream');
});

test('SATCAT is proxied per core group for a day, separately from TLEs, and served stale on failure', async (t) => {
  isolateDisk(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'warn', () => {});
  const csv =
    'OBJECT_NAME,OBJECT_ID,NORAD_CAT_ID,OBJECT_TYPE,OPS_STATUS_CODE,OWNER\nSL-16 R/B,1992-093B,22285,R/B,,CIS\n';
  const fetched = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const parsed = new URL(url);
    fetched.push(`${parsed.pathname}?${parsed.searchParams.get('GROUP')}`);
    return new Response(csv);
  });
  const written = [];
  t.mock.method(fsp, 'rename', async (temporary, file) => {
    assert.ok(temporary.startsWith(file + '.') && temporary.endsWith('.tmp'));
    written.push(String(file).split(/[\\/]/).pop());
  });
  const request = install(celestrakProxy());
  for (const group of ['/starlink', '/active', '/../visual', '/nope'])
    assert.equal(
      (await request('/api/celestrak-satcat', group)).status,
      400,
      group,
    );
  assert.deepEqual(fetched, [], 'rejected groups never reach upstream');

  const first = await request('/api/celestrak-satcat', '/visual');
  assert.equal(first.status, 200);
  assert.equal(first.body, csv);
  assert.equal(first.headers['x-satcat-cache'], 'MISS');
  assert.deepEqual(fetched, ['/satcat/records.php?visual']);
  assert.deepEqual(
    written,
    ['celestrak-satcat-visual.json'],
    'its own disk cache',
  );

  now += 23 * 3600_000;
  assert.equal(
    (await request('/api/celestrak-satcat', '/visual')).headers[
      'x-satcat-cache'
    ],
    'HIT',
    'a day-long cache, unlike the 6 h TLEs',
  );
  now += 2 * 3600_000;
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('<html>busy</html>'),
  );
  const stale = await request('/api/celestrak-satcat', '/visual');
  assert.equal(stale.body, csv, 'an error page never replaces good records');
  assert.equal(stale.headers['x-satcat-cache'], 'STALE-ERROR');
});

test('a SATCAT failure halts every CelesTrak request, reported once, with no timed cooldown', async (t) => {
  // Byrd-IT fork: upstream's test said a bad SATCAT answer never holds off the
  // TLE refresh and only a 429 holds off both, for a Retry-After window. The
  // fork has no timed cooldown: CelesTrak's usage policy is stop-and-report,
  // so ANY failed request (SATCAT included) latches ONE halt that covers every
  // feed until an operator deletes celestrak-HALT.json.
  isolateDisk(t);
  const disk = haltableDisk(t);
  const warnings = [];
  t.mock.method(console, 'warn', (line) => warnings.push(String(line)));
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'info', () => {});
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let satcatAnswer = () => new Response('<html>not csv</html>');
  const fetched = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const parsed = new URL(url);
    fetched.push(parsed.pathname);
    return parsed.pathname.startsWith('/satcat/')
      ? satcatAnswer()
      : new Response(GP_CSV);
  });
  const haltFile = () =>
    [...disk].find(([file]) => /celestrak-HALT\.json$/.test(file))?.[1];
  const haltReports = () =>
    warnings.filter((line) => line.includes('ALL CelesTrak requests HALTED'));
  const request = install(celestrakProxy());
  assert.equal(haltFile(), undefined, 'no halt before a failure');

  // A SATCAT answer that is not SATCAT CSV is a failure like any other.
  const failed = await request('/api/celestrak-satcat', '/sar');
  assert.equal(failed.status, 502);
  assert.equal(failed.headers['x-satcat-cache'], 'NONE');
  assert.deepEqual(fetched, ['/satcat/records.php']);
  const latch = JSON.parse(haltFile());
  assert.equal(latch.halted, true);
  assert.equal(latch.group, 'satcat-sar');
  assert.equal(latch.reason, 'upstream request failed');
  assert.match(latch.body, /not csv/);
  assert.equal(haltReports().length, 1, 'reported once');

  // Unlike upstream, the TLE feed is held off too (any group, either feed).
  const starlink = await request('/api/celestrak', '/starlink');
  assert.equal(starlink.status, 503);
  assert.equal(starlink.headers['x-tle-cache'], 'HALTED');
  const other = await request('/api/celestrak-satcat', '/visual');
  assert.equal(other.status, 503);
  assert.equal(other.headers['x-satcat-cache'], 'HALTED');
  assert.deepEqual(fetched, ['/satcat/records.php'], 'nothing went upstream');

  // No timed cooldown: the halt does not expire by itself.
  now += 7 * 24 * 3600_000;
  assert.equal((await request('/api/celestrak', '/geo')).status, 503);
  assert.equal(fetched.length, 1, 'still halted a week later');
  assert.equal(haltReports().length, 1, 'still reported once');

  // An operator clears the latch: both feeds are asked again at once.
  disk.delete(
    [...disk.keys()].find((file) => /celestrak-HALT\.json$/.test(file)),
  );
  const fresh = await request('/api/celestrak', '/starlink');
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers['x-tle-cache'], 'MISS');
  assert.equal(fresh.body, GP_CSV);
  assert.equal(fetched.length, 2);

  // A 429 (throttling) halts the same way: its Retry-After is not a timer.
  satcatAnswer = () =>
    new Response('slow down', {
      status: 429,
      headers: { 'Retry-After': '120' },
    });
  const throttled = await request('/api/celestrak-satcat', '/visual');
  assert.equal(throttled.status, 502);
  assert.equal(JSON.parse(haltFile()).reason, 'HTTP 429');
  assert.equal(haltReports().length, 2, 'the new halt is reported once');
  const before = fetched.length;
  assert.equal((await request('/api/celestrak', '/geo')).status, 503);
  now += 121_000;
  assert.equal((await request('/api/celestrak', '/geo')).status, 503);
  assert.equal(
    fetched.length,
    before,
    'nothing went upstream after Retry-After',
  );
});

test('CelesTrak admits a same-origin request behind the documented reverse proxy and refuses foreign origins', async (t) => {
  isolateDisk(t);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response(GP_CSV);
  });
  const request = install(celestrakProxy());
  const proxied = {
    host: 'gev.example.test',
    'x-forwarded-for': '203.0.113.7',
    'x-forwarded-host': 'gev.example.test',
    'x-forwarded-proto': 'https',
    via: '1.1 proxy',
  };
  const app = await request('/api/celestrak', '/stations', 'GET', {
    ...proxied,
    origin: 'https://gev.example.test',
    'sec-fetch-site': 'same-origin',
  });
  assert.equal(app.status, 200);
  assert.equal(app.headers['x-tle-cache'], 'MISS');
  assert.equal(calls, 1);
  for (const headers of [
    { ...proxied, origin: 'https://unrelated.example' },
    { ...proxied, origin: 'null' },
    { ...proxied, 'sec-fetch-site': 'cross-site' },
  ]) {
    const refused = await request('/api/celestrak', '/visual', 'GET', headers);
    assert.equal(refused.status, 403);
  }
  assert.equal(calls, 1, 'refused requests do no provider or cache work');
});

test('CelesTrak concurrent refusals latch one halt; later groups are refused without a request', async (t) => {
  isolateDisk(t);
  haltableDisk(t);
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const pending = new Map();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls++;
    const group = new URL(url).searchParams.get('GROUP');
    await new Promise((resolve) => pending.set(group, resolve));
    return group === 'stations'
      ? new Response('slow down', {
          status: 429,
          headers: { 'Retry-After': '1800' },
        })
      : new Response('unavailable', { status: 503 });
  });
  const request = install(celestrakProxy());
  const long = request('/api/celestrak', '/stations');
  const short = request('/api/celestrak', '/visual');
  while (pending.size < 2) await new Promise(setImmediate);
  for (const [group, response] of [
    ['stations', long],
    ['visual', short],
  ]) {
    pending.get(group)();
    assert.equal((await response).status, 502);
  }
  assert.equal(calls, 2);
  const halted = await request('/api/celestrak', '/geo');
  assert.equal(halted.status, 503);
  assert.equal(halted.headers['x-tle-cache'], 'HALTED');
  assert.equal(calls, 2, 'halted: CelesTrak is not asked again');
});

test('CelesTrak gzips element sets for clients that accept it and caches the gzip per body', async (t) => {
  isolateDisk(t);
  // The feed is GP CSV (FORMAT=csv), so the body is a CSV catalog.
  const header =
    'OBJECT_NAME,OBJECT_ID,EPOCH,MEAN_MOTION,ECCENTRICITY,INCLINATION,RA_OF_ASC_NODE,ARG_OF_PERICENTER,MEAN_ANOMALY,EPHEMERIS_TYPE,CLASSIFICATION_TYPE,NORAD_CAT_ID,ELEMENT_SET_NO,REV_AT_EPOCH,BSTAR,MEAN_MOTION_DOT,MEAN_MOTION_DDOT';
  const body = [
    header,
    ...Array.from(
      { length: 50 },
      (_, index) =>
        `SAT ${index},2026-001A,2026-12-01T00:00:00.000000,15.5,.0001,51.6,100.0,90.0,0.0,0,U,${100000 + index},999,1,0,0,0`,
    ),
  ].join('\r\n');
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response(body);
  });
  const request = install(celestrakProxy());
  const gzip = { 'accept-encoding': 'gzip, br' };
  const first = await request('/api/celestrak', '/stations', 'GET', gzip);
  assert.equal(first.status, 200);
  assert.equal(first.headers['Content-Encoding'], 'gzip');
  assert.equal(first.headers.Vary, 'Accept-Encoding');
  assert.ok(first.body.byteLength < body.length);
  assert.equal(gunzipSync(first.body).toString(), body);
  const again = await request('/api/celestrak', '/stations', 'GET', gzip);
  assert.equal(again.headers['x-tle-cache'], 'HIT');
  assert.equal(again.body, first.body, 'one gzip per cached body');
  const plain = await request('/api/celestrak', '/stations');
  assert.equal(plain.headers['Content-Encoding'], undefined);
  assert.equal(plain.body, body);
  assert.equal(calls, 1);
});
