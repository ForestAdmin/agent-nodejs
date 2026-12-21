/* eslint-disable import/no-relative-packages */
import jestConfig from '../../jest.config';

const { MONGOOSE_MAJOR } = process.env;

export default {
  ...jestConfig,
  collectCoverageFrom: ['<rootDir>/src/**/*.ts'],
  testMatch: ['<rootDir>/test/**/*.test.ts'],
  moduleNameMapper: MONGOOSE_MAJOR ? { '^mongoose$': `mongoose${MONGOOSE_MAJOR}` } : {},
};
