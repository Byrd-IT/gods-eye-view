import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ensureSplatToolsCard,
  SPLAT_TOOLS_BODY_ID,
  SPLAT_TOOLS_ID,
} from './splatToolsCard.js';

const fakeDoc = (root, body) => ({
  getElementById: (id) =>
    id === SPLAT_TOOLS_ID ? root : id === SPLAT_TOOLS_BODY_ID ? body : null,
});

test('the ids match the rail card ContextView.vue hosts', () => {
  assert.equal(SPLAT_TOOLS_ID, 'splat-tools-panel');
  assert.equal(SPLAT_TOOLS_BODY_ID, 'gev-splat-tools-body');
});

test('no card element (fake DOMs, embeds) gives null so the caller can fall back', () => {
  assert.equal(ensureSplatToolsCard(fakeDoc(null, {})), null);
  assert.equal(ensureSplatToolsCard(fakeDoc({}, null)), null);
  assert.equal(ensureSplatToolsCard({ getElementById: () => null }), null);
  assert.equal(ensureSplatToolsCard({}), null);
  assert.equal(ensureSplatToolsCard(null), null);
});

test('show and hide toggle the card element, and isOpen follows the collapsed class', () => {
  const root = { hidden: true, classList: { contains: (c) => c === 'collapsed' } };
  const body = {};
  const card = ensureSplatToolsCard(fakeDoc(root, body));
  assert.ok(card);
  assert.equal(card.root, root);
  assert.equal(card.body, body);
  assert.equal(card.isOpen(), false);
  card.show();
  assert.equal(root.hidden, false);
  card.hide();
  assert.equal(root.hidden, true);
  root.classList.contains = () => false;
  assert.equal(card.isOpen(), true);
});

test('independent card users release only their own visibility claim', () => {
  const root = { hidden: true, classList: { contains: () => true } };
  const areas = ensureSplatToolsCard(fakeDoc(root, {})),
    coverage = ensureSplatToolsCard(fakeDoc(root, {}));
  areas.show();
  areas.show();
  coverage.show();
  assert.equal(root.hidden, false);
  coverage.hide();
  coverage.hide();
  assert.equal(root.hidden, false);
  areas.hide();
  assert.equal(root.hidden, true);
});
