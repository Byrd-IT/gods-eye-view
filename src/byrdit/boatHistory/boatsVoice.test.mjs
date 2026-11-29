/**
 * The boats voice adapter: every action's happy path, the refusals that keep
 * a spoken request honest, and the rule that no caught error's text reaches
 * the reply. Fakes only: no network, no DOM.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOATS_VOICE_ACTIONS,
  SPOTS_NOTE,
  createBoatsVoice,
} from './boatsVoice.js';

const TODAY = Date.parse('2026-11-28T12:00:00.000Z');

const ANNIE = {
  mmsi: '369112000',
  name: 'Annie Girl',
  typeName: 'Pleasure craft',
  lengthFt: 42.5,
  flag: 'US',
  lastSeen: '2026-11-20T12:00:00.000Z',
  daysSeen: 120,
  lastPosition: { lat: 29.5, lon: -88.2 },
};
const LADY = {
  mmsi: '367162710',
  name: 'Lady D',
  typeName: 'Cargo',
  lengthFt: 120,
  flag: 'US',
  lastSeen: '2026-11-18T00:00:00.000Z',
  daysSeen: 90,
  lastPosition: null,
};
/** The directory's second Annie Girl: two boats, one name. */
const ANNIE_TWO = {
  mmsi: '369500001',
  name: 'ANNIE GIRL',
  typeName: 'Tug',
  lengthFt: 60,
  flag: 'US',
  lastSeen: '2026-11-01T00:00:00.000Z',
  daysSeen: 4,
  lastPosition: { lat: 30.1, lon: -89.4 },
};
const SALTY = {
  mmsi: '338111222',
  name: 'Salty Dog',
  typeName: 'Pleasure craft',
  lengthFt: 30,
  flag: 'US',
  lastSeen: '2026-11-25T00:00:00.000Z',
  daysSeen: 200,
  lastPosition: { lat: 29.1, lon: -88.5 },
};
const NORTHERN = {
  mmsi: '316999888',
  name: 'Northern Light',
  typeName: 'Cargo',
  lengthFt: 200,
  flag: 'CA',
  lastSeen: '2026-10-02T00:00:00.000Z',
  daysSeen: 8,
  lastPosition: { lat: 47.5, lon: -69.2 },
};

const DIRECTORY = [ANNIE, LADY, ANNIE_TWO, SALTY, NORTHERN];

const LISTED = [
  { mmsi: '369112000', name: 'Annie Girl' },
  { mmsi: '338111222', name: 'Salty Dog' },
];

const HISTORY = {
  spots: [
    ['spot-1', 29.1234567, -88.9876543, 4],
    ['spot-2', 29.2, -88.9, 3],
    ['spot-3', 29.3, -88.8, 2],
    ['spot-4', 29.4, -88.7, 1],
    ['spot-5', 29.5, -88.6, 1],
    ['spot-6', 29.6, -88.5, 1],
  ].map(([id, lat, lon, visits], index) => ({
    id,
    rank: index + 1,
    lat,
    lon,
    visits,
    hours: 2.25,
    boats: ['369112000'],
    boatCount: 1,
    first: Date.UTC(2026, 0, 1),
    last: Date.UTC(2026, 0, 2),
  })),
  boats: [
    {
      mmsi: '369112000',
      reports: { noaa: 100, live: 20, inArea: 110 },
      visits: 4,
      excludedHome: 9,
    },
  ],
  track: null,
  truncated: false,
};

