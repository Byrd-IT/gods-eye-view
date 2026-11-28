/**
 * Shell entry for the capture control (card t_b5fa742a). The app shell's only
 * touch point is one dynamic import + one call (src/ui/applicationShell.js
 * _initNavControl, beside the Sky/History/Solunar mounts):
 *
 *   import('../byrdit/viewCapture/viewCaptureShell.js').then((m) => {
 *     this._viewCapture?.destroy();
 *     this._viewCapture = m.mountViewCaptureForShell(this);
 *   })
 *
 * The button lives in the bottom corner row (#corner-actions, rendered by Vue
 * in src/ui/views/ProviderSettingsView.vue) as its first child, so it works
 * for anything on screen — imagery, basemap, cameras, a splat, a build — and
 * belongs to no menu.
 *
 * A failure to load or mount is logged by the shell and leaves the app live.
 */
import { buildCaptureContext } from './context.js';
import { createCaptureClient } from './client.js';
import { enhanceCapture, snapshotPose } from './sharpGrab.js';
import { createCaptureControl } from './ui.js';
import { findCamera } from '../../render/rendererOf.js';

/**
 * @param {object} shell The app shell: `viewer`, `_showToast`, `shareLinkManager`.
 * @param {object} [options]
 * @param {Window} [options.window]
 * @param {Document} [options.document]
 * @returns {{destroy: Function, ready: Promise<void>}}
 */
export function mountViewCaptureForShell(
  shell,
  {
    window: win = globalThis.window,
    document: doc = win?.document ?? globalThis.document,
  } = {},
) {
  const client = createCaptureClient({ fetchImpl: win?.fetch });
  return createCaptureControl({
    doc,
    win,
    viewer: shell?.viewer,
    client,
    // The ctx part owns what a view says about itself; it never throws.
    buildContext: ({ win: viewWin } = {}) =>
      buildCaptureContext({ win: viewWin ?? win, shell }),
    showToast: (message) => shell?._showToast?.(message),
    // The sharp grab, the clean copy and the ground corners (t_640afb38).
    enhance: (options) => enhanceCapture(options),
    readPose: () => {
      try {
        return snapshotPose(findCamera(shell?.viewer)?.pose?.());
      } catch {
        return null;
      }
    },
  });
}
