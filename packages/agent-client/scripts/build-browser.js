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

if (require.main === module) build(browserBuildOptions).catch(() => process.exit(1));

module.exports = { browserBuildOptions };
