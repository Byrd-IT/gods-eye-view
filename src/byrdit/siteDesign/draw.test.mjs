import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SITE_DESIGN_SOURCE,
  SITE_NAMES,
  createSiteDesignLayer,
} from './draw.js';
import { computeCoverage } from './geometry.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** The settings the panel loads (config/byrdit/site-design/settings.json). */
const SETTINGS = {
  units: 'ft',
  targetHeightFt: 0,
  maxRangeFt: 300,
  rayStepDeg: 1,
  bands: [
    { id: 'identification', pxPerFt: 76, color: '#2ecc71', alpha: 0.42 },
    { id: 'recognition', pxPerFt: 38, color: '#f1c40f', alpha: 0.34 },
    { id: 'detection', pxPerFt: 7.6, color: '#e67e22', alpha: 0.26 },
  ],
  coverage: { color: '#00d4ff', alpha: 0.22 },
  ir: { color: '#ff4fd8', widthPx: 2 },
  building: { color: '#d0d6dd', wallAlpha: 0.35, outlineColor: '#ffffff' },
  cameraColor: '#00d4ff',
  selectedColor: '#ffffff',
  volume: { alpha: 0.1, segments: 24 },
};

const MODEL = {
  id: 'g5-bullet',
  name: 'G5 Bullet',
  resolution: { width: 2688, height: 1512 },
  fov: { wide: { h: 84.4, v: 45.4 } },
  irRangeM: 9,
};

const CAMERA = {
  id: 'c1',
  model: 'g5-bullet',
  name: 'G5 Bullet',
  lon: -97.8,
  lat: 30.2,
  mountHeightM: 3.66,
  headingDeg: 0,
  tiltDeg: 30,
  zoom: 0,
  groundM: 200,
};

const BUILDING = {
  id: 'b1',
  ring: [
    { lon: -97.8003, lat: 30.1999 },
    { lon: -97.7997, lat: 30.1999 },
    { lon: -97.7997, lat: 30.2004 },
    { lon: -97.8003, lat: 30.2004 },
  ],
  wallHeightM: 4.9,
  groundM: 200,
};

/** A Cesium stand-in that keeps the entity records it is given. */
function rig() {
  const values = [];
  const paint = (css, a = 1) => ({ css, a, withAlpha: (x) => paint(css, x) });
  const cesium = {
    CustomDataSource: class {
      constructor(name) {
        this.name = name;
        this.entities = {
          values,
          add: (e) => (values.push(e), e),
          remove: (e) => {
            const i = values.indexOf(e);
            if (i >= 0) values.splice(i, 1);
          },
          removeAll: () => values.splice(0),
        };
      }
    },
    Color: { fromCssColorString: (css) => paint(css) },
    Cartesian3: {
      fromDegrees: (lon, lat, h) => ({ lon, lat, h }),
      fromDegreesArray: (v) => ({ flat: v }),
      fromDegreesArrayHeights: (v) => ({ flatHeights: v }),
    },
    Cartesian2: class {
      constructor(x, y) {
        this.x = x;
        this.y = y;
      }
    },
    ClassificationType: { BOTH: 'both' },
    PolylineDashMaterialProperty: class {
      constructor(options) {
        Object.assign(this, options);
      }
    },
    HeightReference: { CLAMP_TO_GROUND: 'clamp' },
    VerticalOrigin: { TOP: 0, BOTTOM: 1 },
    SceneTransforms: { worldToWindowCoordinates: () => ({ x: 0, y: 0 }) },
  };
  let renders = 0;
  const sources = [];
  const viewer = {
    dataSources: {
      sources,
      add: (source) => (sources.push(source), Promise.resolve(source)),
      remove: (source) => sources.splice(sources.indexOf(source), 1),
    },
    scene: {
      canvas: { clientWidth: 1000, clientHeight: 500 },
      requestRender: () => {
        renders += 1;
      },
    },
  };
  const named = (prefix) => values.filter((e) => e.name?.startsWith(prefix));
  return { cesium, viewer, values, named, sources, renders: () => renders };
}

function coverageFor(camera = CAMERA, settings = SETTINGS, buildings = []) {
  return computeCoverage({ camera, model: MODEL, buildings, settings });
}

