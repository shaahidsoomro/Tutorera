// jest.config.js
/** @type {import('jest').Config} */

const transform = { "^.+\\.tsx?$": ["ts-jest", { tsconfig: "<rootDir>/tsconfig.jest.json" }] };

// Pure unit-test files: no Mongoose, no mongodb-memory-server needed.
// Naming convention: *.unit.test.ts  OR  files explicitly listed here.
const UNIT_TEST_PATTERN = [
  "<rootDir>/src/tests/verification-atomicity.test.ts",
  "<rootDir>/src/tests/scheduleOccurrences.test.ts",
  "<rootDir>/src/tests/postalResults.unit.test.ts",
  "<rootDir>/src/tests/externalValidation.controller.unit.test.ts",
  "<rootDir>/src/tests/postalLookup.controller.unit.test.ts",
  // Human Approval Workflow — all DB calls are mocked
  "<rootDir>/src/tests/adminApproval.test.ts",
  // Public stats police-verified count (models mocked)
  "<rootDir>/src/tests/publicStatsPolice.test.ts",
  // Guardian booking chat access (models mocked)
  "<rootDir>/src/tests/chatGuardianBooking.test.ts",
  // Admin UI permission map parity (reads the frontend file; no DB)
  "<rootDir>/src/tests/frontendRbacParity.test.ts",
  // Payment totals aggregate (Booking model mocked)
  "<rootDir>/src/tests/paymentSummary.test.ts",
  // Infrastructure Probe — all external deps are mocked
  "<rootDir>/src/tests/infrastructureProbe.test.ts",
  // Error reporting seam + Sentry PII scrubbing — pure functions
  "<rootDir>/src/tests/errorReporting.unit.test.ts",
];

module.exports = {
  projects: [
    {
      displayName: "unit",
      preset: "ts-jest",
      testEnvironment: "node",
      testMatch: UNIT_TEST_PATTERN,
      transform,
      testTimeout: 30000,
    },
    {
      displayName: "integration",
      preset: "ts-jest",
      testEnvironment: "node",
      testMatch: ["<rootDir>/src/tests/**/*.test.ts"],
      testPathIgnorePatterns: UNIT_TEST_PATTERN,
      setupFilesAfterEnv: ["<rootDir>/src/tests/setup.ts"],
      transform,
      // Transactions against the in-memory replica set take longer than plain queries.
      testTimeout: 120000,
    },
  ],
};
