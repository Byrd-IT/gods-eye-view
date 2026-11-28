/**
 * Kit control factories for a surface that owns its elements instead of
 * rendering a view. The bottom corner row's capture control and its popover
 * (src/byrdit/viewCapture/ui.js) are built in script and live outside Vue's
 * reach, so the kit builds their native controls here: one place makes a
 * control, and a module outside the kit that calls `createElement('button')`
 * itself is a finding (src/ui/kit/viewControls.test.mjs).
 *
 * The contract mirrors the kit's components: the control is the root, the
 * caller's attributes are applied as given (so a feature class still wins over
 * a kit style), `label` becomes the accessible name, and `title` the native
 * tip. Every string arrives already translated, and text is always set through
 * `textContent`, so no captured value is ever parsed as markup.
 */

/** Build the element every factory starts from. */
function control(doc, tag, { id, className, attrs = {}, text, label, title }) {
  const element = doc.createElement(tag);
  if (id !== undefined) element.id = id;
  if (className !== undefined) element.className = className;
  for (const [name, value] of Object.entries(attrs))
    element.setAttribute(name, value);
  if (label !== undefined) element.setAttribute('aria-label', label);
  if (title !== undefined) element.setAttribute('title', title);
  if (text !== undefined) element.textContent = text;
  return element;
}

/**
 * A native button.
 * @param {Document} doc Document that builds the element.
 * @param {object} [options]
 * @param {string} [options.id]
 * @param {string} [options.className]
 * @param {string} [options.text] Already-translated label content.
 * @param {string} [options.label] Already-translated accessible name.
 * @param {string} [options.title] Already-translated native tip.
 * @param {Record<string, string>} [options.attrs] Attributes, set as given.
 * @param {'button'|'submit'|'reset'} [options.type]
 * @param {boolean} [options.disabled]
 * @param {boolean} [options.hidden]
 * @returns {HTMLButtonElement}
 */
export function uiButton(doc, options = {}) {
  const { type = 'button', disabled, hidden } = options;
  const button = control(doc, 'button', options);
  button.type = type;
  if (disabled !== undefined) button.disabled = disabled;
  if (hidden !== undefined) button.hidden = hidden;
  return button;
}

/**
 * A native single-line text input.
 * @param {Document} doc Document that builds the element.
 * @param {object} [options]
 * @param {string} [options.id]
 * @param {string} [options.className]
 * @param {string} [options.value]
 * @param {string} [options.label] Already-translated accessible name.
 * @param {string} [options.placeholder] Already-translated placeholder.
 * @param {Record<string, string>} [options.attrs] Attributes, set as given.
 * @param {number} [options.maxLength]
 * @param {string} [options.type]
 * @param {boolean} [options.disabled]
 * @returns {HTMLInputElement}
 */
export function uiTextInput(doc, options = {}) {
  const { type = 'text', value, maxLength, placeholder, disabled } = options;
  const input = control(doc, 'input', options);
  input.type = type;
  if (value !== undefined) input.value = value;
  if (maxLength !== undefined) input.maxLength = maxLength;
  if (placeholder !== undefined) input.setAttribute('placeholder', placeholder);
  if (disabled !== undefined) input.disabled = disabled;
  return input;
}