function designOf(overrides = {}) {
  return {
    schema: 1,
    kind: 'gev-site-design',
    name: 'Shop',
    units: 'ft',
    anchor: { lon: -97.8, lat: 30.2 },
    buildings: [structuredClone(BUILDING)],
    cameras: [structuredClone(CAMERA)],
    view: { coverage: true, bands: true, volumes: true, names: true },
    settingsVersion: 1,
    ...overrides,
  };
}

function setup() {
  const r = rig();
  const layer = createSiteDesignLayer({ viewer: r.viewer, cesium: r.cesium });
  return { ...r, layer };
}

test('a building is a see-through wall on its footprint, with a draped outline', () => {
  const { cesium, viewer, values, named, sources, layer } = setup();
  assert.equal(sources.length, 1);
  assert.equal(sources[0].name, SITE_DESIGN_SOURCE);
  layer.render({
    design: designOf(),
    coverages: new Map(),
    settings: SETTINGS,
    selected: null,
    draft: [],
  });
  const wall = named(`${SITE_NAMES.building} b1`).find((e) => e.wall);
  assert.ok(wall, 'the wall entity');
  assert.equal(wall.wall.minimumHeights.length, 5, 'closed ring');
  assert.deepEqual([...new Set(wall.wall.maximumHeights)], [204.9]);
  assert.equal(wall.wall.material.a, 0.35, 'translucent');
  const outline = named(`${SITE_NAMES.building} b1 outline`)[0];
  assert.ok(outline.polyline.clampToGround);
  assert.equal(outline.polyline.classificationType, 'both');
  assert.equal(outline.polyline.material.css, '#ffffff');
  assert.ok(named(`${SITE_NAMES.buildingLabel} b1`).length, 'named');
  // Ground fills carry no height and are draped on terrain and on the tiles.
  assert.ok(values.length > 0);
  assert.ok(viewer.scene);
  assert.ok(cesium);
});

test('coverage is drawn per band, then the outer colour, plus the IR outline', () => {
  const { layer, named } = setup();
  // Looking out level-ish so the sight reaches past the widest band: that is
  // what leaves ground in the plain coverage colour beyond it.
  const flat = { ...CAMERA, tiltDeg: 10 };
  const coverage = coverageFor(flat);
  assert.ok(coverage.bands.every((b) => Number.isFinite(b.rangeM)));
  assert.ok(
    coverage.rays.some((r) =>
      r.intervals.some(([, to]) => to > coverage.bands[2].rangeM),
    ),
  );
  assert.ok(coverage.irRangeM > 0);
  layer.render({
    design: designOf({ cameras: [flat] }),
    coverages: new Map([['c1', coverage]]),
    settings: SETTINGS,
    selected: null,
  });
  const fills = named(`${SITE_NAMES.coverage} c1`);
  assert.ok(fills.length >= 4, 'bands plus the outer fill');
  // Every fill is one of the band styles or the plain coverage style; the
  // narrowest band may be too small an area to make a polygon at 1° rays.
  const alphas = new Set(fills.map((e) => e.polygon.material.a));
  const allowed = new Set([
    ...SETTINGS.bands.map((b) => b.alpha),
    SETTINGS.coverage.alpha,
  ]);
  for (const alpha of alphas) assert.ok(allowed.has(alpha), String(alpha));
  assert.ok(alphas.has(SETTINGS.bands[2].alpha), 'detection');
  assert.ok(alphas.has(SETTINGS.coverage.alpha), 'outer');
  for (const fill of fills) {
    assert.equal(fill.polygon.classificationType, 'both');
    assert.equal(fill.polygon.outline, false);
    assert.equal(
      fill.polygon.hierarchy.flat.length % 2,
      0,
      'lon/lat pairs, no heights',
    );
  }
  const ir = named(`${SITE_NAMES.ir} c1`);
  assert.ok(ir.length >= 1, 'an IR outline');
  for (const ring of ir) {
    assert.equal(ring.polyline.material.dashLength, 12, 'dashed');
    assert.equal(ring.polyline.material.color.css, '#ff4fd8');
    assert.equal(ring.polyline.clampToGround, true);
    assert.equal(ring.polyline.width, SETTINGS.ir.widthPx);
  }
});

