module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  transform: {
    // Some deps pulled in by @stellar/stellar-sdk (uint8array-extras, @noble/*,
    // smol-toml, eventsource) publish untranspiled ESM (`export`/`import`) in
    // their .js. Jest ignores node_modules by default (see
    // transformIgnorePatterns below); down-level just those files with an
    // isolated, no-type-check transpile so they load under CommonJS.
    '.+/node_modules/.+\\.js$': ['ts-jest', { isolatedModules: true }],
    '^.+\\.(t|j)s$': ['ts-jest', { isolatedModules: true }],
  },
  transformIgnorePatterns: [
    // Keep ignoring node_modules EXCEPT ESM-only dependency chains used by
    // Stellar, otplib, BullMQ, and sanitize-html, which must be transpiled for Jest.
    '/node_modules/(?!(@nestjs/bullmq|@nestjs/bull-shared|@stellar|@otplib|@noble|@scure|@exodus|bullmq|stellar-base|uint8array-extras|smol-toml|eventsource|htmlparser2|dom-serializer|domhandler|domutils|domelementtype|entities)/)',
    '\\.pnp\\.[^\\/]+$',
  ],
  moduleNameMapper: {
    // Resolve absolute "src/..." imports (tsconfig baseUrl) under rootDir.
    '^src/(.*)$': '<rootDir>/$1',
  },
  collectCoverageFrom: [
    '**/*.(t|j)s',
  ],
  coverageDirectory: '../coverage',
  // Floors set just below the measured baseline so coverage cannot silently
  // drop; raise them as tests are added. Directory keys resolve from the repo
  // root (where `npm run test:cov` runs) and are checked on their own, so
  // their files are left out of the global numbers.
  coverageThreshold: {
    global: { statements: 39, branches: 37, functions: 36, lines: 39 },
    './src/core/auth/': { statements: 33, branches: 20, functions: 26, lines: 32 },
    './src/payments/': { statements: 88, branches: 69, functions: 90, lines: 88 },
    './src/blockchain/': { statements: 22, branches: 23, functions: 19, lines: 21 },
  },
  testEnvironment: 'node',
};