/** A client with the shape createBoatsClient returns. */
function clientOf({
  list = { boats: LISTED, selected: ['369112000'], removed: [] },
  directory = DIRECTORY,
  status = 'ready',
  types = ['Cargo', 'Pleasure craft', 'Tug'],
  flags = ['US', 'CA'],
  search = null,
  facets = null,
  add = null,
  listFn = null,
} = {}) {
  const calls = { search: [], list: 0, add: [], select: [], facets: 0 };
  return {
    calls,
    me: async () => ({ user: 'brandon', admin: false, directory: status }),
    list: async () => {
      calls.list += 1;
      if (listFn) return listFn();
      return list;
    },
    add: async (boat) => {
      calls.add.push(boat);
      if (add) return add(boat);
      return {
        boat: { ...boat, addedBy: 'brandon', addedAt: '', canRemove: true },
        existed: false,
      };
    },
    select: async (mmsi) => {
      calls.select.push(mmsi);
      return { selected: mmsi };
    },
    facets: async () => {
      calls.facets += 1;
      if (facets) return facets();
      return {
        status,
        types: types.map((name) => ({ name, count: 1 })),
        flags: flags.map((name) => ({ name, count: 1 })),
      };
    },
    search: async (params) => {
      calls.search.push(params);
      if (search) return search(params);
      const q = String(params.q ?? '').toLowerCase();
      const rows = directory.filter((row) => {
        if (
          q &&
          !row.name.toLowerCase().startsWith(q) &&
          !row.mmsi.startsWith(q)
        ) {
          return false;
        }
        if (params.type && row.typeName !== params.type) return false;
        if (params.flag && row.flag !== params.flag) return false;
        if (params.lenMin != null && !(row.lengthFt >= params.lenMin)) {
          return false;
        }
        if (params.lenMax != null && !(row.lengthFt <= params.lenMax)) {
          return false;
        }
        return true;
      });
      return {
        status,
        boats: rows.slice(0, params.limit ?? 10),
        total: rows.length,
      };
    },
  };
}

/** A card handle with the hooks panel.js returns. */
function cardOf({
  selected = ['369112000'],
  answer = HISTORY,
  run = null,
  boats = LISTED,
  onLoad = null,
} = {}) {
  const card = {
    applied: [],
    ticks: [],
    opened: 0,
    loaded: 0,
    runs: 0,
    isOpenFlag: false,
    selections: [],
    ranWith: [],
    state: {
      boats: boats.map((row) => ({ ...row })),
      selected: new Set(selected),
      values: {
        from: '2026-10-01',
        to: '2026-11-20',
        mode: 'stopped',
        stopMaxKn: 0.25,
        minKn: 1,
        maxKn: 6,
        area: 'view',
      },
    },
    apply(values) {
      card.applied.push(values);
      Object.assign(card.state.values, values);
      return values;
    },
    async tick(mmsi, on = true) {
      card.ticks.push({ mmsi: [...mmsi], on });
      // Like the card: only boats in its own copy of the list can be ticked.
      for (const id of mmsi) {
        if (!card.state.boats.some((row) => row.mmsi === id)) continue;
        if (on) card.state.selected.add(id);
        else card.state.selected.delete(id);
      }
      return [...card.state.selected];
    },
    async setSelection(mmsi) {
      card.state.selected = new Set(
        mmsi.filter((id) => card.state.boats.some((row) => row.mmsi === id)),
      );
      card.selection = [...mmsi];
      card.selections.push([...mmsi]);
      return [...card.state.selected];
    },
    async open() {
      card.opened += 1;
      card.isOpenFlag = true;
      return true;
    },
    isOpen() {
      return card.isOpenFlag === true;
    },
    async load() {
      card.loaded += 1;
      if (onLoad) onLoad(card);
      return true;
    },
    async run() {
      card.runs += 1;
      card.ranWith.push([...card.state.selected]);
      if (run) return run();
      return answer;
    },
  };
  return card;
}

function voiceOf({ client = clientOf(), card = cardOf(), flyTo = null } = {}) {
  const flown = [];
  const voice = createBoatsVoice({
    panel: card ? () => card : null,
    client,
    flyTo: flyTo ?? ((spot) => flown.push(spot)),
    now: () => TODAY,
  });
  return { voice, card, client, flown };
}

