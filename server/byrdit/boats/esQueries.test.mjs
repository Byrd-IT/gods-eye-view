// Byrd-IT boat history: the Elasticsearch query shapes (card t_18bdc983).
//
// These tests pin the rules the design contract states for the query layer and
// nothing else: every report query carries the mmsi list AND the @timestamp
// range AND the area box, the count query keeps the area out of its outer
// query, the two streams are never named together, and the directory body is
// built from validated, clamped parameters only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRECTORY_LIMIT_MAX,
  GULF_BBOX,
  countQuery,
  directoryBody,
  directoryReportQuery,
  directoryStatusOf,
  esUnreadable,
  geoBoundingBox,
  historyQuery,
  parseCountAnswer,
  parseDirectoryQuery,
  parseDirectoryReportCounts,
  parseLocation,
  validBbox,
} from './esQueries.js';

const BOX = [-97.5, 25.0, -93.0, 30.0];
const RANGE = { mmsi: ['369112000', '367162710'], fromMs: 0, toMs: 86_400_000 };

/** Every filter list of a query, flattened. */
function filters(query) {
  return query?.bool?.filter ?? [];
}

const hasTerms = (filter) =>
  filter?.terms?.mmsi?.length > 0 && typeof filter.terms.mmsi[0] === 'string';
const hasRange = (filter) => filter?.range?.['@timestamp'] !== undefined;
const hasGeo = (filter) => filter?.geo_bounding_box?.location !== undefined;

test('historyQuery: mmsi list AND time range AND the area box', () => {
  const query = historyQuery({ ...RANGE, bbox: BOX });
  const list = filters(query);
  assert.equal(list.length, 3);
  assert.ok(list.some(hasTerms));
  assert.ok(list.some(hasRange));
  const geo = list.find(hasGeo).geo_bounding_box.location;
  assert.deepEqual(geo.top_left, { lat: 30, lon: -97.5 });
  assert.deepEqual(geo.bottom_right, { lat: 25, lon: -93 });
  const range = list.find(hasRange).range['@timestamp'];
  assert.equal(range.gte, '1970-01-01T00:00:00.000Z');
  assert.equal(range.lt, '1970-01-02T00:00:00.000Z');
});

test('countQuery: counts every report in the range, inArea inside the box', () => {
  const body = countQuery({ ...RANGE, bbox: BOX });
  assert.equal(body.size, 0);
  const list = filters(body.query);
  assert.ok(list.some(hasTerms));
  assert.ok(list.some(hasRange));
  assert.ok(
    !list.some((filter) => filter?.geo_bounding_box),
    'the outer query has no area filter: reports counts the whole range',
  );
  assert.equal(body.aggs.boats.terms.field, 'mmsi');
  assert.equal(body.aggs.boats.terms.size, RANGE.mmsi.length);
  assert.ok(hasGeo(body.aggs.boats.aggs.inArea.filter));
});

test('parseCountAnswer reads reports and inArea per boat', () => {
  const counts = parseCountAnswer({
    aggregations: {
      boats: {
        buckets: [
          { key: '369112000', doc_count: 1200, inArea: { doc_count: 900 } },
          { key: '367162710', doc_count: 5, inArea: { doc_count: 0 } },
          { key: 'not-an-mmsi', doc_count: 4 },
        ],
      },
    },
  });
  assert.equal(counts.size, 2);
  assert.deepEqual(counts.get('369112000'), { reports: 1200, inArea: 900 });
  assert.deepEqual(counts.get('367162710'), { reports: 5, inArea: 0 });
});

