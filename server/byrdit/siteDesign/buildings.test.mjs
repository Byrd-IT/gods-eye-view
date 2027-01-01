// Byrd-IT site design: the buildings puller against synthetic tiles.
//
// Every fixture here is built in the test: box buildings (10 m by 20 m, 5 m
// high) in glb form, positioned by a real node matrix at a real lon/lat, with
// an EXT_structural_metadata property table. Nothing reaches a network.
import { pullBoxAround } from '../../../src/byrdit/siteDesign/units.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {
  errorKind,
  BuildingsError,
  DEFAULT_SERVER_LIMITS,
  MAX_BOX_DEGREES,
  TILE_LEVELS,
  buildingsBaseUrls,
  coverTiles,
  createBuildingsClient,
  maxBoxDegrees,
  decodeBuildingsTile,
  parsePullBox,
} from './buildings.js';

const LON = -97.7;
const LAT = 30.3;
const A = 6378137;
const F = 1 / 298.257223563;
const E2 = F * (2 - F);

/** WGS84 geodetic -> ECEF. */
function ecef(lon, lat, h = 0) {
  const r = Math.PI / 180;
  const n = A / Math.sqrt(1 - E2 * Math.sin(lat * r) ** 2);
  return [
    (n + h) * Math.cos(lat * r) * Math.cos(lon * r),
    (n + h) * Math.cos(lat * r) * Math.sin(lon * r),
    (n * (1 - E2) + h) * Math.sin(lat * r),
  ];
}

/**
 * The tiles' node matrix: local metres (x east, y up, z south) -> the frame
 * the glb stores, which decodeBuildingsTile reads with (X, -Z, Y) = ECEF.
 */
function placementMatrix(lon, lat) {
  const r = Math.PI / 180;
  const e = [-Math.sin(lon * r), Math.cos(lon * r), 0];
  const n = [
    -Math.sin(lat * r) * Math.cos(lon * r),
    -Math.sin(lat * r) * Math.sin(lon * r),
    Math.cos(lat * r),
  ];
  const u = [
    Math.cos(lat * r) * Math.cos(lon * r),
    Math.cos(lat * r) * Math.sin(lon * r),
    Math.sin(lat * r),
  ];
  const s = n.map((value) => -value);
  const o = ecef(lon, lat, 0);
  return [
    e[0],
    e[2],
    -e[1],
    0,
    u[0],
    u[2],
    -u[1],
    0,
    s[0],
    s[2],
    -s[1],
    0,
    o[0],
    o[2],
    -o[1],
    1,
  ];
}

/**
 * A box: four walls as vertical quads (8 triangles) and a flat roof (2).
 * There is no bottom face, exactly like the buildings tiles.
 */
function box({
  gersId,
  name = 'Box',
  height = 5,
  ground = 100,
  method = 'overture',
  x = 0,
  z = 0,
  w = 10,
  d = 20,
}) {
  const base = [
    [x, 0, z],
    [x + w, 0, z],
    [x + w, 0, z + d],
    [x, 0, z + d],
  ];
  const top = base.map(([bx, , bz]) => [bx, height, bz]);
  const positions = [];
  const index = (point) => {
    positions.push(point[0], point[1], point[2]);
    return positions.length / 3 - 1;
  };
  const b = base.map(index);
  const t = top.map(index);
  const indices = [];
  for (let i = 0; i < 4; i += 1) {
    const j = (i + 1) % 4;
    indices.push(b[i], b[j], t[j], b[i], t[j], t[i]);
  }
  indices.push(t[0], t[1], t[2], t[0], t[2], t[3]);
  return {
    positions,
    indices,
    feature: { gersId, name, height, ground, method },
  };
}

function stringPool(values) {
  const offsets = new Uint32Array(values.length + 1);
  const chunks = [];
  let at = 0;
  values.forEach((value, i) => {
    const bytes = Buffer.from(String(value), 'utf8');
    offsets[i] = at;
    chunks.push(bytes);
    at += bytes.length;
  });
  offsets[values.length] = at;
  return { chars: Buffer.concat(chunks), offsets };
}

