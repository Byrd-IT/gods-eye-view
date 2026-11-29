/**
 * Registry of the ocean point and line sources the Byrd-IT fork serves.
 *
 * Every entry is a public, key-free upstream: what it publishes, where, how
 * often it is worth asking again, and how long a last good copy may still be
 * served after the publisher stops answering. The plugin owns the fetching;
 * this file owns the facts about each publisher so they live in one place.
 */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Wikimedia-style politeness: name the client and the project.
 *
 * No apostrophe and no double quote, by requirement: BOEM's web firewall
 * answers 400 "Request Rejected" to any User-Agent carrying one, which is what
 * broke the platform and pipeline refreshes.
 */
export const OCEAN_USER_AGENT =
  'Gods Eye View ocean layers (Byrd-IT fork; https://github.com/Byrd-IT/gods-eye-view)';

const ENC_BASE = 'https://encdirect.noaa.gov/arcgis/rest/services/encdirect/';

/**
 * NOAA ENC Direct to GIS publishes one point layer per band. The band digit is
 * the third character of every cell name (`US3AL1AA` is coastal) and is what
 * decides which copy of a charted object a de-duplicated record keeps.
 */
export const ENC_BANDS = [
  { service: 'enc_general', band: 1, wrecks: 29, obstructions: 26 },
  { service: 'enc_coastal', band: 3, wrecks: 33, obstructions: 30 },
  {
    service: 'enc_approach',
    band: 4,
    wrecks: 39,
    obstructions: 36,
    // The one band whose point layers publish no OBJECTID: each feature class
    // carries its own FID field, and a query naming OBJECTID (in outFields or
    // orderByFields) is answered 400 "Invalid or missing input parameters".
    ids: {
      wrecks: 'APPROACH.WRECKS_POINT.FID',
      obstructions: 'APPROACH.OBSTRN_POINT.FID',
    },
  },
  { service: 'enc_harbour', band: 5, wrecks: 36, obstructions: 33 },
];

/**
 * `outFields` per feature class, and it is not a detail: ArcGIS answers 200
 * with `{"error":{"code":400,"message":"Failed to execute query."}}` when
 * `outFields` names a field the layer does not publish, and the wreck layer has
 * no CATOBS while the obstruction layer has no CATWRK.
 */
const ENC_FIELDS = {
  wrecks: 'CATWRK,OBJNAM,VALSOU,WATLEV,QUASOU,EXPSOU,INFORM,SORDAT,DSNM',
  obstructions: 'CATOBS,OBJNAM,VALSOU,WATLEV,QUASOU,EXPSOU,INFORM,SORDAT,DSNM',
};

/**
 * The object id field of one band's feature class: OBJECTID everywhere but
 * enc_approach, whose bands carry a per-class FID instead.
 * @param {object} band - Band descriptor from ENC_BANDS.
 * @param {'wrecks'|'obstructions'} kind - Which feature class of the band.
 * @returns {string}
 */
export function encIdField(band, kind) {
  return band.ids?.[kind] ?? 'OBJECTID';
}

/**
 * One page of a band's wreck or obstruction layer. `resultOffset` paging is
 * supported by these MapServers; the caller stops on a short page.
 * @param {{service: string, wrecks: number, obstructions: number}} band
 *   Band descriptor from ENC_BANDS.
 * @param {'wrecks'|'obstructions'} kind - Which feature class of the band.
 * @param {number} offset - Row offset of the page.
 * @returns {string}
 */
export function encPageUrl(band, kind, offset) {
  const fields = ENC_FIELDS[kind];
  if (!fields) throw new TypeError(`unknown ENC kind ${kind}`);
  const id = encIdField(band, kind);
  return (
    `${ENC_BASE}${band.service}/MapServer/${band[kind]}/query?where=1%3D1` +
    `&outFields=${id},${fields}&outSR=4326&orderByFields=${id}` +
    `&resultOffset=${offset}&resultRecordCount=1000&f=geojson`
  );
}

export const BOEM_PLATFORM_URLS = {
  // Each zip holds one fixed-width .DAT: locations and structures.
  locations: 'https://www.data.boem.gov/Platform/Files/platlocfixed.zip',
  structures: 'https://www.data.boem.gov/Platform/Files/platstrufixed.zip',
};