test('parseLocation reads every shape the streams store', () => {
  assert.deepEqual(parseLocation({ lat: 29.5, lon: -94.5 }), {
    lat: 29.5,
    lon: -94.5,
  });
  assert.deepEqual(parseLocation([-94.5, 29.5]), { lat: 29.5, lon: -94.5 });
  assert.deepEqual(parseLocation('29.5,-94.5'), { lat: 29.5, lon: -94.5 });
  assert.deepEqual(parseLocation('POINT (-94.5 29.5)'), {
    lat: 29.5,
    lon: -94.5,
  });
  assert.equal(parseLocation('POINT (nonsense)'), null);
  assert.equal(parseLocation({ lat: 200, lon: 0 }), null);
  assert.equal(parseLocation(null), null);
});

test('validBbox refuses inverted and out-of-range boxes', () => {
  assert.deepEqual(validBbox(['-97.5', '25', '-93', '30']), BOX);
  assert.equal(validBbox([-93, 25, -97.5, 30]), null, 'west of east');
  assert.equal(validBbox([-97.5, 30, -93, 25]), null, 'south of north');
  assert.equal(validBbox([-200, 25, -93, 30]), null);
  assert.equal(validBbox([1, 2, 3]), null);
  assert.equal(validBbox('nope'), null);
});

test('directory: q is a case-insensitive prefix over name, names and mmsi', () => {
  const query = parseDirectoryQuery(new URLSearchParams('q=  annie  '));
  assert.equal(query.q, 'annie');
  const should = directoryBody(query).query.bool.filter[0].bool;
  assert.equal(should.minimum_should_match, 1);
  assert.deepEqual(should.should[0], {
    prefix: { name: { value: 'annie', case_insensitive: true } },
  });
  assert.deepEqual(should.should[1], {
    prefix: { 'names.name': { value: 'annie', case_insensitive: true } },
  });
  assert.deepEqual(should.should[2], {
    term: { call_sign: { value: 'annie', case_insensitive: true } },
  });
  assert.deepEqual(should.should[3], { prefix: { mmsi: 'annie' } });
});

test('directory: q is capped at 40 characters', () => {
  const query = parseDirectoryQuery(new URLSearchParams(`q=${'a'.repeat(80)}`));
  assert.equal(query.q.length, 40);
});

test('directory: type, flag, length and last-seen filters', () => {
  const query = parseDirectoryQuery(
    new URLSearchParams(
      'type=Tug&flag=US&lenMin=30&lenMax=55.5&seenSince=2026-01-02',
    ),
  );
  const list = directoryBody(query).query.bool.filter;
  assert.ok(list.some((f) => deepEqual(f, { term: { type_name: 'Tug' } })));
  assert.ok(list.some((f) => deepEqual(f, { term: { flag: 'US' } })));
  assert.ok(
    list.some((f) =>
      deepEqual(f, { range: { length_ft: { gte: 30, lte: 55.5 } } }),
    ),
  );
  assert.ok(
    list.some((f) =>
      deepEqual(f, {
        range: { last_seen: { gte: '2026-01-02T00:00:00.000Z' } },
      }),
    ),
  );
});

function deepEqual(actual, expected) {
  try {
    assert.deepEqual(actual, expected);
    return true;
  } catch {
    return false;
  }
}

test('directory: an area filters last_position unless reports=1', () => {
  const plain = parseDirectoryQuery(new URLSearchParams('area=gulf'));
  const filtered = directoryBody(plain).query.bool.filter;
  const geo = filtered.find((f) => f?.geo_bounding_box?.last_position);
  assert.ok(geo, 'area without reports filters the directory position');
  assert.equal(geo.geo_bounding_box.last_position.top_left.lat, GULF_BBOX[3]);

  const reported = parseDirectoryQuery(
    new URLSearchParams('area=gulf&reports=1&bbox=-97,25,-93,30'),
  );
  const body = directoryBody(reported);
  assert.ok(
    !(body.query.bool?.filter ?? []).some((f) => f?.geo_bounding_box),
    'reports=1 lets the report pass decide, so no last_position filter',
  );

  const view = parseDirectoryQuery(
    new URLSearchParams('area=view&bbox=-97,25,-93,30&reports=1'),
  );
  assert.deepEqual(view.area.bbox, [-97, 25, -93, 30]);
});