function glbContainer(gltf, bin) {
  const jsonBytes = Buffer.from(JSON.stringify(gltf), 'utf8');
  const jsonChunk = Buffer.concat([
    jsonBytes,
    Buffer.alloc((4 - (jsonBytes.length % 4)) % 4, 0x20),
  ]);
  const binChunk = Buffer.concat([
    bin,
    Buffer.alloc((4 - (bin.length % 4)) % 4, 0),
  ]);
  const head = Buffer.alloc(12);
  head.writeUInt32LE(0x46546c67, 0);
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + 8 + jsonChunk.length + 8 + binChunk.length, 8);
  const jsonHead = Buffer.alloc(8);
  jsonHead.writeUInt32LE(jsonChunk.length, 0);
  jsonHead.writeUInt32LE(0x4e4f534a, 4);
  const binHead = Buffer.alloc(8);
  binHead.writeUInt32LE(binChunk.length, 0);
  binHead.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([head, jsonHead, jsonChunk, binHead, binChunk]);
}

/**
 * A tile glb holding every box, one property-table row each.
 * @param {ReturnType<typeof box>[]} boxes
 * @param {{ interleaved?: boolean }} [options]
 */
function glb(boxes, { interleaved = false, encoder = null } = {}) {
  const views = [];
  const chunks = [];
  let offset = 0;
  const add = (bytes, extra = {}) => {
    const pad = (4 - (offset % 4)) % 4;
    if (pad) {
      chunks.push(Buffer.alloc(pad));
      offset += pad;
    }
    views.push({
      buffer: 0,
      byteOffset: offset,
      byteLength: bytes.length,
      ...extra,
    });
    chunks.push(bytes);
    offset += bytes.length;
    return views.length - 1;
  };

  const positions = [];
  const indices = [];
  const ids = [];
  let base = 0;
  boxes.forEach((entry, feature) => {
    for (let v = 0; v < entry.positions.length / 3; v += 1) {
      positions.push(
        entry.positions[3 * v],
        entry.positions[3 * v + 1],
        entry.positions[3 * v + 2],
      );
      ids.push(feature);
    }
    for (const value of entry.indices) indices.push(value + base);
    base += entry.positions.length / 3;
  });
  const vertexCount = positions.length / 3;

  let positionView;
  if (interleaved) {
    const bytes = Buffer.alloc(vertexCount * 16);
    for (let i = 0; i < vertexCount; i += 1) {
      bytes.writeFloatLE(positions[3 * i], i * 16);
      bytes.writeFloatLE(positions[3 * i + 1], i * 16 + 4);
      bytes.writeFloatLE(positions[3 * i + 2], i * 16 + 8);
      bytes.writeFloatLE(-1, i * 16 + 12); // padding the reader must skip
    }
    positionView = add(bytes, { byteStride: 16 });
  } else {
    const bytes = Buffer.alloc(vertexCount * 12);
    positions.forEach((value, i) => bytes.writeFloatLE(value, i * 4));
    positionView = add(bytes);
    if (encoder) {
      const packed = Buffer.from(
        encoder.encodeGltfBuffer(bytes, vertexCount, 12, 'ATTRIBUTES'),
      );
      // Bytes only, no bufferView of their own: accessor i reads view i.
      const pad = (4 - (offset % 4)) % 4;
      chunks.push(Buffer.alloc(pad), packed);
      const start = offset + pad;
      offset = start + packed.length;
      views[positionView].extensions = {
        EXT_meshopt_compression: {
          buffer: 0,
          byteOffset: start,
          byteLength: packed.length,
          byteStride: 12,
          count: vertexCount,
          mode: 'ATTRIBUTES',
        },
      };
    }
  }
  const indexBytes = Buffer.alloc(indices.length * 4);
  indices.forEach((value, i) => indexBytes.writeUInt32LE(value, i * 4));
  const indexView = add(indexBytes);
  const idView = add(Buffer.from(Uint8Array.from(ids)));

  const floats = (values) => {
    const bytes = Buffer.alloc(values.length * 4);
    values.forEach((value, i) => bytes.writeFloatLE(value, i * 4));
    return add(bytes);
  };
  const texts = (values) => {
    const { chars, offsets } = stringPool(values);
    const bytes = Buffer.alloc(offsets.length * 4);
    offsets.forEach((value, i) => bytes.writeUInt32LE(value, i * 4));
    return { values: add(chars), stringOffsets: add(bytes) };
  };

  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, matrix: placementMatrix(LON, LAT) }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: positionView, _FEATURE_ID_0: idView },
            indices: indexView,
            mode: 4,
            extensions: {
              EXT_mesh_features: {
                featureIds: [
                  { featureCount: boxes.length, attribute: '_FEATURE_ID_0' },
                ],
              },
            },
          },
        ],
      },
    ],
    accessors: [
      {
        bufferView: positionView,
        componentType: 5126,
        count: vertexCount,
        type: 'VEC3',
      },
      {
        bufferView: indexView,
        componentType: 5125,
        count: indices.length,
        type: 'SCALAR',
      },
      {
        bufferView: idView,
        componentType: 5121,
        count: vertexCount,
        type: 'SCALAR',
      },
    ],
    bufferViews: views,
    buffers: [{ byteLength: 0 }],
    extensionsUsed: ['EXT_structural_metadata', 'EXT_mesh_features'],
    extensions: {
      EXT_structural_metadata: {
        schema: {
          classes: {
            building: {
              properties: {
                height: { type: 'SCALAR', componentType: 'FLOAT32' },
                ground_elev: { type: 'SCALAR', componentType: 'FLOAT32' },
                height_method: { type: 'STRING', stringOffsetType: 'UINT32' },
                gers_id: { type: 'STRING', stringOffsetType: 'UINT32' },
                name: { type: 'STRING', stringOffsetType: 'UINT32' },
              },
            },
          },
        },
        propertyTables: [
          {
            class: 'building',
            count: boxes.length,
            properties: {
              height: {
                values: floats(boxes.map((entry) => entry.feature.height)),
              },
              ground_elev: {
                values: floats(boxes.map((entry) => entry.feature.ground)),
              },
              height_method: texts(boxes.map((entry) => entry.feature.method)),
              gers_id: texts(boxes.map((entry) => entry.feature.gersId)),
              name: texts(boxes.map((entry) => entry.feature.name)),
            },
          },
        ],
      },
    },
  };
  const bin = Buffer.concat(chunks);
  gltf.buffers[0].byteLength = bin.length;
  return glbContainer(gltf, bin);
}

