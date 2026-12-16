const { build, context } = require('esbuild');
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

async function buildBrowserBundles({ watch }) {
  const allOptions = [browserBuildOptions, browserCjsBuildOptions];

  if (!watch) return Promise.all(allOptions.map(options => build(options)));

  const contexts = await Promise.all(allOptions.map(options => context(options)));

  return Promise.all(contexts.map(watched => watched.watch()));
}

if (require.main === module) {
  buildBrowserBundles({ watch: process.argv.includes('--watch') }).catch(error => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { browserBuildOptions, browserCjsBuildOptions };