const PIPELINE_BASE =
  'https://gis.boem.gov/arcgis/rest/services/BOEM_BSEE/GOA_Layers/FeatureServer/2/query';

const PIPELINE_FIELDS =
  'where=1%3D1&outFields=SEGMENT_NUM,STATUS_CODE,PPL_SIZE_CODE,PROD_CODE,' +
  'SDE_COMPANY_DESG,ROW_NUMBER&outSR=4326&maxAllowableOffset=0.001&' +
  'geometryPrecision=5&orderByFields=OBJECTID';

/**
 * One page of the OCS pipeline feature service.
 * @param {number} offset - Row offset of the page.
 * @returns {string}
 */
export function pipelinePageUrl(offset) {
  return (
    `${PIPELINE_BASE}?${PIPELINE_FIELDS}` +
    `&resultOffset=${offset}&resultRecordCount=2000&f=geojson`
  );
}

const AL_BASE =
  'https://conservationgis.alabama.gov/adcnrweb/rest/services/' +
  'ArtificialReefs/MapServer/0/query';

/**
 * Alabama publishes no paging on this layer (maxRecordCount 1000, ~1640 rows),
 * so the FID range is read 1000 ids at a time with `where` clauses.
 * @param {string} where - One FID range, such as `FID<1000`.
 * @returns {string}
 */
export function alabamaReefUrl(where) {
  // A range of 1000 ids never holds more than the 1000-row answer cap.
  return `${AL_BASE}?where=${encodeURIComponent(where)}&outFields=*&outSR=4326&f=geojson`;
}

const FL_BASE =
  'https://gis.myfwc.com/mapping/rest/services/Open_Data/' +
  'Artificial_Reef_Locations_in_Florida/MapServer/12/query';

const FL_FIELDS =
  'where=1%3D1&outFields=DeployID,Name,DeployDate,Depth,Relief,MatDescrip,' +
  'MatCat,County,Coast,Tonnage,Description,last_edited_date&outSR=4326&' +
  'orderByFields=OBJECTID';

/**
 * One page of the FWC artificial reef layer.
 * @param {number} offset - Row offset of the page.
 * @returns {string}
 */
export function floridaReefUrl(offset) {
  return (
    `${FL_BASE}?${FL_FIELDS}` +
    `&resultOffset=${offset}&resultRecordCount=2000&f=geojson`
  );
}

/** Mississippi publishes only GPX waypoint downloads, one file per zone. */
export const MISSISSIPPI_GPX_URLS = [
  {
    url: 'https://data.dmr.ms.gov/downloads/MSOffshorereefReefdesc.gpx',
    zone: 'Offshore',
  },
  {
    url: 'https://data.dmr.ms.gov/downloads/MSInshoreReef.gpx',
    zone: 'Inshore',
  },
];

/** NOAA NCCOS republishes the LDWF permitted reef areas as polygons. */
export const LOUISIANA_REEF_URL =
  'https://services2.arcgis.com/C8EMgrsFcRFL6LrL/arcgis/rest/services/' +
  'LA_Artificial_Reefs/FeatureServer/0/query?where=1%3D1&outFields=' +
  'NAME,DEPTH,REEF_STATU&outSR=4326&maxAllowableOffset=0.0005&' +
  'geometryPrecision=5&f=geojson';

const TX_BASE =
  'https://services1.arcgis.com/1mtXwieMId59thmg/arcgis/rest/services/' +
  'TPWD_ARViewer_Hosted/FeatureServer';

/** TPWD split sites (center points) from their materials (one row each). */
export const TEXAS_SITE_URL =
  `${TX_BASE}/1/query?where=1%3D1&outFields=Site_ID,Site_Name,Date,WaterDepth,` +
  'Near_Port,Shore_Dist,Site_Acres&outSR=4326&f=geojson';

export const TEXAS_MATERIAL_URL =
  `${TX_BASE}/2/query?where=1%3D1&outFields=Site_ID,Str_Type&` +
  'returnGeometry=false&f=json';

export const NDBC_OBSERVATIONS_URL =
  'https://www.ndbc.noaa.gov/data/latest_obs/latest_obs.txt';
export const NDBC_STATIONS_URL = 'https://www.ndbc.noaa.gov/activestations.xml';

/**
 * Every source, keyed by the id used in feature ids and the response's
 * `sources` map. `layer` is null for a cache entry that only supports another
 * source (the NDBC station list) and is never served on its own.
 */
