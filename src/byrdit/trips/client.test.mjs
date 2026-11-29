// Byrd-IT saved trips, browser side: the API client, the Import list's
// saved-trip rows, saving an imported file, deleting an owned trip, and the
// trips styling (a trips-style GeoJSON becomes KML so its per-feature colour
// and size survive). No browser: fetch, the file import handle and the
// prompts are doubles.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_PREFIX,
  TripsError,
  createTripsClient,
} from './client.js';
import {
  createTripsSession,
  fileForTrip,
  storedForm,
  tripFileName,
  tripFormatOfName,
} from './session.js';
import { kmlColor, kmlFromTripsGeoJson, usesTripStyles } from './styling.js';

const TRIP = {
  id: 'tr_0123456789abcdef',
  name: 'Orange Beach Dec 1',
  owner: 'alice',
  created: 1,
  updated: 2,
  bytes: 20,
  format: 'geojson',
  onAtLoad: false,
};
const GEOJSON = JSON.stringify({
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { name: 'Launch', kind: 'launch', color: '#39d0ff' },
      geometry: { type: 'Point', coordinates: [-88.98, 30.42] },
    },
  ],
});

/** A fetch double recording calls and answering from a table. */
function fakeFetch(answers = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const method = options.method ?? 'GET';
    const key = `${method} ${url}`;
    calls.push({ url, method, options });
    const answer = answers[key] ?? answers[method] ?? answers.default;
    if (answer instanceof Error) throw answer;
    const status = answer?.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return answer?.json ?? null;
      },
    };
  };
  return { fetchImpl, calls };
}

test('the client talks to /api/byrdit/trips with the CSRF proof on writes', async () => {
  const { fetchImpl, calls } = fakeFetch({
    'GET /api/byrdit/trips': { json: { trips: [TRIP] } },
    'GET /api/byrdit/trips/me': { json: { trips: true, user: 'alice' } },
    [`GET /api/byrdit/trips/${TRIP.id}`]: {
      json: { trip: TRIP, content: GEOJSON },
    },
    'POST /api/byrdit/trips': { status: 201, json: { trip: TRIP } },
    [`PUT /api/byrdit/trips/${TRIP.id}`]: { json: { trip: TRIP } },
    [`DELETE /api/byrdit/trips/${TRIP.id}`]: { json: { deleted: true } },
    'GET /api/byrdit/trips/users': { json: { users: ['alice', 'bob'] } },
    [`POST /api/byrdit/trips/${TRIP.id}/copy`]: { status: 201, json: { trip: TRIP } },
  });
  const client = createTripsClient({ fetchImpl });
  assert.equal(API_PREFIX, '/api/byrdit/trips');
  assert.equal((await client.me()).user, 'alice');
  assert.deepEqual(await client.list(), [TRIP]);
  assert.equal((await client.get(TRIP.id)).content, GEOJSON);
  assert.deepEqual(await client.users(), ['alice', 'bob']);
  await client.create({ name: 'a', format: 'geojson', content: GEOJSON });
  await client.update(TRIP.id, { name: 'b' });
  await client.share(TRIP.id, ['bob']);
  await client.copy(TRIP.id);
  await client.remove(TRIP.id);
  const writes = calls.filter((call) => call.method !== 'GET');
  assert.equal(writes.length, 5);
  assert.deepEqual(JSON.parse(writes[2].options.body), { sharedWith: ['bob'] });
  for (const call of writes) {
    assert.equal(call.options.headers['x-requested-with'], 'gev');
    assert.equal(call.options.credentials, 'same-origin');
  }
  assert.equal(calls.at(-1).options.method, 'DELETE');
  assert.equal(calls[1].options.body, undefined, 'a GET has no body');
});

test('the client refuses a malformed id before it is put in a path', async () => {
  const { fetchImpl, calls } = fakeFetch({ default: { json: {} } });
  const client = createTripsClient({ fetchImpl });
  for (const id of ['../../etc/passwd', 'tr_zz', '', null]) {
    await assert.rejects(() => client.get(id), (error) => {
      assert.ok(error instanceof TripsError);
      assert.equal(error.code, 'not-found');
      return true;
    });
  }
  assert.equal(calls.length, 0, 'nothing was sent');
});

test('a server error code becomes a TripsError, never the response text', async () => {
  const { fetchImpl } = fakeFetch({
    default: { status: 403, json: { error: 'forbidden', message: '/home/x' } },
  });
  const client = createTripsClient({ fetchImpl });
  await assert.rejects(
    () => client.list(),
    (error) => {
      assert.equal(error.code, 'forbidden');
      assert.equal(error.status, 403);
      assert.ok(!error.message.includes('/home/x'));
      return true;
    },
  );
  assert.equal((await Promise.resolve(1)) !== undefined, true);
});

