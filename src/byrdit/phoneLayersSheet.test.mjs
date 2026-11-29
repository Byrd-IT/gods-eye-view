// Byrd-IT fork: on a phone the Layers sheet is one scrolling column, so an
// open Data layers / Utilities / Authoring card must keep its content height.
// Owner report 2026-11-28 (360x720): the desktop stack rule in scenes.css
// (`flex: 0 1 var(--left-panel-allocated-height, auto)`) squashed Data layers
// to the sheet height and Local ADS-B / Live Vessels ran on under the
// Utilities and Authoring cards, out of reach of any scroll.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const mobile = read('../ui/styles/mobile-shell.css');
const scenes = read('../ui/styles/scenes.css');

const ruleBody = (css, selectorRe) => {
  const m = css.match(new RegExp(`${selectorRe.source}\\s*\\{([^}]*)\\}`));
  return m ? m[1] : null;
};

test('the desktop stack rule that squashes an open card still exists (why the phone override is needed)', () => {
  assert.match(
    scenes,
    /#left-panel-stack > #data-panel:not\(\.collapsed\),[\s\S]*?flex: 0 1 var\(--left-panel-allocated-height, auto\);/,
  );
});

test('an open card in the phone Layers sheet never shrinks and has no height cap', () => {
  const body = ruleBody(
    mobile,
    /body\.mobile-shell\[data-mobile-sheet='layers'\]\s+#left-panel-stack\s+> :is\(#data-panel, #utilities-panel, #scene-panel\):not\(\.collapsed\)/,
  );
  assert.ok(body, 'phone Layers sheet card rule present');
  assert.match(body, /flex: 0 0 auto;/);
  assert.match(body, /height: auto;/);
  assert.match(body, /max-height: none;/);
});

test('the open cards inner boxes follow their content in the phone Layers sheet', () => {
  const body = ruleBody(
    mobile,
    /body\.mobile-shell\[data-mobile-sheet='layers'\]\s+#left-panel-stack\s+> :is\(#data-panel, #utilities-panel, #scene-panel\):not\(\.collapsed\)\s+:is\(\.data-panel-inner, \.utilities-panel-inner, \.scene-panel-inner\)/,
  );
  assert.ok(body, 'inner rule present');
  assert.match(body, /height: auto;/);
  assert.match(body, /max-height: none;/);
});

test('every copy of the override is scoped to the phone Layers sheet (desktop untouched)', () => {
  const target =
    /> :is\(#data-panel, #utilities-panel, #scene-panel\):not\(\.collapsed\)/g;
  const scoped =
    /body\.mobile-shell\[data-mobile-sheet='layers'\]\s+#left-panel-stack\s+> :is\(#data-panel, #utilities-panel, #scene-panel\):not\(\.collapsed\)/g;
  const all = mobile.match(target)?.length ?? 0;
  assert.equal(all, 2, 'the card rule and the inner rule');
  assert.equal(mobile.match(scoped)?.length ?? 0, all);
});