export const SOURCES = {
  'noaa-enc': {
    id: 'noaa-enc',
    layer: 'wrecks',
    refreshMs: 7 * DAY,
    maxStaleMs: 60 * DAY,
    dataFrom:
      'NOAA Office of Coast Survey, ENC Direct to GIS (charted wrecks and ' +
      'obstructions; not for navigation)',
    website: 'https://nauticalcharts.noaa.gov/learn/encdirect/',
    licence:
      'US Government work, public domain (NOAA Office of Coast Survey). ' +
      'Not for navigation.',
  },
  'boem-platforms': {
    id: 'boem-platforms',
    layer: 'platforms',
    refreshMs: 7 * DAY,
    maxStaleMs: 90 * DAY,
    dataFrom:
      'BOEM / BSEE Platform Structures and Locations (Gulf of America OCS)',
    website: 'https://www.data.boem.gov/Main/Platform.aspx',
    licence: 'US Government work, public domain (BOEM / BSEE).',
  },
  'boem-pipelines': {
    id: 'boem-pipelines',
    layer: 'pipelines',
    refreshMs: 7 * DAY,
    maxStaleMs: 90 * DAY,
    dataFrom: 'BOEM / BSEE OCS Oil & Gas Pipelines (Gulf of America)',
    website: 'https://www.boem.gov/oil-gas-energy/mapping-and-data',
    licence: 'US Government work, public domain (BOEM / BSEE).',
  },
  'al-adcnr': {
    id: 'al-adcnr',
    layer: 'reefs',
    refreshMs: 7 * DAY,
    maxStaleMs: 90 * DAY,
    dataFrom: 'Alabama DCNR Marine Resources Division',
    website:
      'https://www.outdooralabama.com/saltwater-fishing/artificial-reefs',
    licence:
      'Published by the Alabama Department of Conservation and Natural Resources.',
  },
  'fl-fwc': {
    id: 'fl-fwc',
    layer: 'reefs',
    refreshMs: 7 * DAY,
    maxStaleMs: 90 * DAY,
    dataFrom:
      'Florida Fish and Wildlife Conservation Commission (FWC) Artificial ' +
      'Reef Program',
    website: 'https://myfwc.com/conservation/marine/artificial-reefs/',
    licence:
      'Published by the Florida Fish and Wildlife Conservation Commission.',
  },
  'ms-dmr': {
    id: 'ms-dmr',
    layer: 'reefs',
    refreshMs: 7 * DAY,
    maxStaleMs: 90 * DAY,
    dataFrom:
      'Mississippi Department of Marine Resources (MDMR) Artificial Reef Bureau',
    website: 'https://dmr.ms.gov/artificial-reef/',
    licence: 'Published by the Mississippi Department of Marine Resources.',
  },
  'la-ldwf': {
    id: 'la-ldwf',
    layer: 'reefs',
    refreshMs: 7 * DAY,
    maxStaleMs: 90 * DAY,
    dataFrom: 'Louisiana Dept. of Wildlife and Fisheries (via NOAA NCCOS)',
    website: 'https://www.wlf.louisiana.gov/page/artificial-reefs',
    licence: 'Published by the Louisiana Department of Wildlife and Fisheries.',
  },
  'tx-tpwd': {
    id: 'tx-tpwd',
    layer: 'reefs',
    refreshMs: 7 * DAY,
    maxStaleMs: 90 * DAY,
    dataFrom:
      'Texas Parks and Wildlife Department (TPWD) Artificial Reef Program',
    website: 'https://tpwd.texas.gov/landwater/water/habitats/artificial_reef/',
    licence: 'Published by the Texas Parks and Wildlife Department.',
  },
  'noaa-ndbc': {
    id: 'noaa-ndbc',
    layer: 'buoys',
    // Observations are minutes old; anything past three hours is not "live"
    // weather and the layer says so rather than showing yesterday's wind.
    refreshMs: 10 * MINUTE,
    maxStaleMs: 3 * HOUR,
    dataFrom: 'NOAA National Data Buoy Center (NDBC)',
    website: 'https://www.ndbc.noaa.gov/',
    licence: 'US Government work, public domain (NOAA NDBC).',
  },
  'ncei-etopo-depth': {
    id: 'ncei-etopo-depth',
    layer: 'depth',
    refreshMs: 180 * DAY,
    maxStaleMs: 3 * 365 * DAY,
    dataFrom:
      'NOAA NCEI ETOPO 2022 global relief model, 15 arc-second grid (about ' +
      '450 m; contours are generated here, not charted; not for navigation)',
    website: 'https://www.ncei.noaa.gov/products/etopo-global-relief-model',
    licence: 'US Government work, public domain (NOAA NCEI).',
  },
  'noaa-enc-depth': {
    id: 'noaa-enc-depth',
    layer: 'charted-depth',
    refreshMs: 30 * DAY,
    maxStaleMs: 120 * DAY,
    dataFrom:
      'NOAA Office of Coast Survey, ENC Direct to GIS (charted depth ' +
      'contours; not for navigation)',
    website: 'https://nauticalcharts.noaa.gov/learn/encdirect/',
    licence:
      'US Government work, public domain (NOAA Office of Coast Survey). ' +
      'Not for navigation.',
  },
  'nasa-mur-sst': {
    id: 'nasa-mur-sst',
    layer: 'sst',
    refreshMs: 6 * HOUR,
    maxStaleMs: 7 * DAY,
    dataFrom:
      'NASA JPL MUR sea surface temperature (GHRSST L4), via NOAA CoastWatch ' +
      'ERDDAP',
    website: 'https://podaac.jpl.nasa.gov/dataset/MUR-JPL-L4-GLOB-v4.1',
    licence: 'Free of charge under the JPL PO.DAAC data policy.',
  },
  'nasa-modis-chl': {
    id: 'nasa-modis-chl',
    layer: 'chlorophyll',
    refreshMs: 12 * HOUR,
    maxStaleMs: 21 * DAY,
    dataFrom:
      'NASA MODIS Aqua chlorophyll-a, 8-day composite, via NOAA CoastWatch ' +
      'ERDDAP',
    website: 'https://oceancolor.gsfc.nasa.gov/',
    licence: 'NASA data policy: free for any use.',
  },
  'noaa-currents': {
    id: 'noaa-currents',
    layer: 'currents',
    refreshMs: 12 * HOUR,
    maxStaleMs: 5 * DAY,
    dataFrom:
      'NOAA CoastWatch blended near-real-time surface currents (altimetry ' +
      'geostrophic plus wind-driven; 0.25 degree grid)',
    website: 'https://coastwatch.noaa.gov/',
    licence:
      'Data courtesy of NOAA; Sentinel data courtesy of Copernicus; free to ' +
      'use and redistribute.',
  },
  'noaa-ndbc-stations': {
    id: 'noaa-ndbc-stations',
    // Support entry: station names and types for the buoy layer, cached on its
    // own so the ten-minute observation refresh never re-downloads it.
    layer: null,
    refreshMs: DAY,
    maxStaleMs: 30 * DAY,
    dataFrom: 'NOAA National Data Buoy Center (NDBC)',
    website: 'https://www.ndbc.noaa.gov/',
    licence: 'US Government work, public domain (NOAA NDBC).',
  },
};

