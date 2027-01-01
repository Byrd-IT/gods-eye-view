/**
 * Site design catalog and settings validation.
 *
 * Both files are data (`config/byrdit/site-design/{settings,cameras}.json`),
 * read on every page load, and both are also imported by the server. So this
 * module is pure and must stay importable by plain node: no Cesium, no DOM,
 * no imports outside the repository's pure helpers.
 */
import { normalizeUnits } from './units.js';

/** Every camera spec value must come from a published Ubiquiti page. */
export const CAMERA_SOURCE_PREFIX = 'https://techspecs.ui.com/';

const MODEL_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;

const isObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const fail = (where, message) => {
  throw new Error(`${where}: ${message}`);
};

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

const integer = (value) => Number.isSafeInteger(value);

const string = (value, where, key, { max = 120, pattern = null } = {}) => {
  if (typeof value !== 'string' || !value.trim())
    fail(where, `${key} must be a non-empty string`);
  const text = value.trim();
  if (text.length > max)
    fail(where, `${key} must be at most ${max} characters`);
  if (pattern && !pattern.test(text))
    fail(where, `${key} is not a valid value`);
  return text;
};

/** A field of view in degrees: strictly between 0 and 180, both ends required. */
function fovPair(value, where, key) {
  if (!isObject(value)) fail(where, `${key} must be an object { h, v }`);
  for (const end of ['h', 'v']) {
    const deg = value[end];
    if (!finite(deg) || deg <= 0 || deg >= 180)
      fail(where, `${key}.${end} must be degrees between 0 and 180`);
  }
  return { h: value.h, v: value.v };
}

/**
 * Validate `cameras.json`.
 * @param {unknown} raw
 * @returns {{version:number, models:Array<object>}}
 */
export function validateCatalog(raw) {
  if (!isObject(raw)) fail('catalog', 'must be an object');
  let version = 1;
  if (raw.version !== undefined) {
    if (!integer(raw.version) || raw.version < 1)
      fail('catalog', 'version must be a positive integer');
    version = raw.version;
  }
  if (!Array.isArray(raw.models) || !raw.models.length)
    fail('catalog', 'models must be a non-empty array');

  const seen = new Set();
  const models = raw.models.map((model, index) => {
    const where = `catalog model ${index}`;
    if (!isObject(model)) fail(where, 'must be an object');
    const id = string(model.id, where, 'id', { max: 64, pattern: MODEL_ID });
    const named = `catalog model "${id}"`;
    if (seen.has(id)) fail(named, 'id is used twice');
    seen.add(id);

    const name = string(model.name, named, 'name', { max: 120 });

    if (!isObject(model.resolution))
      fail(named, 'resolution must be an object');
    for (const end of ['width', 'height']) {
      if (!integer(model.resolution[end]) || model.resolution[end] < 1)
        fail(named, `resolution.${end} must be a positive integer`);
    }

    if (!isObject(model.fov))
      fail(named, 'fov must be an object { wide, tele? }');
    const wide = fovPair(model.fov.wide, named, 'fov.wide');
    const out = {
      id,
      name,
      resolution: {
        width: model.resolution.width,
        height: model.resolution.height,
      },
      fov: { wide },
    };
    if (model.fov.tele !== undefined)
      out.fov.tele = fovPair(model.fov.tele, named, 'fov.tele');

    if (model.irRangeM !== undefined) {
      if (!finite(model.irRangeM) || model.irRangeM <= 0)
        fail(named, 'irRangeM must be a positive number of metres');
      out.irRangeM = model.irRangeM;
    }

    if (
      typeof model.source !== 'string' ||
      !model.source.startsWith(CAMERA_SOURCE_PREFIX)
    )
      fail(named, `source must start with ${CAMERA_SOURCE_PREFIX}`);
    out.source = model.source;
    return out;
  });

  return { version, models };
}

const SETTINGS_KEYS = new Set([
  'about',
  'version',
  'units',
  'cameraDefaults',
  'cameraLimits',
  'buildingDefaults',
  'targetHeightFt',
  'maxRangeFt',
  'rayStepDeg',
  'snapDistanceFt',
  'snapOffsetFt',
  'mountWallToleranceFt',
  'handlePx',
  'pull',
  'server',
  'flyTo',
  'labels',
  'bands',
  'bandsEstimated',
  'bandsSource',
  'coverage',
  'ir',
  'building',
  'cameraColor',
  'selectedColor',
  'volume',
]);