test('an unreachable server is "offline", a page reload is not fatal', async () => {
  const client = createTripsClient({
    fetchImpl: async () => {
      throw new TypeError('network');
    },
  });
  await assert.rejects(() => client.list(), (error) => error.code === 'offline');
});

test('a named file keeps its format; a trip file gets its extension', () => {
  assert.equal(tripFormatOfName('RunA.GeoJSON'), 'geojson');
  assert.equal(tripFormatOfName('a.json'), 'geojson');
  assert.equal(tripFormatOfName('a.kmz'), 'kmz');
  assert.equal(tripFormatOfName('a.txt'), null);
  assert.equal(tripFileName('Orange Beach / Dec 1', 'geojson'), 'Orange Beach   Dec 1.geojson');
  assert.equal(tripFileName('', 'kml'), 'trip.kml');
});

test('a stored trip becomes the File the import reads, format for format', () => {
  const geojson = fileForTrip({ name: 'plain', format: 'geojson' }, JSON.stringify({ type: 'FeatureCollection', features: [] }));
  assert.equal(geojson.file.name, 'plain.geojson');
  assert.equal(geojson.format, 'geojson');
  const kmz = fileForTrip({ name: 'zip', format: 'kmz' }, Buffer.from([1, 2, 3]).toString('base64'));
  assert.equal(kmz.file.name, 'zip.kmz');
  // A trips-style GeoJSON is converted, so its styles survive the import.
  const styled = fileForTrip({ name: 'trip', format: 'geojson' }, GEOJSON);
  assert.equal(styled.format, 'kml');
  assert.equal(styled.file.name, 'trip.kml');
});

test('the stored form of an imported file: text, or base64 for KMZ', async () => {
  const text = await storedForm(new File([GEOJSON], 'a.geojson'));
  assert.equal(text.format, 'geojson');
  assert.equal(text.content, GEOJSON);
  assert.equal(text.bytes, GEOJSON.length);
  const kmz = await storedForm(new File([new Uint8Array([1, 2, 3])], 'a.kmz'));
  assert.equal(kmz.format, 'kmz');
  assert.equal(kmz.content, Buffer.from([1, 2, 3]).toString('base64'));
});

/** A file import handle double: what the session needs, recorded. */
function fakeImport() {
  const imported = [];
  const sources = new Map();
  const importedFiles = [];
  let seq = 0;
  return {
    importedFiles,
    list: () => imported.map((item) => ({ ...item })),
    importFiles: async (files) => {
      const outcomes = [];
      for (const file of files) {
        importedFiles.push(file);
        seq += 1;
        imported.push({ id: `import-${seq}`, name: file.name.replace(/\.[a-z0-9]+$/i, ''), format: 'geojson' });
        sources.set(`import-${seq}`, file);
        outcomes.push({ name: file.name, ok: true, id: `import-${seq}` });
      }
      return outcomes;
    },
    source: (id) => sources.get(id) ?? null,
  };
}

function fakeClient({ trips = [TRIP], content = GEOJSON } = {}) {
  const calls = [];
  return {
    calls,
    async me() {
      return { user: 'alice', admin: false };
    },
    async users() {
      return ['alice', 'bob'];
    },
    async list() {
      return trips;
    },
    async copy(id) {
      calls.push(['copy', id]);
      const original = trips.find((trip) => trip.id === id) ?? TRIP;
      const made = {
        ...original,
        id: 'tr_1111111111111111',
        owner: 'alice',
        shared: undefined,
        copiedFrom: { tripId: id, owner: original.owner, name: original.name },
      };
      trips.push(made);
      return made;
    },
    async share(id, names) {
      calls.push(['share', id, names]);
      const original = trips.find((trip) => trip.id === id) ?? TRIP;
      return { ...original, sharedWith: names };
    },
    async get(id) {
      calls.push(['get', id]);
      return { trip: trips.find((trip) => trip.id === id) ?? TRIP, content };
    },
    async create(body) {
      calls.push(['create', body]);
      return { ...TRIP, ...body };
    },
    async remove(id) {
      calls.push(['remove', id]);
      return true;
    },
  };
}

