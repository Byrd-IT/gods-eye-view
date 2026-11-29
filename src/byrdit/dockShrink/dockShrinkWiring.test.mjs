/**
 * The seams the dock-shrink feature needs outside its own module: the shell
 * binds and destroys the controller, the rail layout keeps clear of the four
 * buttons, the package boundaries know the new modules, and voice can call
 * `set_search_bar` through the real action runner.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GEV_ACTION_SCHEMAS } from '../../voice/actionSchemas.js';
import { createGevActionRunner } from '../../voice/gevActions.js';
import { GEV_REALTIME_TOOLS } from '../../../server/providers/openai/tools.js';
import { DOCK_SHRINK_IDS } from './dockShrink.js';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const shell = read('src/ui/applicationShell.js');
const layout = read('src/ui/panelLayoutController.js');
const boundaries = JSON.parse(read('scripts/package-boundaries.json'));

test('the shell binds and destroys the controller beside the clean-view eye', () => {
  assert.match(
    shell,
    /import \{ bindDockShrink \} from '\.\.\/byrdit\/dockShrink\/dockShrink\.js';/,
  );
  assert.match(shell, /this\._initDockShrink\(\);/);
  assert.match(
    shell,
    /_initDockShrink\(\) \{\n\s+this\._dockShrink\?\.destroy\(\);\n\s+this\._dockShrink = bindDockShrink\(\{ documentRef: document \}\);/,
  );
  assert.match(shell, /this\._dockShrink\?\.destroy\(\);/);
  // Voice reaches it through the control facade, and the snapshot reports it.
  assert.match(
    shell,
    /setSearchBarVisible\(visible\) \{\n\s+if \(!this\._dockShrink\) return \{ ok: false, visible: null \};/,
  );
  assert.match(shell, /dockShrink: this\._dockShrink\?\.state\(\)/);
});

test('the four buttons are kit UiButtons teleported to the body, mounted by the dock', () => {
  const view = read('src/byrdit/dockShrink/DockShrinkButtons.vue');
  assert.match(
    view,
    /import UiButton from '\.\.\/\.\.\/ui\/kit\/UiButton\.vue';/,
  );
  assert.match(view, /<Teleport to="body">/);
  for (const id of Object.values(DOCK_SHRINK_IDS))
    assert.match(view, new RegExp(`<UiButton\\s+id="${id}"[^>]*\\bhidden\\b`));
  const dock = read('src/ui/views/CommandDockView.vue');
  assert.match(
    dock,
    /import DockShrinkButtons from '\.\.\/\.\.\/byrdit\/dockShrink\/DockShrinkButtons\.vue';/,
  );
  assert.match(dock, /<DockShrinkButtons \/>/);
});

test('the rail layout treats the four buttons as obstacles', () => {
  const start = layout.indexOf('const RIGHT_STACK_OBSTACLE_SELECTOR = [');
  const end = layout.indexOf('.join(', start);
  const selector = layout.slice(start, end);
  for (const id of Object.values(DOCK_SHRINK_IDS))
    assert.ok(selector.includes(`'#${id}'`), id);
});

test('the fork modules belong to the ui-shell and application-components groups', () => {
  for (const file of [
    'src/byrdit/dockShrink/dockShrink.js',
    'src/byrdit/dockShrink/dockShrinkState.js',
  ]) {
    for (const group of ['ui-shell', 'application-components'])
      assert.ok(
        boundaries[group].modules.includes(file),
        `${group} lists ${file}`,
      );
  }
});

test('the schema is a fork tool with one required boolean', () => {
  const schema = GEV_ACTION_SCHEMAS.find(
    (entry) => entry.name === 'set_search_bar',
  );
  assert.ok(schema, 'set_search_bar is in the action schemas');
  assert.deepEqual(schema.parameters.required, ['visible']);
  assert.deepEqual(schema.parameters.properties.visible, { type: 'boolean' });
  assert.equal(schema.parameters.additionalProperties, false);
  const tool = GEV_REALTIME_TOOLS.find(
    (entry) => entry.name === 'set_search_bar',
  );
  assert.match(tool.description, /shrink to a small button/);
  assert.match(tool.description, /hide the search bar/);
});

function fakeShell(initial = { search: false }) {
  let shrunk = initial.search;
  return {
    shrunk: () => shrunk,
    setSearchBarVisible(visible) {
      shrunk = !visible;
    },
    getControlState() {
      return { dockShrink: { search: shrunk, assistant: false } };
    },
  };
}

const VIEWER = {
  canvas: { addEventListener() {}, removeEventListener() {} },
  clock: { onTick: { addEventListener: () => () => {} } },
  scene: { canvas: { addEventListener() {}, removeEventListener() {} } },
  camera: {
    moveEnd: { addEventListener() {} },
    positionWC: { x: 0, y: 0, z: 0 },
  },
};

test('set_search_bar folds and shows the bar through the runner', async () => {
  const styleManager = fakeShell();
  const runner = createGevActionRunner({ viewer: VIEWER, styleManager });
  const hidden = await runner('set_search_bar', { visible: false });
  assert.equal(hidden.ok, true);
  assert.equal(hidden.action, 'set_search_bar');
  assert.equal(hidden.visible, false);
  assert.equal(hidden.applied, true);
  assert.equal(hidden.shrunk, true);
  assert.equal(hidden.say, 'The search and AI bar is shrunk to a button.');
  assert.equal(styleManager.shrunk(), true);

  const shown = await runner('set_search_bar', { visible: true });
  assert.equal(shown.ok, true);
  assert.equal(shown.visible, true);
  assert.equal(shown.applied, true);
  assert.equal(shown.shrunk, false);
  assert.equal(shown.say, 'The search and AI bar is showing.');
  assert.equal(styleManager.shrunk(), false);
});

test('set_search_bar refuses a non-boolean and an absent controller', async () => {
  const styleManager = fakeShell();
  const runner = createGevActionRunner({ viewer: VIEWER, styleManager });
  const malformed = await runner('set_search_bar', { visible: 'false' });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.applied, false);
  assert.match(malformed.error, /true or false/);
  assert.equal(styleManager.shrunk(), false, 'nothing changed');

  delete styleManager.setSearchBarVisible;
  const missing = await runner('set_search_bar', { visible: false });
  assert.equal(missing.ok, false);
  assert.equal(missing.unavailable, true);
  assert.match(missing.say, /unavailable/);

  // A host whose controller throws never leaks its message to the model.
  styleManager.setSearchBarVisible = () => {
    throw new Error('secret-fixture');
  };
  const throwing = await runner('set_search_bar', { visible: false });
  assert.equal(throwing.ok, false);
  assert.equal(JSON.stringify(throwing).includes('secret-fixture'), false);
});
