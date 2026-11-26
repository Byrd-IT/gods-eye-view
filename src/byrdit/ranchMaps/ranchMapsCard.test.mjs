import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ensureRanchMapsCard,
  RANCH_MAPS_BODY_ID,
  RANCH_MAPS_ID,
} from './ranchMapsCard.js';

const fakeDoc = (root, body) => ({
  getElementById: (id) =>
    id === RANCH_MAPS_ID ? root : id === RANCH_MAPS_BODY_ID ? body : null,
});

test('the ids match the rail card ContextView.vue hosts', () => {
  assert.equal(RANCH_MAPS_ID, 'ranch-maps-panel');
  assert.equal(RANCH_MAPS_BODY_ID, 'gev-ranch-maps-body');
});

test('no card element (fake DOMs, embeds) gives null so the caller can fall back', () => {
  assert.equal(ensureRanchMapsCard(fakeDoc(null, {})), null);
  assert.equal(ensureRanchMapsCard(fakeDoc({}, null)), null);
  assert.equal(ensureRanchMapsCard({ getElementById: () => null }), null);
  assert.equal(ensureRanchMapsCard({}), null);
  assert.equal(ensureRanchMapsCard(null), null);
});

test('show and hide toggle the card element, and isOpen follows the collapsed class', () => {
  const root = {
    hidden: true,
    classList: { contains: (c) => c === 'collapsed' },
  };
  const body = {};
  const card = ensureRanchMapsCard(fakeDoc(root, body));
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
  const panel = ensureRanchMapsCard(fakeDoc(root, {})),
    other = ensureRanchMapsCard(fakeDoc(root, {}));
  panel.show();
  panel.show();
  other.show();
  assert.equal(root.hidden, false);
  other.hide();
  other.hide();
  assert.equal(root.hidden, false);
  panel.hide();
  assert.equal(root.hidden, true);
});