test('the list is merged under the imported files, marked and owned', async () => {
  const geoImport = fakeImport();
  const client = fakeClient({
    trips: [
      { ...TRIP, owner: 'alice' },
      { ...TRIP, id: 'tr_ffffffffffffffff', name: 'Bob trip', owner: 'bob' },
    ],
  });
  const session = createTripsSession({ client, geoImport, present: () => {} });
  await session.load();
  const view = session.merge({
    rows: [{ id: 'import-1', name: 'RunA', actions: [{ action: 'toggle' }] }],
    hint: 'Added 1 file.',
  });
  assert.equal(view.rows.length, 4);
  // The imported row grows a Save action; the rest of it is untouched.
  assert.equal(view.rows[0].name, 'RunA');
  assert.deepEqual(view.rows[0].actions.map((a) => a.action), ['toggle', 'save']);
  // My own trip: open, share, delete.
  assert.equal(view.rows[1].actions.map((a) => a.action).join(','), 'open,share,delete');
  // Then the "Shared with me" heading and bob's trip: open and copy only.
  assert.equal(view.rows[2].heading, 'Shared with me');
  assert.deepEqual(view.rows[2].actions, []);
  const saved = view.rows[3];
  assert.equal(saved.saved, true);
  assert.equal(saved.owner, 'bob');
  assert.match(saved.savedLabel, /bob/);
  assert.deepEqual(saved.actions.map((a) => a.action), ['open', 'copy'], 'not his to delete or share');
  assert.equal(view.hint, 'Added 1 file.');
});

test('opening a saved trip goes through the file import, so it behaves like a drop', async () => {
  const geoImport = fakeImport();
  const client = fakeClient();
  const session = createTripsSession({ client, geoImport, present: () => {} });
  await session.load();
  const outcome = await session.open(TRIP.id);
  assert.deepEqual([outcome.ok, outcome.id], [true, 'import-1']);
  assert.deepEqual(client.calls.at(-1), ['get', TRIP.id]);
  assert.equal(geoImport.importedFiles[0].name, 'Orange Beach Dec 1.kml', 'styled as KML');
});

test('saving an imported file asks for a name and posts its bytes', async () => {
  const geoImport = fakeImport();
  const client = fakeClient({ trips: [] });
  const asked = [];
  const session = createTripsSession({
    client,
    geoImport,
    present: () => {},
    ask: (message, initial) => {
      asked.push([message, initial]);
      return '  My trip  ';
    },
  });
  await session.load();
  await geoImport.importFiles([new File([GEOJSON], 'RunA.geojson')]);
  const trip = await session.saveImported('import-1');
  assert.equal(asked.length, 1);
  assert.equal(asked[0][1], 'RunA', 'the file name, without its extension');
  assert.equal(trip.name, 'My trip');
  assert.equal(client.calls.at(-1)[1].format, 'geojson');
  assert.equal(client.calls.at(-1)[1].content, GEOJSON);
  assert.match(session.state().hint, /My trip/);
  // A cancelled ask saves nothing.
  client.calls.length = 0;
  const cancelled = createTripsSession({
    client,
    geoImport,
    present: () => {},
    ask: () => null,
  });
  assert.equal(await cancelled.saveImported('import-1'), null);
  assert.equal(client.calls.length, 0);
});

test('deleting needs the owner and a confirm', async () => {
  const geoImport = fakeImport();
  const client = fakeClient({
    trips: [
      { ...TRIP, owner: 'alice' },
      { ...TRIP, id: 'tr_ffffffffffffffff', name: 'Bob trip', owner: 'bob' },
    ],
  });
  const answers = [];
  const session = createTripsSession({
    client,
    geoImport,
    present: () => {},
    confirm: (message) => {
      answers.push(message);
      return true;
    },
  });
  await session.load();
  assert.equal(await session.remove('tr_ffffffffffffffff'), false, 'not his');
  assert.equal(answers.length, 0, 'never even asked');
  assert.equal(await session.remove(TRIP.id), true);
  assert.match(answers[0], /Orange Beach Dec 1/);
  assert.deepEqual(client.calls.at(-1), ['remove', TRIP.id]);
  assert.equal(session.state().trips.length, 1);
  // A refused confirm removes nothing.
  const refused = createTripsSession({ client, geoImport, present: () => {}, confirm: () => false });
  await refused.load();
  assert.equal(await refused.remove('tr_ffffffffffffffff'), false);
});

test('onAtLoad trips are drawn at load; the rest are only listed', async () => {
  const geoImport = fakeImport();
  const client = fakeClient({
    trips: [
      { ...TRIP, onAtLoad: true },
      { ...TRIP, id: 'tr_ffffffffffffffff', name: 'later' },
    ],
  });
  const session = createTripsSession({ client, geoImport, present: () => {} });
  await session.load();
  assert.equal(geoImport.importedFiles.length, 1);
  assert.equal(geoImport.importedFiles[0].name, 'Orange Beach Dec 1.kml');
});

