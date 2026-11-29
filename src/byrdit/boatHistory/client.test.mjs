/**
 * The boats client: headers, the CSRF proof on writes only, error codes taken
 * from the server's short field and never from the response text, and the
 * offline path. Fakes only; no network.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  API_PREFIX,
  BoatsError,
  createBoatsClient,
  directoryState,
  queryString,
} from './client.js';

/** A fetch double: records every call and answers from `handler`. */
function fakeFetch(handler = () => ({ status: 200, json: { ok: true } })) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const answer = handler(url, init, calls.length);
    return {
      ok: answer.ok ?? (answer.status ?? 200) < 400,
      status: answer.status ?? 200,
      json: async () => {
        if (answer.json instanceof Error) throw answer.json;
        return answer.json;
      },
    };
  };
  return { impl, calls };
}

test('reads go to the boats prefix with the API conventions and no CSRF header', async () => {
  const { impl, calls } = fakeFetch((url) => {
    if (url.endsWith('/me')) {
      return { json: { user: 'brandon', admin: true, directory: 'ready' } };
    }
    if (url.includes('/list')) {
      return {
        json: {
          boats: [
            {
              mmsi: '369112000',
              name: 'Annie Girl',
              addedBy: 'seed',
              canRemove: false,
            },
          ],
          selected: ['369112000'],
        },
      };
    }
    return { json: {} };
  });
  const client = createBoatsClient({ fetchImpl: impl });
  assert.deepEqual(await client.me(), {
    user: 'brandon',
    admin: true,
    directory: 'ready',
  });
  assert.deepEqual(await client.list(), {
    boats: [
      {
        mmsi: '369112000',
        name: 'Annie Girl',
        addedBy: 'seed',
        addedAt: '',
        canRemove: false,
      },
    ],
    selected: ['369112000'],
    removed: [],
  });
  for (const { url, init } of calls) {
    assert.ok(url.startsWith(API_PREFIX), url);
    assert.equal(init.method, 'GET');
    assert.equal(init.headers['x-requested-with'], undefined);
    assert.equal(init.headers.accept, 'application/json');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.cache, 'no-store');
  }
  assert.equal(calls[0].url, `${API_PREFIX}/me`);
  assert.equal(calls[1].url, `${API_PREFIX}/list`);
});

test('writes carry the CSRF proof and JSON bodies; only bodies set the content type', async () => {
  const { impl, calls } = fakeFetch((url) => {
    if (url.includes('/list/bulk'))
      return { json: { added: [], existed: [], refused: [] } };
    if (url.includes('/selection'))
      return { json: { selected: ['369112000'] } };
    if (url.endsWith('/history')) return { json: { spots: [], boats: [] } };
    return {
      status: 201,
      json: { boat: { mmsi: '367162710', name: 'Lady D' } },
    };
  });
  const client = createBoatsClient({ fetchImpl: impl });
  await client.add({ mmsi: '367162710', name: 'Lady D' });
  await client.addMany([{ mmsi: '367162710' }]);
  await client.select(['369112000']);
  await client.history({ mmsi: ['369112000'] });
  await client.remove('303421000');

  for (const { init } of calls) {
    assert.equal(init.headers['x-requested-with'], 'gev');
    assert.equal(init.method === 'GET', false);
  }
  const [add, bulk, select, history, remove] = calls;
  assert.equal(add.init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(add.init.body), {
    mmsi: '367162710',
    name: 'Lady D',
  });
  assert.deepEqual(JSON.parse(bulk.init.body), {
    boats: [{ mmsi: '367162710' }],
  });
  assert.deepEqual(JSON.parse(select.init.body), { mmsi: ['369112000'] });
  assert.deepEqual(JSON.parse(history.init.body), { mmsi: ['369112000'] });
  assert.equal(remove.init.body, undefined);
  assert.equal(remove.init.headers['content-type'], undefined);
  assert.equal(remove.url, `${API_PREFIX}/list/303421000`);
  assert.equal(remove.init.method, 'DELETE');
});

test('the error code comes from the short field, never from the response text', async () => {
  const echo = 'mmsi=369112000 not found; es_403 forbidden internal index-name';
  const { impl } = fakeFetch(() => ({
    status: 403,
    json: { error: 'forbidden', message: echo, detail: echo },
  }));
  const client = createBoatsClient({ fetchImpl: impl });
  const error = await client.list().then(
    () => null,
    (thrown) => thrown,
  );
  assert.ok(error instanceof BoatsError);
  assert.equal(error.code, 'forbidden');
  assert.equal(error.status, 403);
  assert.equal(error.message, 'Boats request failed (forbidden)');
  assert.equal(error.message.includes('es_403'), false);
  assert.equal(error.message.includes(echo), false);
});

