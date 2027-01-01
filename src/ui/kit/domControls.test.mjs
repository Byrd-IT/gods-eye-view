import test from 'node:test';
import assert from 'node:assert/strict';

import { uiCheckbox, uiSelect } from './domControls.js';

function doc() {
  return {
    createElement: (tag) => ({
      tag,
      children: [],
      attributes: {},
      append(...nodes) {
        this.children.push(...nodes);
      },
      setAttribute(name, value) {
        this.attributes[name] = String(value);
      },
    }),
  };
}

test('uiSelect builds one option per choice and keeps only a listed value', () => {
  const options = [
    { value: 'ft', label: 'Feet' },
    { value: 'm', label: 'Metres' },
  ];
  const select = uiSelect(doc(), { options, value: 'm' });
  assert.equal(select.tag, 'select');
  assert.deepEqual(
    select.children.map((o) => [o.value, o.textContent]),
    [
      ['ft', 'Feet'],
      ['m', 'Metres'],
    ],
  );
  assert.equal(select.value, 'm');
  assert.equal(uiSelect(doc(), { options, value: 'x' }).value, undefined);
});

test('uiCheckbox is a checkbox carrying its state', () => {
  const box = uiCheckbox(doc(), { checked: true, disabled: true });
  assert.equal(box.tag, 'input');
  assert.equal(box.type, 'checkbox');
  assert.equal(box.checked, true);
  assert.equal(box.disabled, true);
});