const BOX_URLS = {
  config: {
    version: 'ov2026-10-21.0-v5-add',
    buildings: { path: '/v/ov2026-10-21.0-v5-add/buildings/tileset.json' },
  },
  tileset: { root: { content: { uri: './mesh/sub/0/0/0/tileset.json' } } },
};

/** A fake edge: metadata, then a glb per tile the case says has one. */
function edge({ tiles = {}, version = true } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith('/config.json')) {
      if (!version) return new Response('', { status: 500 });
      return new Response(JSON.stringify(BOX_URLS.config), { status: 200 });
    }
    if (url.endsWith('/buildings/tileset.json'))
      return new Response(JSON.stringify(BOX_URLS.tileset), { status: 200 });
    const match = /\/buildings\/mesh\/(\d+)\/(\d+)\/(\d+)\.glb$/.exec(url);
    if (!match) return new Response('', { status: 404 });
    const body = tiles[match[1]];
    return body
      ? new Response(body, { status: 200 })
      : new Response('', { status: 404 });
  };
  return { calls, fetchImpl };
}

const SMALL_BOX = {
  west: -97.7005,
  south: 30.2995,
  east: -97.6995,
  north: 30.3005,
};

test('box: four sides, in range, west<east, sides under pull.maxSpanFt', () => {
  assert.deepEqual(
    parsePullBox(
      new URLSearchParams({
        west: '-97.7005',
        south: '30.2995',
        east: '-97.6995',
        north: '30.3005',
      }),
    ),
    { west: -97.7005, south: 30.2995, east: -97.6995, north: 30.3005 },
  );
  const refuses = (search, code) =>
    assert.throws(
      () => parsePullBox(new URLSearchParams(search)),
      (error) => error instanceof BuildingsError && error.code === code,
    );
  refuses({ west: '-97.7', south: '30.3', east: '-97.6' }, 'bad-box');
  refuses(
    { west: 'x', south: '30.3', east: '-97.6', north: '30.4' },
    'bad-box',
  );
  refuses(
    { west: '-97.6', south: '30.3', east: '-97.7', north: '30.4' },
    'bad-box',
  );
  refuses(
    { west: '-97.9', south: '30.3', east: '-97.7', north: '30.4' },
    'area-too-large',
  );
  // The cap is the setting, converted from feet: 2000 ft is 0.0055 degrees of
  // latitude, and a 0.01 degree box (the old constant) is now too big.
  refuses(
    { west: '-97.71', south: '30.29', east: '-97.7', north: '30.3' },
    'area-too-large',
  );
  const edgeBox = parsePullBox(
    new URLSearchParams({
      west: '-97.7',
      south: '30.3',
      east: `${-97.7 + MAX_BOX_DEGREES}`,
      north: `${30.3 + MAX_BOX_DEGREES}`,
    }),
  );
  assert.ok(edgeBox.east - edgeBox.west <= MAX_BOX_DEGREES + 1e-9);
});

