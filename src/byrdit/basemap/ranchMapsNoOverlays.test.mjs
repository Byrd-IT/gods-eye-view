// The RANCH MAPS card lists the COLMAP map builds (they come from
// /api/byrdit/coverage/models) and the splat rows (they come from the overlays
// block). The builds never depend on the overlays manifest, so a config whose
// overlays block came back unavailable (a cold manifest read on S1 outlasts the
// attempt timeout) must still mount the card: the splat rows are simply empty.
// This drives openBasemap().attach() with that exact shape, like
// buildings.test.mjs drives attach() for its own block.
import '../../render/cesium/unbound.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDocument } from '../historyUi/fakeDom.mjs';
import { openBasemap } from './index.js';
import {
  RANCH_MAPS_BODY_ID,
  RANCH_MAPS_ID,
} from '../ranchMaps/ranchMapsCard.js';
import { MAP_LAYERS_BODY_ID, MAP_LAYERS_ID } from './mapLayersCard.js';
import {
  SPLAT_TOOLS_BODY_ID,
  SPLAT_TOOLS_ID,
} from '../splatTools/splatToolsCard.js';
import { SERVED } from './fixtures/config.mjs';

const COVERAGE_MODELS = '/api/byrdit/coverage/models';

function event() {
  const listeners = new Set();
  return {
    addEventListener(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    raise(value = {}) {
      for (const fn of [...listeners]) fn(value);
    },
  };
}

const json = (body) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const settle = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

/** A fake Cesium with only what the attach path touches. */
function fakeCesium() {
  return {
    Credit: class {
      constructor(html) {
        this.html = html;
      }
    },
    ScreenSpaceEventHandler: class {
      setInputAction() {}
      isDestroyed() {
        return false;
      }
      destroy() {}
    },
    ScreenSpaceEventType: { LEFT_CLICK: 'LEFT_CLICK' },
    UrlTemplateImageryProvider: class {
      constructor(options) {
        this.options = options;
        this.errorEvent = event();
      }
    },
    Cesium3DTileset: {
      async fromUrl(url) {
        return { url, show: true, isDestroyed: () => false, destroy() {} };
      },
    },
  };
}

/** The rail cards the attach path adopts, in a fake document. */
function railDoc() {
  const doc = fakeDocument();
  const card = (id, bodyId) => {
    const root = doc.createElement('section');
    root.setAttribute('id', id);
    root.hidden = true;
    const body = doc.createElement('div');
    body.setAttribute('id', bodyId);
    root.append(body);
    doc.body.append(root);
    return { root, body };
  };
  const cards = {
    maps: card(MAP_LAYERS_ID, MAP_LAYERS_BODY_ID),
    ranch: card(RANCH_MAPS_ID, RANCH_MAPS_BODY_ID),
    splats: card(SPLAT_TOOLS_ID, SPLAT_TOOLS_BODY_ID),
  };
  // The marker the server renders; every other query is "not there".
  doc.querySelector = (selector) =>
    String(selector).includes('gev-basemap')
      ? { getAttribute: () => '1' }
      : null;
  return { doc, cards };
}

async function attach({ served }) {
  const { doc, cards } = railDoc();
  const calls = [];
  const viewer = {
    camera: {
      positionCartographic: { height: 20_000_000 },
      moveStart: event(),
      moveEnd: event(),
    },
    container: { ownerDocument: doc },
    scene: {
      canvas: { id: 'canvas' },
      globe: { show: true, getHeight: () => 0 },
      preUpdate: event(),
      primitives: { add() {}, remove: () => true },
    },
  };
  const result = await openBasemap({
    Cesium: fakeCesium(),
    viewer,
    doc,
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).startsWith(COVERAGE_MODELS)) return json({ models: [] });
      return json(served);
    },
    // The private fishing rows are not what this file is about.
    attachFishingCandidates: async () => null,
    notify: () => {},
  });
  let listener = null;
  const controller = {
    getActiveId: () => 'byrdit-open',
    setStack: async () => ({}),
    getStacks: () => [],
    isStackAvailable: () => true,
    getStack: () => ({}),
    getState: () => ({}),
    subscribe: (fn) => {
      listener = fn;
      return () => {
        listener = null;
      };
    },
  };
  const detach = result.attach(controller);
  await settle();
  return { cards, calls, detach };
}

const overlayless = { ...SERVED, buildings: undefined };

test('overlays unavailable: the RANCH MAPS card mounts and lists the map builds', async () => {
  const { cards, calls, detach } = await attach({ served: overlayless });
  try {
    const panel = cards.ranch.body.findAll((node) =>
      node.className.split(/\s+/).includes('gev-rm-panel'),
    );
    assert.equal(
      panel.length,
      1,
      'the panel is mounted in the RANCH MAPS card',
    );
    assert.equal(cards.ranch.root.hidden, false, 'the card is on screen');
    // update() is what asks the coverage route for the builds; without it the
    // card would be mounted and empty.
    assert.ok(
      calls.some((url) => url.startsWith(COVERAGE_MODELS)),
      `the map list was requested (${calls.join(', ')})`,
    );
    // The owner layout rule: the splat list (empty here) lives in SPLAT TOOLS.
    assert.equal(
      cards.splats.body.findAll((node) =>
        node.className.split(/\s+/).includes('gev-rm-splats'),
      ).length,
      1,
      'the splat list is prepended into SPLAT TOOLS',
    );
  } finally {
    detach();
  }
  assert.equal(cards.ranch.root.hidden, true, 'detach hides the card again');
});