test('the actions are frozen and in the pinned order', () => {
  assert.deepEqual(
    [...BOATS_VOICE_ACTIONS],
    ['find', 'list', 'add', 'tick', 'spots', 'fly', 'open'],
  );
  assert.equal(Object.isFrozen(BOATS_VOICE_ACTIONS), true);
});

test('find reads the directory and marks what is on the list', async () => {
  const { voice, client } = voiceOf();
  const reply = await voice.find({ query: 'Salty' });
  assert.equal(reply.ok, true);
  assert.equal(reply.total, 1);
  assert.deepEqual(reply.boats, [
    {
      mmsi: '338111222',
      name: 'Salty Dog',
      type: 'Pleasure craft',
      lengthFt: 30,
      flag: 'US',
      lastSeen: '2026-11-25',
      daysSeen: 200,
      onList: true,
      ticked: false,
    },
  ]);
  assert.deepEqual(client.calls.search[0], {
    q: 'Salty',
    type: undefined,
    flag: undefined,
    lenMin: undefined,
    lenMax: undefined,
    sort: 'name',
    limit: 5,
  });
});

test('find passes the type, flag and length filters as the facets spell them', async () => {
  const { voice, client } = voiceOf();
  const reply = await voice.find({
    type: 'cargo',
    flag: 'ca',
    minFt: 100,
    maxFt: 250,
    limit: 3,
  });
  assert.equal(reply.ok, true);
  assert.equal(client.calls.facets, 1, 'facets are read once');
  assert.equal(client.calls.search[0].type, 'Cargo');
  assert.equal(client.calls.search[0].flag, 'CA');
  assert.equal(client.calls.search[0].lenMin, 100);
  assert.equal(client.calls.search[0].lenMax, 250);
  assert.equal(client.calls.search[0].limit, 3);
  assert.deepEqual(
    reply.boats.map((row) => row.mmsi),
    ['316999888'],
  );
  await voice.find({ type: 'Cargo' });
  assert.equal(client.calls.facets, 1, 'and kept for the next call');
});

test('find needs a query or a filter, and nothing else', async () => {
  const { voice, client } = voiceOf();
  const reply = await voice.find({});
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'BAD_VALUE');
  assert.match(reply.say, /Name a boat/);
  assert.deepEqual(client.calls.search, []);
});

test('an unknown type answers BAD_VALUE with the type names', async () => {
  const { voice } = voiceOf();
  const reply = await voice.find({ type: 'Submarine' });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'BAD_VALUE');
  assert.deepEqual(reply.types, ['Cargo', 'Pleasure craft', 'Tug']);
  assert.match(reply.say, /not in the directory/);
});

test('an unknown flag answers BAD_VALUE and does not list 300 flags', async () => {
  const { voice } = voiceOf();
  for (const flag of ['ZZ', 'USA', '1x']) {
    const reply = await voice.find({ flag });
    assert.equal(reply.ok, false);
    assert.equal(reply.code, 'BAD_VALUE');
    assert.match(reply.say, /two-letter country code such as US/);
    assert.equal(Object.hasOwn(reply, 'flags'), false);
  }
});

test('a directory that is not ready answers DIRECTORY_LOADING', async () => {
  const { voice } = voiceOf({ client: clientOf({ status: 'loading' }) });
  const reply = await voice.find({ query: 'Salty' });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'DIRECTORY_LOADING');
});

test('list answers the shared boats and the tick count', async () => {
  const { voice } = voiceOf();
  const reply = await voice.list();
  assert.equal(reply.ok, true);
  assert.equal(reply.ticked, 1);
  assert.deepEqual(reply.boats, [
    { mmsi: '369112000', name: 'Annie Girl', onList: true, ticked: true },
    { mmsi: '338111222', name: 'Salty Dog', onList: true, ticked: false },
  ]);
});