test('tiles: a small box covers a handful per level; a huge one is refused', () => {
  for (const zoom of TILE_LEVELS) {
    const tiles = coverTiles(SMALL_BOX, zoom);
    assert.ok(tiles && tiles.length >= 1 && tiles.length <= 4, `zoom ${zoom}`);
    assert.ok(tiles.every((tile) => tile.zoom === zoom));
  }
  assert.equal(
    coverTiles({ west: -120, south: 20, east: -60, north: 50 }, 14),
    null,
  );
});

test('glb: a 10x20 box decodes to a four-corner base ring, 5 m tall', async () => {
  const only = box({ gersId: 'gers-1', name: 'Test Box', height: 5 });
  const buildings = await decodeBuildingsTile(glb([only]));
  assert.equal(buildings.length, 1);
  const [building] = buildings;
  assert.equal(building.ring.length, 4);
  assert.equal(building.heightM, 5);
  // The mesh floor (an ellipsoid height), not the tile's ground_elev of 100.
  assert.ok(Math.abs(building.groundElevM) < 0.01);
  assert.equal(building.heightMethod, 'overture');
  assert.equal(building.sourceId, 'gers-1');
  assert.equal(building.name, 'Test Box');
  assert.ok(Math.abs(building.areaM2 - 200) < 1, `area ${building.areaM2}`);
  // An open ring: the first corner is not repeated at the end.
  assert.notDeepEqual(
    building.ring[0],
    building.ring[building.ring.length - 1],
  );
  for (const point of building.ring) {
    assert.ok(Math.abs(point.lon - LON) < 0.001, `lon ${point.lon}`);
    assert.ok(Math.abs(point.lat - LAT) < 0.001, `lat ${point.lat}`);
  }
});

test('glb: interleaved bufferViews (byteStride) decode the same ring', async () => {
  const only = box({ gersId: 'gers-1', name: 'Strided' });
  const plain = await decodeBuildingsTile(glb([only]));
  const strided = await decodeBuildingsTile(glb([only], { interleaved: true }));
  assert.deepEqual(strided, plain);
});

test('pull: metadata, one glb per level, 404 is an empty level, gers_id dedupes', async () => {
  const only = box({ gersId: 'gers-1', name: 'A' });
  const fake = edge({ tiles: { 14: glb([only]), 13: glb([only]) } });
  const client = createBuildingsClient({
    baseUrls: ['https://edge.example'],
    fetchImpl: fake.fetchImpl,
    log: () => {},
  });
  const result = await client.pull(SMALL_BOX);
  assert.equal(result.version, BOX_URLS.config.version);
  assert.equal(result.truncated, false);
  assert.equal(result.buildings.length, 1, 'the same gers_id is one building');
  assert.equal(result.buildings[0].sourceId, 'gers-1');
  assert.ok(fake.calls.some((url) => url.includes('/mesh/14/')));
  assert.ok(
    fake.calls.some((url) => url.includes('/mesh/12/')),
    'every level asked',
  );
});