test('bands off is one fill; coverage off is none; volumes and names follow their toggles', () => {
  const coverage = coverageFor();
  {
    const { layer, named } = setup();
    layer.render({
      design: designOf({
        view: { coverage: true, bands: false, volumes: false, names: false },
      }),
      coverages: new Map([['c1', coverage]]),
      settings: SETTINGS,
      selected: null,
    });
    assert.ok(named(`${SITE_NAMES.coverage} c1`).length >= 1);
    assert.equal(
      named(`${SITE_NAMES.coverage} c1`).filter((e) =>
        /identification|recognition|detection|outer/.test(e.name),
      ).length,
      0,
      'no band fills',
    );
    assert.equal(named(`${SITE_NAMES.volume}`).length, 0);
    assert.equal(named(`${SITE_NAMES.cameraLabel}`).length, 0);
    assert.equal(named(`${SITE_NAMES.buildingLabel}`).length, 0);
    // The IR outline is coverage, not a band: it stays.
    assert.ok(named(`${SITE_NAMES.ir} c1`).length >= 1);
  }
  {
    const { layer, named } = setup();
    layer.render({
      design: designOf({
        view: { coverage: false, bands: true, volumes: false, names: true },
      }),
      coverages: new Map([['c1', coverage]]),
      settings: SETTINGS,
      selected: null,
    });
    assert.equal(named(SITE_NAMES.coverage).length, 0);
    assert.equal(named(SITE_NAMES.ir).length, 0);
    assert.equal(named(SITE_NAMES.cameraLabel).length, 1);
  }
});

test('the 3D view volume fans from the lens down to the decimated far boundary', () => {
  const { layer, named } = setup();
  const coverage = coverageFor();
  layer.render({
    design: designOf(),
    coverages: new Map([['c1', coverage]]),
    settings: SETTINGS,
    selected: null,
  });
  const facets = named(`${SITE_NAMES.volume} c1`).filter((e) => e.polygon);
  const edges = named(`${SITE_NAMES.volume} c1`).filter((e) => e.polyline);
  assert.ok(facets.length >= 2, 'triangles');
  assert.ok(facets.length <= SETTINGS.volume.segments + 1);
  for (const facet of facets) {
    assert.equal(facet.polygon.perPositionHeight, true);
    assert.equal(facet.polygon.hierarchy.length, 3);
    const [apex, a, b] = facet.polygon.hierarchy;
    assert.equal(apex.h, 203.66, 'the apex is the lens');
    assert.equal(a.h, 200, 'the boundary is on the target plane');
    assert.equal(b.h, 200);
  }
  assert.equal(edges.length, 1);
  assert.equal(edges[0].polyline.positions[1].h, 203.66);
});

test('handles are the camera, its aim point when selected, and the corners of a selected building', () => {
  const coverage = coverageFor();
  const { layer } = setup();
  layer.render({
    design: designOf(),
    coverages: new Map([['c1', coverage]]),
    settings: SETTINGS,
    selected: null,
  });
  let handles = layer.handles();
  assert.deepEqual(handles, [
    {
      kind: 'camera',
      id: 'c1',
      lon: CAMERA.lon,
      lat: CAMERA.lat,
      heightM: 203.66,
    },
  ]);
  layer.render({
    design: designOf(),
    coverages: new Map([['c1', coverage]]),
    settings: SETTINGS,
    selected: { kind: 'camera', id: 'c1' },
  });
  handles = layer.handles();
  const aim = handles.find((h) => h.kind === 'aim');
  assert.ok(aim, 'an aim handle');
  assert.equal(aim.heightM, 200, 'the aim handle sits on the ground');
  assert.notEqual(aim.lat, CAMERA.lat);
  assert.ok(aim.lat > CAMERA.lat, 'aimed north from the camera');

  layer.render({
    design: designOf(),
    coverages: new Map([['c1', coverage]]),
    settings: SETTINGS,
    selected: { kind: 'building', id: 'b1' },
  });
  const corners = layer.handles().filter((h) => h.kind === 'corner');
  assert.equal(corners.length, 4);
  assert.deepEqual(
    corners.map((c) => c.index),
    [0, 1, 2, 3],
  );
  assert.ok(corners.every((c) => c.id === 'b1' && c.heightM === 200));
});