test('directory: gulf ignores the bbox sent', () => {
  const query = parseDirectoryQuery(
    new URLSearchParams('area=gulf&bbox=-1,-1,1,1'),
  );
  assert.deepEqual(query.area.bbox, [...GULF_BBOX]);
});

test('directory: sort map, direction and missing _last', () => {
  const fields = {
    name: 'name',
    length: 'length_ft',
    lastSeen: 'last_seen',
    daysSeen: 'days_seen',
    type: 'type_name',
    flag: 'flag',
  };
  for (const [sort, field] of Object.entries(fields)) {
    const body = directoryBody(
      parseDirectoryQuery(new URLSearchParams(`sort=${sort}&dir=desc`)),
    );
    assert.deepEqual(body.sort, [
      { [field]: { order: 'desc', missing: '_last' } },
    ]);
  }
  const fallback = directoryBody(
    parseDirectoryQuery(new URLSearchParams('sort=nope')),
  );
  assert.deepEqual(fallback.sort, [
    { name: { order: 'asc', missing: '_last' } },
  ]);
});

test('directory: limit defaults to 50 and is clamped to 1..100', () => {
  assert.equal(parseDirectoryQuery(new URLSearchParams('')).limit, 50);
  assert.equal(
    parseDirectoryQuery(new URLSearchParams('limit=500')).limit,
    DIRECTORY_LIMIT_MAX,
  );
  assert.equal(parseDirectoryQuery(new URLSearchParams('limit=0')).limit, 1);
  assert.equal(parseDirectoryQuery(new URLSearchParams('limit=-3')).limit, 1);
  assert.equal(parseDirectoryQuery(new URLSearchParams('limit=7')).limit, 7);
  assert.equal(parseDirectoryQuery(new URLSearchParams('limit=abc')).limit, 50);
  assert.equal(
    directoryBody(parseDirectoryQuery(new URLSearchParams('limit=7'))).size,
    7,
  );
});

test('directory: an empty query is match_all and asks for the exact total', () => {
  const body = directoryBody(parseDirectoryQuery(new URLSearchParams('')));
  assert.deepEqual(body.query, { match_all: {} });
  assert.equal(body.track_total_hits, true);
});

test('directoryReportQuery: mmsi list, area box and a time range', () => {
  const body = directoryReportQuery({
    mmsi: ['369112000'],
    bbox: BOX,
    fromMs: 0,
    toMs: 86_400_000,
  });
  assert.equal(body.size, 0);
  const list = filters(body.query);
  assert.ok(list.some(hasTerms));
  assert.ok(list.some((f) => f?.geo_bounding_box?.location));
  assert.ok(list.some(hasRange));
  assert.equal(body.aggs.boats.terms.size, 1);
});

test('parseDirectoryReportCounts keeps only boats with reports', () => {
  const counts = parseDirectoryReportCounts({
    aggregations: {
      boats: {
        buckets: [
          { key: '369112000', doc_count: 4 },
          { key: '367162710', doc_count: 0 },
        ],
      },
    },
  });
  assert.deepEqual([...counts], [['369112000', 4]]);
});

test('directory status comes from the shard count', () => {
  assert.equal(directoryStatusOf({ _shards: { total: 0 } }), 'loading');
  assert.equal(directoryStatusOf({ _shards: { total: 1 } }), 'ready');
  assert.equal(directoryStatusOf(undefined), 'loading');
  assert.equal(esUnreadable({ reason: 'es_403' }), true);
  assert.equal(esUnreadable({ reason: 'es_timeout' }), false);
});

test('geoBoundingBox maps [w,s,e,n] to top_left/bottom_right', () => {
  assert.deepEqual(geoBoundingBox(BOX, 'last_position'), {
    geo_bounding_box: {
      last_position: {
        top_left: { lat: 30, lon: -97.5 },
        bottom_right: { lat: 25, lon: -93 },
      },
    },
  });
});