test('pull: biggest first, truncated at the limit', async () => {
  const small = box({ gersId: 'small', name: 'Small', w: 5, d: 5 });
  const big = box({ gersId: 'big', name: 'Big', w: 30, d: 30, x: 40 });
  const fake = edge({ tiles: { 14: glb([small, big]) } });
  const client = createBuildingsClient({
    baseUrls: ['https://edge.example'],
    fetchImpl: fake.fetchImpl,
    log: () => {},
  });
  const result = await client.pull({ ...SMALL_BOX, maxBuildings: 1 });
  assert.equal(result.truncated, true);
  assert.equal(result.buildings.length, 1);
  assert.equal(result.buildings[0].sourceId, 'big');
});

test('pull: an edge that does not answer is 503, with no target in it', async () => {
  const fake = edge({ version: false });
  const client = createBuildingsClient({
    baseUrls: ['https://edge.example'],
    fetchImpl: fake.fetchImpl,
    log: () => {},
  });
  await assert.rejects(client.pull(SMALL_BOX), (error) => {
    assert.ok(error instanceof BuildingsError);
    assert.equal(error.status, 503);
    assert.equal(error.code, 'buildings-unavailable');
    assert.equal(error.message.includes('edge.example'), false);
    assert.equal(error.message.includes('/v/'), false);
    return true;
  });
});

test('pull: no edge configured is 503', async () => {
  const client = createBuildingsClient({ baseUrls: [], log: () => {} });
  await assert.rejects(
    client.pull(SMALL_BOX),
    (error) => error instanceof BuildingsError && error.status === 503,
  );
});

test('pull: an edge URL with userinfo is refused, and never printed', async () => {
  const secret = 'synthetic-secret-token-0123456789';
  const logs = [];
  const CRED = 'edgeuser' + ':' + 'synthetic-password' + '@';
  const configured = buildingsBaseUrls(
    {
      GEV_BASEMAP_BUILDINGS_URLS: `https://${CRED}edge.example/v1?key=${secret}`,
    },
    { log: (...args) => logs.push(args.join(' ')) },
  );
  // An edge URL that carries userinfo is refused whole: the credential would
  // otherwise be sent upstream (and could end up in a log line) on every tile.
  assert.deepEqual(configured, []);
  // The refusal is reported, generically, and never with the URL in it.
  assert.equal(logs.length, 1);
  for (const line of logs) {
    assert.equal(line.includes(secret), false);
    assert.equal(line.includes('edgeuser'), false);
    assert.equal(line.includes('edge.example'), false);
  }
  // Without credentials the same base is kept, trailing slash and query gone.
  assert.deepEqual(
    buildingsBaseUrls({
      GEV_BASEMAP_BUILDINGS_URLS: 'https://edge.example/v1/',
    }),
    ['https://edge.example/v1'],
  );
  // No base left means the pull says only that the layer is not configured.
  const client = createBuildingsClient({ baseUrls: configured, log: () => {} });
  await assert.rejects(
    client.pull(SMALL_BOX),
    (error) => error instanceof BuildingsError && error.status === 503,
  );
});