test('add resolves a boat, adds it, loads the card and ticks it', async () => {
  // The card's load reads the server list, which now holds the new boat.
  const card = cardOf({
    onLoad: (self) => {
      if (!self.state.boats.some((row) => row.mmsi === NORTHERN.mmsi)) {
        self.state.boats.push({ mmsi: NORTHERN.mmsi, name: NORTHERN.name });
      }
    },
  });
  const { voice, client } = voiceOf({ card });
  const reply = await voice.add({ query: 'Northern Light' });
  assert.equal(reply.ok, true);
  assert.equal(reply.existed, false);
  assert.equal(reply.ticked, true);
  assert.deepEqual(client.calls.add, [
    { mmsi: '316999888', name: 'Northern Light' },
  ]);
  assert.equal(card.loaded, 1, 'the new boat is in the list before the tick');
  assert.deepEqual(card.ticks, [{ mmsi: ['316999888'], on: true }]);
  assert.equal(reply.boat.mmsi, '316999888');
  assert.equal(reply.boat.name, 'Northern Light');
  assert.equal(reply.boat.onList, true);
});

test('add with ticked false adds the boat and leaves the ticks alone', async () => {
  const { voice, client, card } = voiceOf();
  const reply = await voice.add({ query: 'Northern Light', ticked: false });
  assert.equal(reply.ok, true);
  assert.equal(reply.ticked, false);
  assert.equal(client.calls.add.length, 1);
  assert.deepEqual(card.ticks, []);
});

test('add without a card ticks through the client selection', async () => {
  const { voice, client } = voiceOf({ card: null });
  const reply = await voice.add({ mmsi: '316999888' });
  assert.equal(reply.ok, true);
  assert.deepEqual(client.calls.add, [
    { mmsi: '316999888', name: 'Northern Light' },
  ]);
  assert.deepEqual(client.calls.select, [['369112000', '316999888']]);
  assert.equal(reply.ticked, true);
});

test('two boats with one name ask which one, with rows to choose from', async () => {
  const { voice, client } = voiceOf();
  const reply = await voice.add({ query: 'Annie Girl' });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'NEEDS_CLARIFICATION');
  assert.equal(reply.say, 'Several boats match; which one?');
  assert.equal(reply.candidates.length, 2);
  const types = reply.candidates.map((row) => row.type).sort();
  assert.deepEqual(types, ['Pleasure craft', 'Tug']);
  assert.equal(reply.candidates[0].lengthFt !== undefined, true);
  assert.equal(reply.candidates[0].flag, 'US');
  assert.deepEqual(client.calls.add, [], 'nothing was added');
});

test('tick reads the list first and saves through the card', async () => {
  const { voice, card, client } = voiceOf();
  const reply = await voice.tick({ query: 'Salty Dog' });
  assert.equal(reply.ok, true);
  assert.equal(reply.ticked, true);
  assert.equal(reply.tickedCount, 2);
  assert.deepEqual(card.ticks, [{ mmsi: ['338111222'], on: true }]);
  assert.equal(client.calls.search.length, 0, 'a listed boat needs no search');
});

test('tick untick removes the boat from the ticks', async () => {
  const { voice, card } = voiceOf();
  const reply = await voice.tick({ query: 'Annie Girl', ticked: false });
  assert.equal(reply.ok, true);
  assert.equal(reply.ticked, false);
  assert.deepEqual(card.ticks, [{ mmsi: ['369112000'], on: false }]);
});

test('tick of a boat that is not on the shared list says so', async () => {
  const { voice, card } = voiceOf();
  const reply = await voice.tick({ query: 'Lady D' });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'NOT_ON_LIST');
  assert.equal(
    reply.say,
    'That boat is not on the shared list yet; add it first.',
  );
  assert.deepEqual(card.ticks, []);
});

test('tick by MMSI that is not on the list says so', async () => {
  const { voice } = voiceOf();
  const reply = await voice.tick({ mmsi: '367162710' });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'NOT_ON_LIST');
});

