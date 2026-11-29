/**
 * The Find boats pop-up: its three directory states, the row and ticked adds,
 * the debounced search, and closing with Escape back to the opener.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { Window } from 'happy-dom';
import {
  DIRECTORY_LINES,
  RESULT_COLUMNS,
  SEARCH_DELAY_MS,
  openBoatFinder,
} from './finder.js';

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const BOAT = {
  mmsi: '369112000',
  name: 'Annie Girl',
  typeName: 'Pleasure craft',
  lengthFt: 44.6,
  flag: 'US',
  lastSeen: '2026-06-01T12:00:00.000Z',
  daysSeen: 512,
};

function setup({ me, search, facets, add, addMany, viewRect } = {}) {
  const window = new Window({ url: 'http://localhost/' });
  const document = window.document;
  document.body.innerHTML = '<button id="opener">Find boats</button>';
  const opener = document.getElementById('opener');
  // Focus the opener the way a click would, then watch the return of focus.
  opener.focus();
  const restore = opener.focus.bind(opener);
  let focused = 0;
  opener.focus = () => {
    focused += 1;
    restore();
  };
  const calls = [];
  const client = {
    me: async () => {
      calls.push(['me']);
      return me ?? { user: 'brandon', admin: false, directory: 'ready' };
    },
    facets: async () => {
      calls.push(['facets']);
      return (
        facets ?? {
          status: 'ready',
          types: [{ name: 'Fishing', count: 3 }],
          flags: [{ name: 'US', count: 4 }],
        }
      );
    },
    search: async (params) => {
      calls.push(['search', params]);
      if (typeof search === 'function') return search(params);
      return search ?? { status: 'ready', total: 1, boats: [BOAT] };
    },
    add: async (boat) => {
      calls.push(['add', boat]);
      if (add) return add(boat);
      return { boat: { ...BOAT, ...boat, canRemove: true }, existed: false };
    },
    addMany: async (boats) => {
      calls.push(['addMany', boats]);
      if (addMany) return addMany(boats);
      return {
        added: boats.map((boat) => ({ ...boat, canRemove: true })),
        existed: [],
        refused: [],
      };
    },
  };
  const added = [];
  const finder = openBoatFinder({
    document,
    client,
    viewRect: viewRect ?? (() => [-88.5, 29.5, -87.5, 30.5]),
    onAdded: (boat) => added.push(boat),
  });
  const fire = (node, type, init) => {
    const Ctor =
      type === 'keydown'
        ? (window.KeyboardEvent ?? window.Event)
        : window.Event;
    node.dispatchEvent(new Ctor(type, init));
  };
  return {
    window,
    document,
    finder,
    calls,
    added,
    opener,
    focused: () => focused,
    fire,
    byAttr: (attr) => document.querySelector(`[${attr}]`),
    rows: () => [...document.querySelectorAll('tbody tr[data-bh-mmsi]')],
  };
}

test('a ready directory lists the row columns and an Add button per row', async () => {
  const { document, calls, added, rows } = setup();
  await wait();
  assert.deepEqual(calls[0], ['me']);
  assert.equal(
    document.querySelectorAll('thead th').length,
    RESULT_COLUMNS.length + 2,
  );
  const heads = [...document.querySelectorAll('thead th')].map(
    (th) => th.textContent,
  );
  assert.deepEqual(heads.slice(1, -1), [...RESULT_COLUMNS]);
  const [row] = rows();
  assert.ok(row, 'one result row');
  const cells = [...row.querySelectorAll('td')].map((td) => td.textContent);
  assert.equal(cells[1], 'Annie Girl');
  assert.equal(cells[2], 'Pleasure craft');
  assert.equal(cells[3], '44.6');
  assert.equal(cells[4], 'US');
  assert.equal(cells[5], '2026-06-01');
  assert.equal(cells[6], '512');
  assert.equal(cells[7], '369112000');

  row.querySelector('[data-bh-add="369112000"]').click();
  await wait();
  assert.deepEqual(
    calls.filter(([name]) => name === 'add'),
    [['add', { mmsi: '369112000', name: 'Annie Girl' }]],
  );
  assert.equal(added.length, 1);
  assert.equal(added[0].mmsi, '369112000');
  assert.equal(
    row.querySelector('[data-bh-add="369112000"]').textContent,
    'Added',
  );
});

test('Add ticked adds every ticked row through the bulk call', async () => {
  const { document, calls, added, rows, fire } = setup({
    search: {
      status: 'ready',
      total: 2,
      boats: [BOAT, { ...BOAT, mmsi: '367162710', name: 'Lady D' }],
    },
  });
  await wait();
  const [first, second] = rows();
  for (const row of [first, second]) {
    const tick = row.querySelector('input[type="checkbox"]');
    tick.checked = true;
    fire(tick, 'change');
  }
  document.querySelector('[data-bh-add-ticked]').click();
  await wait();
  const bulk = calls.find(([name]) => name === 'addMany');
  assert.deepEqual(bulk[1], [
    { mmsi: '369112000', name: 'Annie Girl' },
    { mmsi: '367162710', name: 'Lady D' },
  ]);
  assert.equal(added.length, 2);
});

test('a loading directory states its line and still adds a typed MMSI', async () => {
  const { document, calls, added, fire } = setup({
    me: { user: 'brandon', admin: false, directory: 'loading' },
  });
  await wait();
  assert.equal(
    document.querySelector('[data-bh-finder-status]').textContent,
    DIRECTORY_LINES.loading,
  );
  const manual = document.querySelector('[data-bh-manual]');
  assert.equal(document.querySelector('.gev-bh-finder-manual').hidden, false);
  assert.equal(document.querySelector('[data-bh-finder-table]').hidden, true);
  assert.deepEqual(
    calls.filter(([name]) => name === 'search'),
    [],
    'no directory search is attempted',
  );

  manual.value = '1234';
  document.querySelector('[data-bh-manual-add]').click();
  await wait();
  assert.deepEqual(
    calls.filter(([name]) => name === 'add'),
    [],
    'a short MMSI adds nothing',
  );

  manual.value = '303421000';
  fire(manual, 'change');
  document.querySelector('[data-bh-manual-add]').click();
  await wait();
  assert.deepEqual(
    calls.filter(([name]) => name === 'add'),
    [['add', { mmsi: '303421000' }]],
  );
  assert.equal(added[0].mmsi, '303421000');
});

test('an unreadable directory states its line', async () => {
  const { document } = setup({
    me: { user: 'brandon', admin: false, directory: 'unreadable' },
  });
  await wait();
  assert.equal(
    document.querySelector('[data-bh-finder-status]').textContent,
    DIRECTORY_LINES.unreadable,
  );
  assert.equal(document.querySelector('.gev-bh-finder-manual').hidden, false);
  assert.equal(document.querySelector('[data-bh-finder-table]').hidden, true);
});

test('an off server states it is not configured and still adds a typed MMSI', async () => {
  const { document } = setup({
    me: { user: 'brandon', admin: false, directory: 'off' },
  });
  await wait();
  assert.equal(
    document.querySelector('[data-bh-finder-status]').textContent,
    DIRECTORY_LINES.off,
  );
  assert.equal(document.querySelector('.gev-bh-finder-controls').hidden, true);
  // review r2: the boat list works without the directory, so the MMSI box
  // stays (it was hidden here before, which left no way to add a boat)
  assert.equal(document.querySelector('.gev-bh-finder-manual').hidden, false);
  assert.equal(document.querySelector('[data-bh-finder-table]').hidden, true);
});

test('typing searches after the pause, with the area and the map view box', async () => {
  const { document, calls, fire } = setup();
  await wait();
  calls.length = 0;
  const input = document.querySelector('[data-bh-search]');
  input.value = 'annie';
  fire(input, 'input');
  await wait(SEARCH_DELAY_MS - 100);
  assert.deepEqual(
    calls.filter(([name]) => name === 'search'),
    [],
    'nothing before the pause',
  );
  await wait(180);
  const search = calls.find(([name]) => name === 'search');
  assert.ok(search, 'the search went out');
  assert.equal(search[1].q, 'annie');
  assert.equal(search[1].area, 'any');
  assert.equal(search[1].bbox, undefined);
  assert.equal(search[1].limit, 50);
  assert.equal(search[1].sort, 'name');
  assert.equal(search[1].dir, 'asc');

  const area = document.querySelector('[data-bh-area]');
  area.value = 'view';
  fire(area, 'change');
  await wait();
  const withArea = calls.filter(([name]) => name === 'search').at(-1);
  assert.equal(withArea[1].area, 'view');
  assert.deepEqual(withArea[1].bbox, [-88.5, 29.5, -87.5, 30.5]);
});

test('a length bound searches after the pause, with the bound in the query', async () => {
  const { document, calls, fire } = setup();
  await wait();
  calls.length = 0;
  const min = document.querySelector('[data-bh-len-min]');
  min.value = '30';
  fire(min, 'input');
  await wait(SEARCH_DELAY_MS - 100);
  assert.deepEqual(
    calls.filter(([name]) => name === 'search'),
    [],
    'nothing before the pause',
  );
  await wait(220);
  const first = calls.filter(([name]) => name === 'search').at(-1);
  assert.ok(first, 'the shortest-length change searched the directory');
  assert.equal(first[1].lenMin, '30');
  assert.equal(first[1].lenMax, undefined);

  const max = document.querySelector('[data-bh-len-max]');
  max.value = '60';
  fire(max, 'change');
  await wait(SEARCH_DELAY_MS + 120);
  const second = calls.filter(([name]) => name === 'search').at(-1);
  assert.equal(second[1].lenMin, '30');
  assert.equal(second[1].lenMax, '60');
});

test('Escape closes the pop-up and focus returns to the opener', async () => {
  const { document, finder, fire, focused } = setup();
  await wait();
  assert.ok(document.querySelector('[data-bh-finder-dialog]'));
  fire(document, 'keydown', { key: 'Escape' });
  assert.equal(document.querySelector('[data-bh-finder-dialog]'), null);
  assert.equal(focused(), 1);
  // A second Escape is harmless.
  fire(document, 'keydown', { key: 'Escape' });
  assert.equal(focused(), 1);
  assert.equal(typeof finder.close, 'function');
});

test('the Close button closes the pop-up too', async () => {
  const { document, focused } = setup();
  await wait();
  document.querySelector('.gev-bh-close').click();
  assert.equal(document.querySelector('[data-bh-finder-overlay]'), null);
  assert.equal(focused(), 1);
});

test('a failed search is named by its code, never by the reply text', async () => {
  const { document } = setup({
    search: async () => {
      const error = new Error('es_403 index gev-vessel-directory denied');
      error.code = 'unreadable';
      throw error;
    },
  });
  await wait();
  const note = document.querySelector('.gev-bh-finder-note').textContent;
  assert.match(note, /Search failed \(unreadable\)/);
  assert.equal(note.includes('gev-vessel-directory'), false);
});

test('the directory lines are the design’s own words', () => {
  assert.deepEqual(
    { ...DIRECTORY_LINES },
    {
      loading: 'Boat directory still loading — add a boat by its 9-digit MMSI',
      unreadable: 'Boat directory is not readable yet',
      off: 'Boat history is not configured on this server',
    },
  );
});