test('box: the cap is pull.maxSpanFt, converted to degrees with a 1e-6 tolerance', () => {
  // 2000 ft is 609.6 m: 0.005514 degrees of latitude.
  assert.ok(Math.abs(maxBoxDegrees(2000) - (2000 * 0.3048) / 110540) < 1e-12);
  assert.ok(Math.abs(MAX_BOX_DEGREES - maxBoxDegrees(2000)) < 1e-12);
  const box = (span) =>
    new URLSearchParams({
      west: '-97.7',
      south: '30.3',
      east: `${-97.7 + span}`,
      north: `${30.3 + span}`,
    });
  // Exactly the cap, and a hair over it inside the float tolerance: accepted.
  assert.doesNotThrow(() =>
    parsePullBox(box(maxBoxDegrees(2000)), { maxSpanFt: 2000 }),
  );
  assert.doesNotThrow(() =>
    parsePullBox(box(maxBoxDegrees(2000) + 5e-7), { maxSpanFt: 2000 }),
  );
  // Past the tolerance: refused, and the message quotes the owner's feet.
  const failure = (() => {
    try {
      parsePullBox(box(maxBoxDegrees(2000) + 1e-5), { maxSpanFt: 2000 });
      return null;
    } catch (error) {
      return error;
    }
  })();
  assert.ok(failure instanceof BuildingsError);
  assert.equal(failure.code, 'area-too-large');
  assert.match(String(failure.message), /2000 ft/);
  // The same box passes under a larger setting: no restart, no code change.
  assert.doesNotThrow(() =>
    parsePullBox(box(maxBoxDegrees(2000) + 1e-5), { maxSpanFt: 3000 }),
  );
});

