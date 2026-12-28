/**
 * Byrd-IT: what TOOLS ▸ Measure does. Measuring is drawing: a line gives a
 * distance (two points) or a path length (more), an area or a box gives its
 * size and perimeter. These are the steps over Draw's own store actions, so
 * there is one drawing tool and nothing else claims the pointer.
 */
import { chooseMeasureUnits } from './settings.js';

const MEASURED_KINDS = new Set(['line', 'area']);

/** Whether Draw is open on a shape that is being measured with Measure. */
export const measuring = (draw) =>
  Boolean(draw?.active) && draw.shape === 'line';

/** Press Measure: start a measuring line, or stop measuring. */
export function toggleMeasure({ draw, act, reveal = () => {} }) {
  if (measuring(draw)) {
    act('toggleDraw');
    return;
  }
  act('setDrawShape', 'line');
  if (!draw?.active) act('toggleDraw');
  reveal();
}

/**
 * Change units and word what is already on the board again: each drawn
 * shape's map label is composed when it is named, and the hint of an open
 * shape when the preview is redrawn.
 */
export function changeMeasureUnits(value, { draw, act, storage }) {
  if (!chooseMeasureUnits(value, storage)) return false;
  // Every line and area, named or not: renaming is what redraws its label,
  // and the board numbers a shape that has no name.
  for (const mark of measuredMarks(draw))
    act('renameDrawMark', mark.id, mark.name || '');
  act('setDrawColor', draw?.color ?? 'primary');
  return true;
}

/** The drawn lines and areas, the shapes that carry a measurement. */
export const measuredMarks = (draw) =>
  (draw?.marks ?? []).filter((mark) => MEASURED_KINDS.has(mark.kind));

/** Remove every measured line and area; points stay. */
export function clearMeasurements({ draw, act }) {
  const ids = measuredMarks(draw).map((mark) => mark.id);
  for (const id of ids) act('removeDrawMark', id);
  return ids.length;
}