test('a failing list is an error in the hint, not a broken list', async () => {
  const geoImport = fakeImport();
  const hints = [];
  const session = createTripsSession({
    client: {
      async me() {
        throw new TripsError('offline');
      },
      async list() {
        throw new TripsError('offline');
      },
    },
    geoImport,
    present: () => hints.push(session.state().hint),
  });
  await session.load();
  assert.equal(session.state().user, 'local');
  assert.deepEqual(session.rows(), []);
  assert.ok(hints.some((text) => typeof text === 'string' && text.length));
});

test('a list error goes away when the list loads again', async () => {
  let fail = true;
  const session = createTripsSession({
    client: {
      async me() {
        return { user: 'alice', admin: false };
      },
      async list() {
        if (fail) throw new TripsError('offline');
        return [TRIP];
      },
    },
    geoImport: fakeImport(),
    present: () => {},
  });
  await session.load();
  assert.match(session.state().hint, /could not be reached/);
  fail = false;
  await session.refresh();
  assert.equal(session.state().hint, '', 'the recovered list stops apologising');
  assert.equal(session.rows().length, 1);
});

test('opening a trip that is gone reloads the list, as the hint says', async () => {
  const trips = [TRIP];
  let lists = 0;
  const session = createTripsSession({
    client: {
      async me() {
        return { user: 'alice', admin: false };
      },
      async list() {
        lists += 1;
        return trips;
      },
      async get() {
        throw new TripsError('not-found', 404);
      },
    },
    geoImport: fakeImport(),
    present: () => {},
  });
  await session.load();
  assert.equal(lists, 1);
  trips.length = 0;
  assert.equal(await session.open(TRIP.id), null);
  assert.equal(lists, 2, 'the list is reloaded');
  assert.deepEqual(session.rows(), [], 'the vanished row is gone');
  assert.match(session.state().hint, /gone/);
});

test('the actions the Import list dispatches are the session methods', async () => {
  const geoImport = fakeImport();
  const client = fakeClient();
  const session = createTripsSession({ client, geoImport, present: () => {} });
  await session.load();
  const actions = session.actions();
  assert.deepEqual(Object.keys(actions).sort(), [
    'copySavedTrip',
    'deleteSavedTrip',
    'openSavedTrip',
    'saveGeoImportAsTrip',
    'shareSavedTrip',
  ]);
});

test('a recipient copies a shared trip: a new linked trip of their own', async () => {
  const geoImport = fakeImport();
  const client = fakeClient({
    trips: [{ ...TRIP, owner: 'bob', shared: true, name: 'Bob trip' }],
  });
  const session = createTripsSession({ client, geoImport, present: () => {} });
  await session.load();
  const made = await session.copy('tr_0123456789abcdef');
  assert.equal(made.owner, 'alice');
  assert.deepEqual(made.copiedFrom, {
    tripId: TRIP.id,
    owner: 'bob',
    name: 'Bob trip',
  });
  assert.deepEqual(client.calls.filter((call) => call[0] === 'copy'), [
    ['copy', TRIP.id],
  ]);
  // A copy shows as "<owner>'s version of <original name>".
  const copyRow = session.rows().find((row) => row.id === made.id);
  assert.match(copyRow.name, /alice.*Bob trip/);
  // My own trip cannot be copied (it is already mine).
  client.calls.length = 0;
  assert.equal(await session.copy('tr_0000000000000000'), null);
  assert.equal(client.calls.length, 0);
});

test('sharing asks with the server\'s names and refuses an unknown one', async () => {
  const geoImport = fakeImport();
  const client = fakeClient({ trips: [{ ...TRIP, owner: 'alice' }] });
  const asked = [];
  const session = createTripsSession({
    client,
    geoImport,
    present: () => {},
    ask: (message, initial) => {
      asked.push([message, initial]);
      return asked.length === 1 ? 'bob' : 'mallory';
    },
  });
  await session.load();
  assert.equal(session.state().logins.join(','), 'alice,bob');
  assert.equal(await session.share(TRIP.id), true);
  // The prompt lists the names the server offered.
  assert.match(asked[0][0], /alice, bob/);
  assert.deepEqual(client.calls.at(-1), ['share', TRIP.id, ['bob']]);
  // A name that is not on the server is refused before any request.
  client.calls.length = 0;
  assert.equal(await session.share(TRIP.id), false);
  assert.equal(client.calls.length, 0);
  assert.ok(session.state().hint.length > 0);
  // A recipient cannot share someone else's trip at all.
  const other = createTripsSession({
    client: fakeClient({ trips: [{ ...TRIP, owner: 'bob', shared: true }] }),
    geoImport,
    present: () => {},
    ask: () => 'bob',
  });
  await other.load();
  assert.equal(await other.share(TRIP.id), false);
});