test('pull: an oversize tile is aborted mid-stream, never buffered whole', async () => {
  let chunksRead = 0;
  let cancelled = false;
  const chunk = new Uint8Array(1024);
  const stream = new ReadableStream({
    pull(controller) {
      chunksRead += 1;
      if (chunksRead > 20) return controller.close();
      controller.enqueue(chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  const fetchImpl = async (url) => {
    if (url.endsWith('/config.json'))
      return new Response(JSON.stringify(BOX_URLS.config), { status: 200 });
    if (url.endsWith('/buildings/tileset.json'))
      return new Response(JSON.stringify(BOX_URLS.tileset), { status: 200 });
    return new Response(stream, { status: 200 });
  };
  const client = createBuildingsClient({
    baseUrls: ['https://edge.example'],
    fetchImpl,
    log: () => {},
    // The live cap comes from the settings block, read per pull.
    getLimits: () => ({ ...DEFAULT_SERVER_LIMITS, maxTileBytes: 4096 }),
  });
  await assert.rejects(
    client.pull(SMALL_BOX),
    (error) => error instanceof BuildingsError && error.status === 503,
  );
  assert.equal(cancelled, true, 'the transfer is aborted, not drained');
  assert.ok(chunksRead < 20, `read ${chunksRead} chunks past the cap`);
});

test('glb: an absurd meshopt count*byteStride is refused before it is allocated', async () => {
  // A well-formed container whose compressed view claims ~6 GiB of output.
  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
    bufferViews: [
      {
        byteLength: 32,
        extensions: {
          EXT_meshopt_compression: {
            buffer: 0,
            byteLength: 32,
            byteOffset: 0,
            count: 0x1fffffff,
            byteStride: 12,
            mode: 'ATTRIBUTES',
            filter: 'NONE',
          },
        },
      },
    ],
    buffers: [{ byteLength: 32 }],
    extensionsUsed: ['EXT_meshopt_compression'],
  };
  const body = glbContainer(gltf, Buffer.alloc(32));
  await assert.rejects(
    decodeBuildingsTile(body, { maxBytes: 1024 }),
    /meshopt view too large/,
  );
  // A count that is not a non-negative integer can only come from a bad file.
  const bad = JSON.parse(JSON.stringify(gltf));
  bad.bufferViews[0].extensions.EXT_meshopt_compression.count = -1;
  await assert.rejects(
    decodeBuildingsTile(glbContainer(bad, Buffer.alloc(32)), {
      maxBytes: 1024,
    }),
    /meshopt count/,
  );
});

test('meshoptimizer: imported dynamically inside the decode path, never at load', async () => {
  const source = await fs.readFile(
    new URL('./buildings.js', import.meta.url),
    'utf8',
  );
  // No static import: with the flag off the wasm decoder is never loaded.
  assert.equal(
    /^\s*import\s+[^;]*from\s*['"]meshoptimizer['"]/m.test(source),
    false,
    'buildings.js must not statically import meshoptimizer',
  );
  assert.match(source, /await import\(['"]meshoptimizer['"]\)/);
  // A tile with no compressed view decodes without touching the decoder at all.
  const only = box({ gersId: 'gers-1', name: 'Plain' });
  const buildings = await decodeBuildingsTile(glb([only]));
  assert.equal(buildings.length, 1);
});

test('pull: the server limits are re-read per pull, so an override applies at once', async () => {
  const only = box({ gersId: 'gers-1', name: 'A' });
  let live = { ...DEFAULT_SERVER_LIMITS, tileLevels: [14] };
  const fake = edge({ tiles: { 14: glb([only]) } });
  const client = createBuildingsClient({
    baseUrls: ['https://edge.example'],
    fetchImpl: fake.fetchImpl,
    log: () => {},
    getLimits: () => live,
  });
  const first = await client.pull(SMALL_BOX);
  assert.equal(first.buildings.length, 1);
  assert.ok(fake.calls.every((url) => !url.includes('/mesh/12/')));
  assert.ok(fake.calls.every((url) => !url.includes('/mesh/13/')));

  // Change the setting: no restart, no new client, the next pull sees it.
  live = { ...DEFAULT_SERVER_LIMITS, tileLevels: [13] };
  const second = await client.pull(SMALL_BOX);
  assert.ok(fake.calls.some((url) => url.includes('/mesh/13/')));
  assert.equal(second.version, first.version);

  // The pull budget is a setting too: one that is already spent fails the pull.
  let clock = 0;
  const slow = createBuildingsClient({
    baseUrls: ['https://edge.example'],
    fetchImpl: fake.fetchImpl,
    now: () => (clock += 10_000),
    log: () => {},
    getLimits: () => ({ ...DEFAULT_SERVER_LIMITS, pullBudgetMs: 1 }),
  });
  await assert.rejects(
    slow.pull(SMALL_BOX),
    (error) => error instanceof BuildingsError && error.status === 503,
  );
});

test('log: an error name is printed only when it is a known kind', () => {
  assert.equal(errorKind({ name: 'TypeError' }), 'TypeError');
  assert.equal(errorKind({ name: 'Bearer_synthetic_value' }), 'Error');
  assert.equal(errorKind(undefined), 'Error');
});

test('box: the panel box passes the server check at any latitude', () => {
  for (const lat of [0, 30, 45, 60]) {
    const box = pullBoxAround({ lon: -97.7, lat }, 5000, 2000 * 0.3048);
    const search = new URLSearchParams(
      Object.entries(box).map(([k, v]) => [k, String(v)]),
    );
    assert.ok(parsePullBox(search, { maxSpanFt: 2000 }));
    // The same ground size east-west as north-south.
    const ew = (box.east - box.west) * Math.cos((lat * Math.PI) / 180);
    assert.ok(Math.abs(ew - (box.north - box.south)) < 1e-9);
  }
});

test('glb: EXT_meshopt_compression positions decode to the same ring', async () => {
  const { MeshoptEncoder } = await import('meshoptimizer');
  await MeshoptEncoder.ready;
  const only = box({ gersId: 'gers-1', name: 'Test Box', height: 5 });
  const [plain] = await decodeBuildingsTile(glb([only]));
  const [packed] = await decodeBuildingsTile(
    glb([only], { encoder: MeshoptEncoder }),
  );
  assert.equal(packed.ring.length, 4);
  assert.deepEqual(packed.ring, plain.ring);
});

test('pull: a level over the tile cap is reported, not silently dropped', async () => {
  const fake = edge({ tiles: { 14: glb([box({ gersId: 'g', height: 5 })]) } });
  const client = createBuildingsClient({
    baseUrls: ['https://edge.example'],
    fetchImpl: fake.fetchImpl,
    log: () => {},
    getLimits: () => ({ maxTilesPerLevel: 0.5 }),
  });
  const result = await client.pull(SMALL_BOX);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.skippedLevels, [12, 13, 14]);
});
