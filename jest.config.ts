import type { Config } from '@jest/types';

import path from 'path';

const ESM_LOADING_DEPENDENCIES =
  '(?:htmlparser2|domhandler|domutils|dom-serializer|domelementtype|entities|@jitl/quickjs-wasmfile-release-sync)';
const ESM_TRANSFORMER = path.join(__dirname, 'jest.esm-transformer.js');

const config: Config.InitialOptions = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  collectCoverageFrom: [
    '<rootDir>/packages/*/src/**/*.ts',
    '!<rootDir>/packages/_example/src/**/*.ts',
    '!<rootDir>/packages/datasource-customizer/src/decorators/search/generated-parser/*.ts',
  ],
  testMatch: ['<rootDir>/packages/*/test/**/*.test.ts'],
  setupFilesAfterEnv: ['jest-extended/all'],
  transform: {
    [`/node_modules/${ESM_LOADING_DEPENDENCIES}/.+\\.js$`]: ESM_TRANSFORMER,
  },
  transformIgnorePatterns: [`/node_modules/(?!(?:.*/node_modules/)?${ESM_LOADING_DEPENDENCIES}/)`],
};
export default config;