test('a re-render keeps what did not change: one camera moved redraws one camera', () => {
  const { layer, named } = setup();
  const coverage = coverageFor();
  layer.render({
    design: designOf(),
    coverages: new Map([['c1', coverage]]),
    settings: SETTINGS,
    selected: null,
  });
  const building = named(`${SITE_NAMES.building} b1`)[0];
  const camera = named(`${SITE_NAMES.camera} c1`)[0];
  assert.ok(building && camera);
  // Same state again: the same entity records, nothing added.
  layer.render({
    design: designOf(),
    coverages: new Map([['c1', coverageFor()]]),
    settings: SETTINGS,
    selected: null,
  });
  assert.equal(
    named(`${SITE_NAMES.building} b1`)[0],
    building,
    'building kept',
  );
  assert.equal(named(`${SITE_NAMES.camera} c1`)[0], camera, 'camera kept');
  // Move the camera: its drawings change, the building's do not.
  const moved = { ...CAMERA, lon: -97.7995, headingDeg: 90 };
  layer.render({
    design: designOf({ cameras: [moved] }),
    coverages: new Map([['c1', coverageFor(moved)]]),
    settings: SETTINGS,
    selected: null,
  });
  assert.equal(
    named(`${SITE_NAMES.building} b1`)[0],
    building,
    'building kept',
  );
  assert.notEqual(
    named(`${SITE_NAMES.camera} c1`)[0],
    camera,
    'camera redrawn',
  );
  // A camera taken out of the design is taken off the globe.
  layer.render({
    design: designOf({ cameras: [] }),
    coverages: new Map(),
    settings: SETTINGS,
    selected: null,
  });
  assert.equal(named(SITE_NAMES.camera).length, 0);
  assert.equal(named(SITE_NAMES.coverage).length, 0);
  assert.ok(
    named(`${SITE_NAMES.building} b1`).length,
    'the building is still there',
  );
});

test('a draft footprint is a draped line with a corner point each', () => {
  const { layer, named } = setup();
  const draft = [
    { lon: -97.8002, lat: 30.1998 },
    { lon: -97.7998, lat: 30.1998 },
    { lon: -97.7998, lat: 30.2002 },
  ];
  layer.render({
    design: designOf({ buildings: [], cameras: [] }),
    coverages: new Map(),
    settings: SETTINGS,
    draft,
  });
  const line = named(SITE_NAMES.draft).find((e) => e.polyline);
  assert.ok(line.polyline.clampToGround);
  assert.equal(line.polyline.material.dashLength, 10);
  const points = named(SITE_NAMES.draft).filter((e) => e.point);
  assert.equal(points.length, 3);
  assert.ok(points.every((p) => p.point.disableDepthTestDistance === Infinity));
  layer.render({
    design: designOf({ buildings: [], cameras: [] }),
    coverages: new Map(),
    settings: SETTINGS,
    draft: [],
  });
  assert.equal(named(SITE_NAMES.draft).length, 0);
});

test('clear empties the data source, destroy removes it', async () => {
  const { layer, values, sources } = setup();
  layer.render({
    design: designOf(),
    coverages: new Map([['c1', coverageFor()]]),
    settings: SETTINGS,
    selected: { kind: 'camera', id: 'c1' },
  });
  assert.ok(values.length > 0);
  layer.clear();
  assert.equal(values.length, 0);
  assert.deepEqual(layer.handles(), []);
  await layer.destroy();
  assert.equal(sources.length, 0);
});

test('nothing in this feature reads heights from the photorealistic tiles', () => {
  // The guard: no height sampling and no depth pick, in code or in a URL.
  const banned = [
    /sampleHeight/,
    /clampToHeight/,
    /scene\s*\.\s*pick/,
    /pickPosition/,
    /drillPick/,
    /pickFromRay/,
  ];
  for (const file of ['draw.js', 'tools.js', 'ground.js', 'client.js']) {
    const source = readFileSync(path.join(here, file), 'utf8');
    // Comments stripped: the rule is about code, and the files say so in prose.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    for (const pattern of banned) {
      assert.equal(
        pattern.test(code),
        false,
        `${file} must not match ${pattern}`,
      );
    }
  }
  // And it does read its clicks the safe way.
  const tools = readFileSync(path.join(here, 'tools.js'), 'utf8');
  assert.match(tools, /pickTerrainLonLat/);
});