test('spots answers a named boat and hands the range to the card', async () => {
  const { voice, card } = voiceOf();
  const reply = await voice.spots({
    query: 'Salty Dog',
    from: '2026-11-01',
    to: '2026-11-10',
    area: 'gulf',
    stopMaxKn: 0.5,
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.from, '2026-11-01');
  assert.equal(reply.to, '2026-11-10');
  assert.equal(reply.mode, 'stopped');
  assert.equal(reply.spotCount, 6);
  assert.equal(reply.spots.length, 5, 'the top five only');
  assert.deepEqual(reply.spots[0], {
    rank: 1,
    lat: 29.1235,
    lon: -88.9877,
    visits: 4,
    hours: 2.3,
    boats: 1,
    first: '2026-01-01',
    last: '2026-01-02',
  });
  assert.deepEqual(reply.boats, [
    { mmsi: '369112000', name: 'Annie Girl', reports: 120, visits: 4 },
  ]);
  assert.equal(reply.note, SPOTS_NOTE);
  assert.equal(card.opened, 1);
  // Run on the named boat alone, then the person's own ticks come back.
  assert.deepEqual(card.ranWith, [['338111222']]);
  assert.deepEqual(card.selections, [['338111222'], ['369112000']]);
  assert.deepEqual([...card.state.selected], ['369112000']);
  assert.deepEqual(card.applied[0], {
    from: '2026-11-01',
    to: '2026-11-10',
    stopMaxKn: 0.5,
    area: 'gulf',
  });
});

test('spots with no boat uses the ticks and changes only what was asked', async () => {
  const { voice, card } = voiceOf();
  const reply = await voice.spots({});
  assert.equal(reply.ok, true);
  assert.equal(reply.from, '2026-10-01', 'the card keeps its own dates');
  assert.equal(reply.to, '2026-11-20');
  assert.equal(reply.mode, 'stopped');
  assert.deepEqual(card.applied, [{}]);
  assert.equal(card.runs, 1);
});

test('spots with nothing ticked asks for a boat', async () => {
  const { voice } = voiceOf({ card: cardOf({ selected: [] }) });
  const reply = await voice.spots({});
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'BAD_VALUE');
  assert.equal(reply.say, 'Tick a boat or name one.');
});

test('spots refuses dates that are not a usable range', async () => {
  const { voice, card } = voiceOf();
  for (const args of [
    { from: '2026-11-10', to: '2026-11-01' },
    { from: '2026-11-01', to: '2099-01-01' },
    { from: '2026-02-31', to: '2026-03-01' },
    { from: '01/11/2026', to: '2026-11-10' },
    { from: '2025-01-01', to: '2026-11-10' },
  ]) {
    const reply = await voice.spots(args);
    assert.equal(reply.ok, false, `${args.from}..${args.to}`);
    assert.equal(reply.code, 'BAD_VALUE');
    assert.match(reply.say, /YYYY-MM-DD/);
  }
  assert.equal(card.runs, 0, 'nothing ran');
});

test('spots refuses a speed band whose minimum is not below its maximum', async () => {
  const { voice } = voiceOf();
  const reply = await voice.spots({ mode: 'band', minKn: 8, maxKn: 2 });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'BAD_VALUE');
  assert.match(reply.say, /minimum below the maximum/);
});

test('spots accepts a usable speed band', async () => {
  const { voice, card } = voiceOf();
  const reply = await voice.spots({ mode: 'band', minKn: 2, maxKn: 8 });
  assert.equal(reply.ok, true);
  assert.equal(reply.mode, 'band');
  assert.deepEqual(card.applied[0], { mode: 'band', minKn: 2, maxKn: 8 });
});

test('a history run that does not finish is FAILED, in the card’s words', async () => {
  const { voice } = voiceOf({ card: cardOf({ run: () => null }) });
  const reply = await voice.spots({});
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'FAILED');
  assert.equal(
    reply.say,
    'The history run did not finish; the card shows why.',
  );
});

test('spots on a boat that is not on the list says so', async () => {
  const { voice, card } = voiceOf();
  const reply = await voice.spots({ query: 'Lady D' });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'NOT_ON_LIST');
  assert.equal(card.runs, 0);
});

