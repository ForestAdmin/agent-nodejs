const { build } = require('esbuild');
const path = require('path');

const browserBuildOptions = {
  entryPoints: [path.join(__dirname, '../src/browser.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2020',
  // superagent stays external so the page's bundler picks its browser build. The CommonJS packages
  // are bundled instead: Node ESM cannot read their named exports, and inflected reads `global`,
  // which no browser defines and not every bundler polyfills.
  external: ['superagent'],
  define: { global: 'globalThis' },
  outfile: path.join(__dirname, '../dist/browser.mjs'),
};

// A browser bundler that requires the entry gets this one: tsc's CommonJS output reads `global`.
const browserCjsBuildOptions = {
  ...browserBuildOptions,
  format: 'cjs',
  outfile: path.join(__dirname, '../dist/browser.cjs'),
};

if (require.main === module) {
  Promise.all([build(browserBuildOptions), build(browserCjsBuildOptions)]).catch(error => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { browserBuildOptions, browserCjsBuildOptions };