const numberIn = (value, where, key, min, max) => {
  if (!finite(value) || value < min || value > max)
    fail('settings', `${key} must be a number between ${min} and ${max}`);
  return value;
};

const colorIn = (value, key) => {
  if (typeof value !== 'string' || !COLOR.test(value))
    fail('settings', `${key} must be a #rrggbb colour`);
  return value;
};

const intIn = (value, key, min, max) => {
  if (!integer(value) || value < min || value > max)
    fail('settings', `${key} must be an integer between ${min} and ${max}`);
  return value;
};

/**
 * Validate `settings.json` (or an already-merged defaults+override object).
 * Every error names the offending key. Unknown keys are rejected: a typo in a
 * config override must not be silently ignored.
 * @param {unknown} raw
 */
export function validateSettings(raw) {
  if (!isObject(raw)) fail('settings', 'must be an object');
  for (const key of Object.keys(raw))
    if (!SETTINGS_KEYS.has(key)) fail('settings', `${key} is not a known key`);

  const version = raw.version === undefined ? 1 : raw.version;
  if (!integer(version) || version < 1)
    fail('settings', 'version must be a positive integer');

  const cameraLimits = raw.cameraLimits;
  if (!isObject(cameraLimits))
    fail('settings', 'cameraLimits must be an object');
  const limits = {
    minMountHeightFt: numberIn(
      cameraLimits.minMountHeightFt,
      'settings',
      'cameraLimits.minMountHeightFt',
      0.1,
      100000,
    ),
    maxMountHeightFt: numberIn(
      cameraLimits.maxMountHeightFt,
      'settings',
      'cameraLimits.maxMountHeightFt',
      0.1,
      100000,
    ),
    minTiltDeg: numberIn(
      cameraLimits.minTiltDeg,
      'settings',
      'cameraLimits.minTiltDeg',
      0,
      90,
    ),
    maxTiltDeg: numberIn(
      cameraLimits.maxTiltDeg,
      'settings',
      'cameraLimits.maxTiltDeg',
      0,
      90,
    ),
  };
  // A camera is mounted at or above the horizon and looks no further down than
  // straight down: the 0..90 windows above are the rule, and the range check
  // names the key when an override tries to go past either end.
  if (limits.minMountHeightFt > limits.maxMountHeightFt)
    fail(
      'settings',
      'cameraLimits.minMountHeightFt must not exceed maxMountHeightFt',
    );
  if (limits.minTiltDeg > limits.maxTiltDeg)
    fail('settings', 'cameraLimits.minTiltDeg must not exceed maxTiltDeg');

  const cameraDefaults = raw.cameraDefaults;
  if (!isObject(cameraDefaults))
    fail('settings', 'cameraDefaults must be an object');
  const cameraModel = string(
    cameraDefaults.model,
    'settings',
    'cameraDefaults.model',
    {
      max: 64,
      pattern: MODEL_ID,
    },
  );
  const defaultMount = numberIn(
    cameraDefaults.mountHeightFt,
    'settings',
    'cameraDefaults.mountHeightFt',
    limits.minMountHeightFt,
    limits.maxMountHeightFt,
  );
  const defaultTilt = numberIn(
    cameraDefaults.tiltDeg,
    'settings',
    'cameraDefaults.tiltDeg',
    limits.minTiltDeg,
    limits.maxTiltDeg,
  );

  const buildingDefaults = raw.buildingDefaults;
  if (!isObject(buildingDefaults))
    fail('settings', 'buildingDefaults must be an object');
  const wallTypes = buildingDefaults.wallTypes;
  if (!Array.isArray(wallTypes) || !wallTypes.length)
    fail('settings', 'buildingDefaults.wallTypes must be a non-empty array');
  const walls = wallTypes.map((entry, index) =>
    string(entry, 'settings', `buildingDefaults.wallTypes[${index}]`, {
      max: 40,
    }),
  );
  const wallType = string(
    buildingDefaults.wallType,
    'settings',
    'buildingDefaults.wallType',
    { max: 40 },
  );
  if (!walls.includes(wallType))
    fail(
      'settings',
      'buildingDefaults.wallType must be one of buildingDefaults.wallTypes',
    );

  const bands = raw.bands;
  if (!Array.isArray(bands) || !bands.length)
    fail('settings', 'bands must be a non-empty array');
  const bandIds = new Set();
  let previous = Infinity;
  const outBands = bands.map((band, index) => {
    const key = `bands[${index}]`;
    if (!isObject(band)) fail('settings', `${key} must be an object`);
    const id = string(band.id, 'settings', `${key}.id`, { max: 40 });
    if (bandIds.has(id)) fail('settings', `${key}.id is used twice`);
    bandIds.add(id);
    const pxPerFt = numberIn(
      band.pxPerFt,
      'settings',
      `${key}.pxPerFt`,
      0.01,
      100000,
    );
    if (pxPerFt >= previous)
      fail(
        'settings',
        `${key}.pxPerFt must be below the previous band (highest first)`,
      );
    previous = pxPerFt;
    return {
      id,
      label: string(band.label, 'settings', `${key}.label`, { max: 60 }),
      pxPerFt,
      color: colorIn(band.color, `${key}.color`),
      alpha: numberIn(band.alpha, 'settings', `${key}.alpha`, 0, 1),
    };
  });

  const pull = raw.pull;
  if (!isObject(pull)) fail('settings', 'pull must be an object');
  // A pull box is a few streets: 100 ft is one lot, 10,000 ft is a small town.
  const maxSpanFt = numberIn(
    pull.maxSpanFt,
    'settings',
    'pull.maxSpanFt',
    100,
    10000,
  );
  const maxBuildings = numberIn(
    pull.maxBuildings,
    'settings',
    'pull.maxBuildings',
    1,
    5000,
  );
  if (!integer(maxBuildings))
    fail('settings', 'pull.maxBuildings must be an integer');
  // The smallest pull box the pointer will accept (below it a drag is a click).
  // It is a setting the panel reads as `minPullM`, so it is validated and
  // passed on rather than replaced by a number in the panel.
  const minHalfSpanFt = numberIn(
    pull.minHalfSpanFt,
    'settings',
    'pull.minHalfSpanFt',
    10,
    10000,
  );

  // The server's own limits. They are settings, not constants, so an owner can
  // raise a size cap or a pull budget without a restart; the bounds here keep
  // an override from turning this box into a proxy for the whole edge.
  const server = raw.server;
  if (!isObject(server)) fail('settings', 'server must be an object');
  const levels = server.tileLevels;
  if (!Array.isArray(levels) || !levels.length)
    fail('settings', 'server.tileLevels must be a non-empty array of zooms');
  if (levels.length > 8)
    fail('settings', 'server.tileLevels must hold at most 8 zooms');
  const tileLevels = levels.map((zoom, index) => {
    if (!integer(zoom) || zoom < 1 || zoom > 22)
      fail(
        'settings',
        `server.tileLevels[${index}] must be an integer between 1 and 22`,
      );
    if (index > 0 && zoom <= levels[index - 1])
      fail('settings', 'server.tileLevels must be strictly ascending');
    return zoom;
  });
  const serverLimits = {
    maxDesignBytes: intIn(
      server.maxDesignBytes,
      'server.maxDesignBytes',
      1024,
      64 * 1024 * 1024,
    ),
    maxTileBytes: intIn(
      server.maxTileBytes,
      'server.maxTileBytes',
      64 * 1024,
      256 * 1024 * 1024,
    ),
    pullBudgetMs: intIn(
      server.pullBudgetMs,
      'server.pullBudgetMs',
      1000,
      120000,
    ),
    tileLevels,
    maxPullBuildings: intIn(
      server.maxPullBuildings,
      'server.maxPullBuildings',
      1,
      5000,
    ),
    maxTilesPerLevel: intIn(
      server.maxTilesPerLevel,
      'server.maxTilesPerLevel',
      1,
      256,
    ),
    maxConcurrentPulls: intIn(
      server.maxConcurrentPulls,
      'server.maxConcurrentPulls',
      1,
      64,
    ),
    bodyTimeoutMs: intIn(
      server.bodyTimeoutMs,
      'server.bodyTimeoutMs',
      500,
      120000,
    ),
  };

  // The map's own view settings (the UI reads these; they are data, not code).
  const flyTo = raw.flyTo;
  if (!isObject(flyTo)) fail('settings', 'flyTo must be an object');
  const labels = raw.labels;
  if (!isObject(labels)) fail('settings', 'labels must be an object');

  const coverage = raw.coverage;
  if (!isObject(coverage)) fail('settings', 'coverage must be an object');
  const ir = raw.ir;
  if (!isObject(ir)) fail('settings', 'ir must be an object');
  const buildingStyle = raw.building;
  if (!isObject(buildingStyle)) fail('settings', 'building must be an object');
  const volume = raw.volume;
  if (!isObject(volume)) fail('settings', 'volume must be an object');
  const segments = numberIn(
    volume.segments,
    'settings',
    'volume.segments',
    3,
    360,
  );
  if (!integer(segments))
    fail('settings', 'volume.segments must be an integer');

  return {
    version,
    units: normalizeUnits(raw.units),
    cameraDefaults: {
      model: cameraModel,
      mountHeightFt: defaultMount,
      tiltDeg: defaultTilt,
    },
    cameraLimits: limits,
    buildingDefaults: {
      wallHeightFt: numberIn(
        buildingDefaults.wallHeightFt,
        'settings',
        'buildingDefaults.wallHeightFt',
        0.1,
        10000,
      ),
      wallType,
      wallTypes: walls,
    },
    targetHeightFt: numberIn(
      raw.targetHeightFt,
      'settings',
      'targetHeightFt',
      -1000,
      100000,
    ),
    maxRangeFt: numberIn(raw.maxRangeFt, 'settings', 'maxRangeFt', 1, 100000),
    rayStepDeg: numberIn(raw.rayStepDeg, 'settings', 'rayStepDeg', 0.05, 30),
    snapDistanceFt: numberIn(
      raw.snapDistanceFt,
      'settings',
      'snapDistanceFt',
      0,
      1000,
    ),
    snapOffsetFt: numberIn(
      raw.snapOffsetFt,
      'settings',
      'snapOffsetFt',
      0,
      1000,
    ),
    mountWallToleranceFt: numberIn(
      raw.mountWallToleranceFt,
      'settings',
      'mountWallToleranceFt',
      0,
      100,
    ),
    handlePx: numberIn(raw.handlePx, 'settings', 'handlePx', 4, 200),
    pull: { maxSpanFt, maxBuildings, minHalfSpanFt },
    server: serverLimits,
    flyTo: {
      heightFt: numberIn(flyTo.heightFt, 'settings', 'flyTo.heightFt', 10, 1e6),
      pitchDeg: numberIn(flyTo.pitchDeg, 'settings', 'flyTo.pitchDeg', -90, 90),
    },
    labels: {
      fontPx: numberIn(labels.fontPx, 'settings', 'labels.fontPx', 6, 96),
      // The label colours the map draws with (draw.js labelText/labelBack).
      color: colorIn(labels.color, 'labels.color'),
      background: colorIn(labels.background, 'labels.background'),
    },
    bands: outBands,
    bandsEstimated: raw.bandsEstimated === true,
    bandsSource:
      typeof raw.bandsSource === 'string' ? raw.bandsSource.slice(0, 400) : '',
    coverage: {
      color: colorIn(coverage.color, 'coverage.color'),
      alpha: numberIn(coverage.alpha, 'settings', 'coverage.alpha', 0, 1),
    },
    ir: {
      color: colorIn(ir.color, 'ir.color'),
      widthPx: numberIn(ir.widthPx, 'settings', 'ir.widthPx', 0.5, 20),
    },
    building: {
      color: colorIn(buildingStyle.color, 'building.color'),
      wallAlpha: numberIn(
        buildingStyle.wallAlpha,
        'settings',
        'building.wallAlpha',
        0,
        1,
      ),
      outlineColor: colorIn(
        buildingStyle.outlineColor,
        'building.outlineColor',
      ),
    },
    cameraColor: colorIn(raw.cameraColor, 'cameraColor'),
    selectedColor: colorIn(raw.selectedColor, 'selectedColor'),
    volume: {
      alpha: numberIn(volume.alpha, 'settings', 'volume.alpha', 0, 1),
      segments,
    },
  };
}

const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype']);

const isPlain = (value) => {
  if (!isObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * Deep merge of plain objects: arrays and scalars from `override` replace,
 * objects merge key by key. `__proto__`, `constructor` and `prototype` are
 * never copied, so a hostile override cannot reach a prototype.
 * @param {object} defaults
 * @param {object|null|undefined} override
 */
export function mergeSettings(defaults, override) {
  if (!isPlain(defaults)) return {};
  if (!isPlain(override)) return mergeSettings(defaults, {});
  const out = {};
  for (const key of Object.keys(defaults)) {
    if (DANGEROUS.has(key)) continue;
    const value = defaults[key];
    out[key] = isPlain(value) ? mergeSettings(value, {}) : value;
  }
  for (const key of Object.keys(override)) {
    if (DANGEROUS.has(key)) continue;
    const value = override[key];
    if (value === undefined) continue;
    out[key] =
      isPlain(value) && isPlain(out[key])
        ? mergeSettings(out[key], value)
        : isPlain(value)
          ? mergeSettings(value, {})
          : value;
  }
  return out;
}