test('fly reads the last position and gives it to the map', async () => {
  const { voice, flown } = voiceOf();
  const reply = await voice.fly({ query: 'Salty Dog' });
  assert.equal(reply.ok, true);
  assert.deepEqual(flown, [{ lat: 29.1, lon: -88.5 }]);
  assert.equal(reply.lat, 29.1);
  assert.equal(reply.lon, -88.5);
  assert.equal(reply.lastSeen, '2026-11-25');
  assert.equal(reply.boat.mmsi, '338111222');
});

test('fly by MMSI looks the boat up in the directory', async () => {
  const { voice, flown } = voiceOf();
  const reply = await voice.fly({ mmsi: '369112000' });
  assert.equal(reply.ok, true);
  assert.deepEqual(flown, [{ lat: 29.5, lon: -88.2 }]);
});

test('fly with no known position answers NO_POSITION and moves nothing', async () => {
  const { voice, flown } = voiceOf();
  const reply = await voice.fly({ query: 'Lady D' });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'NO_POSITION');
  assert.equal(reply.say, 'No last position is known for that boat.');
  assert.deepEqual(flown, []);
});

test('open expands the card and reads it back', async () => {
  const { voice, card } = voiceOf();
  const reply = await voice.open();
  assert.equal(reply.ok, true);
  assert.equal(reply.open, true);
  assert.equal(card.opened, 1);
});

test('every action answers UNAVAILABLE when the card and client are gone', async () => {
  const voice = createBoatsVoice({ panel: () => null, client: null });
  for (const action of BOATS_VOICE_ACTIONS) {
    const reply = await voice[action]({ query: 'Salty Dog' });
    assert.equal(reply.ok, false, action);
    assert.equal(reply.code, 'UNAVAILABLE', action);
    assert.equal(typeof reply.say, 'string', action);
  }
});

test('a caught error never puts its message, a URL or a header in the reply', async () => {
  const secret = 'Bearer SYNTH-abc123SECRETXYZ https://user:pw@es.example';
  const client = clientOf({
    search: async () => {
      const error = new Error(secret);
      error.code = secret;
      throw error;
    },
  });
  const { voice } = voiceOf({ client });
  const reply = await voice.find({ query: 'Salty' });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'FAILED');
  const text = JSON.stringify(reply);
  for (const piece of ['SYNTH', 'abc123', 'user:pw', 'es.example', 'Bearer']) {
    assert.equal(text.includes(piece), false, piece);
  }
  assert.equal(
    Object.hasOwn(reply, 'reason'),
    false,
    'no code that is not one',
  );
  assert.equal(reply.error, reply.say, 'error is the same fixed sentence');
});

test('a short client code is passed through as `reason`', async () => {
  const client = clientOf({
    search: async () => {
      const error = new Error('es 504 at proxy gev-history-vessels-noaa');
      error.code = 'es-timeout';
      throw error;
    },
  });
  const { voice } = voiceOf({ client });
  const reply = await voice.find({ query: 'Salty' });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'FAILED');
  assert.equal(reply.reason, 'es-timeout');
  assert.equal(reply.error, reply.say);
  assert.equal(
    JSON.stringify(reply).includes('gev-history-vessels-noaa'),
    false,
  );
});

test('no method throws, whatever it is handed', async () => {
  const voice = createBoatsVoice({
    panel: () => {
      throw new Error('the card is gone');
    },
    client: null,
    flyTo: null,
    now: () => TODAY,
  });
  const args = [undefined, null, {}, [], 'Salty Dog', { query: 12345 }];
  for (const action of BOATS_VOICE_ACTIONS) {
    for (const value of args) {
      const reply = await voice[action](value);
      assert.equal(typeof reply, 'object', `${action} answered`);
      assert.equal(typeof reply.ok, 'boolean', action);
    }
  }
});

