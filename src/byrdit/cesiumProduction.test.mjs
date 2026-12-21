import test from 'node:test';
import assert from 'node:assert/strict';
// The bundler is rolldown now (upstream dropped rollup); the options are the same.
import { rolldown } from 'rolldown';
import cesium from 'vite-plugin-cesium';
import { resolve } from 'node:path';

for (const feature of ['basemap', 'wayback']) {
  test(`${feature} production bundle loads the Cesium global without parameter shadowing`, async () => {
    const entry = resolve(`src/byrdit/${feature}/index.js`);
    const bundle = await rolldown({
      input: entry,
      external: (id, importer) =>
        Boolean(importer) &&
        id !== '../cesiumRuntime.js' &&
        !id.endsWith('/src/byrdit/cesiumRuntime.js'),
      plugins: cesium().config({}, { command: 'build' }).build.rollupOptions
        .plugins,
      onLog(level, log, defaultHandler) {
        if (log.code !== 'UNRESOLVED_IMPORT') defaultHandler(level, log);
      },
    });
    try {
      const { output } = await bundle.generate({ format: 'es' });
      const code = output.map((chunk) => chunk.code || '').join('\n');
      assert.doesNotMatch(
        code,
        /Promise\.resolve\(Cesium\)/,
        'the injected Cesium parameter must not shadow the production global',
      );
      const entryChunk = output.find((chunk) => chunk.isEntry);
      const runtime = output.find(
        (chunk) => chunk.modules?.[resolve('src/byrdit/cesiumRuntime.js')],
      );
      assert.ok(
        runtime && entryChunk.dynamicImports.includes(runtime.fileName),
      );
      const previous = globalThis.Cesium;
      const sentinel = { sentinel: feature };
      globalThis.Cesium = sentinel;
      try {
        const url = `data:text/javascript;base64,${Buffer.from(runtime.code).toString('base64')}#${feature}`;
        assert.equal((await import(url)).default, sentinel);
      } finally {
        if (previous === undefined) delete globalThis.Cesium;
        else globalThis.Cesium = previous;
      }
    } finally {
      await bundle.close();
    }
  });
}