test('no logins on the server: sharing says so and sends nothing', async () => {
  const geoImport = fakeImport();
  const client = fakeClient({ trips: [{ ...TRIP, owner: 'alice' }] });
  client.users = async () => [];
  let asked = 0;
  const session = createTripsSession({
    client,
    geoImport,
    present: () => {},
    ask: () => {
      asked += 1;
      return 'bob';
    },
  });
  await session.load();
  assert.equal(await session.share(TRIP.id), false);
  assert.equal(asked, 0);
});

test('trips styling: colours to KML, every kind sized, lines solid in colour', () => {
  assert.equal(kmlColor('#39d0ff'), 'ffffd039');
  assert.equal(kmlColor('ff6b6b'), 'ff6b6bff');
  assert.equal(kmlColor('not a colour'), null);
  const plain = { type: 'FeatureCollection', features: [{ type: 'Feature', properties: { name: 'x' }, geometry: null }] };
  assert.equal(usesTripStyles(plain), false);
  assert.equal(kmlFromTripsGeoJson(plain), null, 'a plain GeoJSON is left alone');
  const styled = {
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { name: 'Launch', kind: 'launch', color: '#39d0ff' }, geometry: { type: 'Point', coordinates: [-88.9, 30.4] } },
      { type: 'Feature', properties: { name: 'Primary', kind: 'primary', color: '#ff6b6b' }, geometry: { type: 'Point', coordinates: [-88.91, 30.41] } },
      { type: 'Feature', properties: { name: 'Scout', kind: 'leg-scout', color: '#5dff9f' }, geometry: { type: 'MultiPoint', coordinates: [[-88.92, 30.42], [-88.93, 30.43]] } },
      { type: 'Feature', properties: { name: 'Arrow', kind: 'arrow-out', color: '#ffb547', heading: 120 }, geometry: { type: 'Point', coordinates: [-88.94, 30.44] } },
      { type: 'Feature', properties: { name: 'Track out', kind: 'track-out', color: '#8be9ff', seq: 1 }, geometry: { type: 'LineString', coordinates: [[-88.9, 30.4], [-88.95, 30.45]] } },
    ],
  };
  assert.equal(usesTripStyles(styled), true);
  const kml = kmlFromTripsGeoJson(styled);
  assert.match(kml, /^<\?xml/);
  assert.match(kml, /xmlns="http:\/\/www.opengis.net\/kml\/2.2"/);
  assert.equal((kml.match(/<Placemark>/g) || []).length, 5);
  // primary is bigger than launch, which is bigger than a scout mark.
  const scale = (name) => Number(new RegExp(`<name>${name}</name>.*?<scale>([0-9.]+)</scale>`).exec(kml)[1]);
  assert.ok(scale('Primary') > scale('Launch'));
  assert.ok(scale('Launch') > scale('Scout'));
  assert.ok(scale('Scout') > scale('Arrow'));
  // The track line is solid in its own colour, at its own width.
  assert.match(kml, /<name>Track out<\/name>.*?<LineStyle><color>ffffe98b<\/color><width>3<\/width><\/LineStyle>/);
  // An arrow keeps its heading, inside IconStyle.
  assert.match(kml, /<name>Arrow<\/name>.*?<IconStyle><heading>120<\/heading><scale>/);
  // A point carries no colour of its own: the pin is the default bitmap.
  assert.match(kml, /<name>Launch<\/name>.*?<IconStyle><scale>1.1<\/scale><\/IconStyle>/);
  const iconStyles = kml.match(/<IconStyle>[\s\S]*?<\/IconStyle>/g) ?? [];
  assert.equal(iconStyles.length, 5);
  for (const block of iconStyles)
    assert.doesNotMatch(block, /<color>/, 'no per-pin colour');
  // A MultiPoint becomes one Placemark with both points.
  assert.match(kml, /<name>Scout<\/name>.*?<coordinates>-88.92,30.42<\/coordinates><\/Point><Point>/);
  // Names are escaped.
  const escaped = kmlFromTripsGeoJson({
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: { name: 'a & b <c>', kind: 'launch' }, geometry: { type: 'Point', coordinates: [0, 0] } }],
  });
  assert.match(escaped, /<name>a &amp; b &lt;c&gt;<\/name>/);
  // A polygon ring closes.
  const ring = kmlFromTripsGeoJson({
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { name: 'area', kind: 'primary', color: '#ffffff' },
        geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1]]] },
      },
    ],
  });
  assert.match(ring, /<coordinates>0,0 1,0 1,1 0,0<\/coordinates>/);
});