// ------------------------------------------------- map layers (deploy 2)

const ERDDAP_PFEG = 'https://coastwatch.pfeg.noaa.gov/erddap/griddap/';
const ERDDAP_CW = 'https://coastwatch.noaa.gov/erddap/griddap/';

/** The Gulf box every grid layer covers: lat 24..31, lon -98..-80. */
export const GULF_BOX = { south: 24, north: 31, west: -98, east: -80 };

/** ETOPO 2022 is read in 2 x 2 degree tiles that share their edge row. */
const ETOPO_TILE_DEG = 2;

/**
 * The ETOPO tiles of the Gulf box, south-west to north-east. A tile's request
 * is inclusive at both ends, so neighbours share one row and a contour is not
 * cut at the seam.
 * @returns {Array<{south: number, north: number, west: number, east: number}>}
 */
export function etopoTiles() {
  const tiles = [];
  for (
    let south = GULF_BOX.south;
    south < GULF_BOX.north;
    south += ETOPO_TILE_DEG
  )
    for (let west = GULF_BOX.west; west < GULF_BOX.east; west += ETOPO_TILE_DEG)
      tiles.push({
        south,
        north: south + ETOPO_TILE_DEG,
        west,
        east: west + ETOPO_TILE_DEG,
      });
  return tiles;
}

