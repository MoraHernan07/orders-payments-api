/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/tests'],
  setupFiles: ['<rootDir>/tests/env.ts'],
  globalSetup: '<rootDir>/tests/global-setup.ts',
  collectCoverageFrom: ['src/**/*.ts', '!src/server.ts', '!src/db/migrate.ts'],
};