test('a bad MMSI is refused before any request', async () => {
  const { voice, client } = voiceOf();
  const reply = await voice.fly({ mmsi: '36911200' });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'BAD_VALUE');
  assert.match(reply.say, /nine digits/);
  assert.deepEqual(client.calls.search, []);
});

test('a facets answer that is still loading is not kept for the next find', async () => {
  let status = 'loading';
  const { voice, client } = voiceOf({
    client: clientOf({
      facets: () => ({
        status,
        types: status === 'ready' ? [{ name: 'Cargo', count: 1 }] : [],
        flags: [],
      }),
    }),
  });
  const first = await voice.find({ type: 'cargo' });
  assert.equal(first.ok, false);
  assert.equal(first.code, 'DIRECTORY_LOADING');
  status = 'ready';
  const second = await voice.find({ type: 'cargo' });
  assert.equal(second.ok, true, 'the ready answer is read, not the stale one');
  assert.equal(client.calls.facets, 2);
  await voice.find({ type: 'cargo' });
  assert.equal(client.calls.facets, 2, 'a ready answer is kept');
});

test('tick refreshes a stale card first, so a boat the server lists can be ticked', async () => {
  // The card's first load has not landed: its own list is empty.
  const card = cardOf({
    boats: [],
    selected: [],
    onLoad: (self) => {
      self.state.boats = LISTED.map((row) => ({ ...row }));
    },
  });
  const { voice } = voiceOf({ card });
  const reply = await voice.tick({ query: 'Salty Dog' });
  assert.equal(card.loaded, 1, 'the card is loaded before the tick');
  assert.equal(reply.ok, true);
  assert.equal(reply.ticked, true);
});

test('a tick that does not land is a failure, never ok with the old state', async () => {
  const card = cardOf({ boats: [], selected: [] });
  const { voice } = voiceOf({ card });
  const reply = await voice.tick({ query: 'Salty Dog' });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'FAILED');
  assert.equal(reply.say, 'The tick did not save; the card shows why.');
});

test('spots with no boat named reads the ticks after refreshing the card', async () => {
  const card = cardOf({
    selected: [],
    onLoad: (self) => {
      self.state.selected = new Set(['369112000']);
    },
  });
  const { voice } = voiceOf({ card });
  const reply = await voice.spots({});
  assert.equal(reply.ok, true);
  assert.deepEqual(card.ranWith, [['369112000']]);
});

test('spots on a named boat the stale card cannot select fails and keeps the ticks', async () => {
  const card = cardOf({ boats: [], selected: [] });
  const { voice } = voiceOf({ card });
  const reply = await voice.spots({ mmsi: '338111222' });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, 'FAILED');
  assert.equal(card.runs, 0, 'no run on the wrong boats');
});

test('the ticks come back even when the run throws', async () => {
  const card = cardOf({
    run: () => {
      throw new Error('synthetic');
    },
  });
  const { voice } = voiceOf({ card });
  const reply = await voice.spots({ query: 'Salty Dog' });
  assert.equal(reply.ok, false);
  assert.deepEqual([...card.state.selected], ['369112000']);
});

test('rows carry the call sign so same-name boats can be told apart', async () => {
  const { voice } = voiceOf({
    client: clientOf({
      directory: [
        { ...ANNIE, callSign: 'WDG7499' },
        { ...ANNIE_TWO, callSign: 'WXY1234' },
      ],
    }),
  });
  const reply = await voice.add({ query: 'Annie' });
  assert.equal(reply.code, 'NEEDS_CLARIFICATION');
  assert.deepEqual(
    reply.candidates.map((row) => row.callSign),
    ['WDG7499', 'WXY1234'],
  );
});

test('a directory that is off or unreadable is not called "still loading"', async () => {
  for (const status of ['off', 'unreadable']) {
    const { voice } = voiceOf({ client: clientOf({ status }) });
    const reply = await voice.find({ query: 'Salty' });
    assert.equal(reply.ok, false);
    assert.equal(reply.code, 'UNAVAILABLE', status);
    assert.equal(
      reply.say,
      'The boat directory is not available on this server right now.',
    );
    assert.equal(reply.error, reply.say);
  }
});