/** One ETOPO 2022 (15 arc-second) elevation tile as ESRI ASCII. */
export function etopoTileUrl(tile) {
  return (
    `${ERDDAP_PFEG}ETOPO_2022_v1_15s.esriAscii?z` +
    `%5B(${tile.south}):1:(${tile.north})%5D%5B(${tile.west}):1:(${tile.east})%5D`
  );
}

/**
 * Depth_Contour_line of ENC Direct's general (64) and coastal (82) bands, one
 * page of the Gulf box.
 */
export const ENC_DEPTH_LAYERS = [
  { band: 'general', service: 'enc_general', layer: 64 },
  { band: 'coastal', service: 'enc_coastal', layer: 82 },
];
export function encDepthPageUrl(entry, offset) {
  const box = `${GULF_BOX.west},${GULF_BOX.south},${GULF_BOX.east},${GULF_BOX.north}`;
  return (
    `${ENC_BASE}${entry.service}/MapServer/${entry.layer}/query?where=1%3D1` +
    `&geometry=${box}&geometryType=esriGeometryEnvelope&inSR=4326` +
    '&spatialRel=esriSpatialRelIntersects&outFields=OBJECTID,VALDCO,DSNM,SORDAT' +
    `&outSR=4326&maxAllowableOffset=0.0003&orderByFields=OBJECTID` +
    `&resultOffset=${offset}&resultRecordCount=1000&f=geojson`
  );
}

/** MUR sea surface temperature, latest day, every 5th cell (0.05 degrees). */
export const MUR_SST_URL =
  `${ERDDAP_PFEG}jplMURSST41.esriAscii?analysed_sst` +
  '%5B(last)%5D%5B(24):5:(31)%5D%5B(-98):5:(-80)%5D';
export const MUR_TIME_URL = `${ERDDAP_PFEG}jplMURSST41.csv0?time%5B(last)%5D`;

/** MODIS Aqua chlorophyll-a, latest 8-day composite (about 4 km). */
export const MODIS_CHL_URL =
  `${ERDDAP_PFEG}erdMH1chla8day_R2022NRT.esriAscii?chlorophyll` +
  '%5B(last)%5D%5B(31):1:(24)%5D%5B(-98):1:(-80)%5D';
export const MODIS_TIME_URL = `${ERDDAP_PFEG}erdMH1chla8day_R2022NRT.csv0?time%5B(last)%5D`;

/** Blended near-real-time surface currents (0.25 degrees), both components. */
export const CURRENTS_URL =
  `${ERDDAP_CW}noaacwBLENDEDNRTcurrentsDaily.csv?` +
  'u_current%5B(last)%5D%5B(24):1:(31)%5D%5B(-98):1:(-80)%5D,' +
  'v_current%5B(last)%5D%5B(24):1:(31)%5D%5B(-98):1:(-80)%5D';

/** Layer id -> its source ids, in the order their features are collected. */
export const LAYERS = {
  wrecks: ['noaa-enc'],
  platforms: ['boem-platforms'],
  pipelines: ['boem-pipelines'],
  reefs: ['al-adcnr', 'fl-fwc', 'ms-dmr', 'la-ldwf', 'tx-tpwd'],
  buoys: ['noaa-ndbc'],
  depth: ['ncei-etopo-depth'],
  'charted-depth': ['noaa-enc-depth'],
  sst: ['nasa-mur-sst'],
  chlorophyll: ['nasa-modis-chl'],
  currents: ['noaa-currents'],
};

/** Per-layer feature cap, applied after ranking. */
export const LAYER_CAPS = {
  wrecks: 5000,
  platforms: 5000,
  pipelines: 3000,
  reefs: 5000,
  buoys: 5000,
  depth: 8000,
  'charted-depth': 6000,
  sst: 4000,
  chlorophyll: 4000,
  currents: 3000,
};

/** The kinds `/points` can be asked for, and the layer each one comes from. */
export const POINT_KINDS = {
  wreck: 'wrecks',
  obstruction: 'wrecks',
  reef: 'reefs',
  platform: 'platforms',
};

/**
 * The `where` clause of Alabama's FID range `index` (0, 1, 2 …), 1000 ids each.
 * @param {number} index
 * @returns {string}
 */
export function alabamaRange(index) {
  if (index === 0) return 'FID<1000';
  return `FID>=${index * 1000} AND FID<${(index + 1) * 1000}`;
}
