import { createLocalGeoJsonLayer } from './localGeojsonCore.js';
import { createUsgsWaterLayers } from '../byrdit/usgsWater.js';
import { createOceanLayers } from '../byrdit/ocean/oceanLayers.js';
import { INFRASTRUCTURE_DATA_URLS } from '../sources/infrastructureData.js';

/**
 * Create fresh datacenter and dam layers without starting or loading them.
 * @param {object} services Caller-owned context, overlay and render operations.
 * @returns {object[]} Datacenters then dams, with stable standalone identities.
 */
export function createInfrastructureLayers(services) {
  const datacentersUrl = INFRASTRUCTURE_DATA_URLS['local-datacenters'];
  const damsUrl = INFRASTRUCTURE_DATA_URLS['local-dams'];
  const datacenters = createLocalGeoJsonLayer(
    {
      id: 'local-datacenters',
      url: datacentersUrl,
      name: 'Datacenters',
      color: '#00ffff', // Cyan
      icon: '▣',
      source: 'Local',
      labels: true,
      labelMax: 700,
      labelGridPx: 138,
    },
    services,
  );

  const dams = createLocalGeoJsonLayer(
    {
      id: 'local-dams',
      url: damsUrl,
      name: 'Dams',
      color: '#0088ff', // Blue
      icon: '▰',
      source: 'OpenStreetMap / OpenInfraMap',
      labels: true,
      labelMax: 900,
      labelGridPx: 132,
    },
    services,
  );

  // Byrd-IT fork: USGS rivers (viewport-tiled), wells, lakes, springs, then
  // the ocean layers (wrecks, reefs, platforms, pipelines, buoys).
  return [
    datacenters,
    dams,
    ...createUsgsWaterLayers(services),
    ...createOceanLayers(services),
  ];
}