test('every refusal carries error and say as the same fixed sentence', async () => {
  const { voice } = voiceOf();
  for (const reply of [
    await voice.find({}),
    await voice.tick({ query: 'Nobody At All' }),
    await voice.spots({ from: '2026-13-01', to: '2026-12-01' }),
  ]) {
    assert.equal(reply.ok, false);
    assert.equal(typeof reply.say, 'string');
    assert.equal(reply.error, reply.say);
  }
});

test('the action list, the tool schema and the router agree', async () => {
  const { GEV_ACTION_SCHEMAS } = await import('../../voice/actionSchemas.js');
  const fs = await import('node:fs');
  const tool = GEV_ACTION_SCHEMAS.find((item) => item.name === 'control_boats');
  assert.deepEqual(tool.parameters.properties.action.enum, [
    ...BOATS_VOICE_ACTIONS,
  ]);
  const router = fs.readFileSync(
    new URL('../../voice/gevActions.js', import.meta.url),
    'utf8',
  );
  const listed = router.match(/const BOAT_ACTIONS = \[([^\]]*)\]/)?.[1] ?? '';
  assert.deepEqual(
    [...listed.matchAll(/'([a-z]+)'/g)].map((m) => m[1]),
    [...BOATS_VOICE_ACTIONS],
  );
});

test('a call sign picks one boat even when a name prefix matches several', async () => {
  const client = clientOf({
    directory: [
      { ...ANNIE, callSign: 'WDG7499' },
      { ...ANNIE_TWO, callSign: 'WXY1234' },
    ],
    search: async (params) => {
      // The directory matches a call sign exactly, as esQueries does.
      const rows = [
        { ...ANNIE, callSign: 'WDG7499' },
        { ...ANNIE_TWO, callSign: 'WXY1234' },
      ];
      const q = String(params.q ?? '').toLowerCase();
      const hits = rows.filter(
        (row) =>
          row.callSign.toLowerCase() === q ||
          row.name.toLowerCase().startsWith(q) ||
          row.mmsi === q,
      );
      return { status: 'ready', boats: hits, total: hits.length };
    },
  });
  const { voice, flown } = voiceOf({ client });
  const found = await voice.find({ query: 'wdg7499' });
  assert.equal(found.ok, true);
  assert.deepEqual(
    found.boats.map((row) => row.callSign),
    ['WDG7499'],
  );
  const fly = await voice.fly({ query: 'WDG7499' });
  assert.equal(fly.ok, true);
  assert.equal(fly.boat.mmsi, ANNIE.mmsi);
  assert.deepEqual(flown, [{ lat: 29.5, lon: -88.2 }]);
});

test('add says so when the boat went on the list but the tick did not save', async () => {
  // The card cannot tick a boat its list does not hold (no load fills it).
  const { voice } = voiceOf({ card: cardOf({ boats: [], selected: [] }) });
  const reply = await voice.add({ query: 'Northern Light' });
  assert.equal(reply.ok, true);
  assert.equal(reply.ticked, false);
  assert.equal(
    reply.say,
    'The boat is on the shared list, but the tick did not save; tick it on the card.',
  );
});

test('a named run whose ticks cannot be put back says so', async () => {
  const card = cardOf();
  const real = card.setSelection.bind(card);
  let calls = 0;
  card.setSelection = async (mmsi) => {
    calls += 1;
    // The first call (the named boat) lands; the restore is refused and the
    // card keeps the one-boat ticks.
    if (calls === 1) return real(mmsi);
    return [...card.state.selected];
  };
  const { voice } = voiceOf({ card });
  const reply = await voice.spots({ query: 'Salty Dog' });
  assert.equal(reply.ok, true);
  assert.equal(reply.ticksRestored, false);
  assert.equal(
    reply.say,
    'Your earlier ticks could not be put back after this run; tick them again on the card.',
  );
});