test('a body that is not a short code becomes "http", and an unparsable body never leaks', async () => {
  for (const json of [
    { error: 'Bad Thing!', message: 'mmsi=1' },
    { message: 'index_not_found_exception on gev-history-vessel-directory' },
    new Error('not json'),
  ]) {
    const { impl } = fakeFetch(() => ({ status: 500, json }));
    const client = createBoatsClient({ fetchImpl: impl });
    const error = await client.search({ q: 'annie' }).then(
      () => null,
      (thrown) => thrown,
    );
    assert.ok(error instanceof BoatsError);
    assert.equal(error.code, 'http');
    assert.equal(error.status, 500);
    assert.equal(/index_not_found|Bad Thing|mmsi=/.test(error.message), false);
  }
});

test('addMany names each refused row by the server reason, never by its text', async () => {
  const { impl } = fakeFetch(() => ({
    json: {
      added: [],
      existed: [],
      refused: [
        { mmsi: '1234', reason: 'bad-mmsi' },
        { mmsi: '369112000', error: 'not-found' },
        { mmsi: '367162710', reason: 'bad <script>alert(1)</script>' },
      ],
    },
  }));
  const client = createBoatsClient({ fetchImpl: impl });
  const answer = await client.addMany([{ mmsi: '1234' }]);
  assert.deepEqual(answer.refused, [
    { mmsi: '1234', error: 'bad-mmsi' },
    { mmsi: '369112000', error: 'not-found' },
    { mmsi: '367162710', error: '' },
  ]);
});

test('offline: a fetch that throws and a missing fetch both answer "offline"', async () => {
  const throwing = createBoatsClient({
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  await assert.rejects(throwing.me(), (error) => error.code === 'offline');

  const missing = createBoatsClient({ fetchImpl: undefined });
  await assert.rejects(missing.me(), (error) => error.code === 'offline');
});

test('a reply that is not an object is "bad-reply"', async () => {
  const { impl } = fakeFetch(() => ({ json: null }));
  const client = createBoatsClient({ fetchImpl: impl });
  await assert.rejects(client.facets(), (error) => error.code === 'bad-reply');
});

test('a malformed MMSI is refused before any request is made', async () => {
  const { impl, calls } = fakeFetch();
  const client = createBoatsClient({ fetchImpl: impl });
  for (const mmsi of [
    '../list',
    '36911200',
    '3691120000',
    '',
    null,
    369112000,
  ]) {
    await assert.rejects(
      client.remove(mmsi),
      (error) => error.code === 'bad-request',
    );
  }
  assert.equal(calls.length, 0);
});

test('search builds the directory query, skipping what was not set', async () => {
  const { impl, calls } = fakeFetch(() => ({
    json: { status: 'loading', boats: [], total: 0 },
  }));
  const client = createBoatsClient({ fetchImpl: impl });
  const answer = await client.search({
    q: 'annie',
    type: 'Fishing',
    flag: '',
    lenMin: 20,
    lenMax: undefined,
    seenSince: '2026-01-01',
    area: 'view',
    bbox: [-88.5, 29.5, -87.5, 30.5],
    reports: 1,
    sort: 'daysSeen',
    dir: 'desc',
    limit: 25,
  });
  assert.deepEqual(answer, { status: 'loading', boats: [], total: 0 });
  assert.equal(
    calls[0].url,
    `${API_PREFIX}/directory/search?q=annie&type=Fishing&lenMin=20&seenSince=2026-01-01&area=view&bbox=-88.5%2C29.5%2C-87.5%2C30.5&reports=1&sort=daysSeen&dir=desc&limit=25`,
  );
});

test('history posts the body it is given, unchanged', async () => {
  const body = {
    mmsi: ['369112000'],
    from: '2025-11-28',
    to: '2026-11-28',
    band: { mode: 'stopped', stopMaxKn: 0.25 },
    minMinutes: 10,
    clusterNm: 0.1,
    homeNm: 1,
    area: { kind: 'gulf', bbox: [-98, 17.5, -80, 31] },
    trackMmsi: '369112000',
  };
  const { impl, calls } = fakeFetch(() => ({ json: { spots: [] } }));
  const client = createBoatsClient({ fetchImpl: impl });
  assert.deepEqual(await client.history(body), { spots: [] });
  assert.equal(calls[0].url, `${API_PREFIX}/history`);
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), body);
});

test('an unknown directory state reads as off', () => {
  assert.equal(directoryState('ready'), 'ready');
  assert.equal(directoryState('loading'), 'loading');
  assert.equal(directoryState('unreadable'), 'unreadable');
  assert.equal(directoryState('off'), 'off');
  assert.equal(directoryState('something-else'), 'off');
  assert.equal(directoryState(undefined), 'off');
});

test('queryString keeps arrays comma-joined and drops empties', () => {
  assert.equal(queryString({}), '');
  assert.equal(queryString({ a: '', b: null, c: undefined }), '');
  assert.equal(queryString({ mmsi: ['1', '2'] }), '?mmsi=1%2C2');
  assert.equal(queryString({ removed: 1 }), '?removed=1');
});
