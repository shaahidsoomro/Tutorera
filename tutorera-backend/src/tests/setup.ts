// src/tests/setup.ts
// CI validation marker: current dependency graph and replica-set harness.
import { afterAll, afterEach, beforeAll, jest } from "@jest/globals";
import dns from "node:dns";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import mongoose from "mongoose";
import os from "node:os";

// Ensure DNS resolution works for mongod binary downloads and Atlas connections.
try {
  dns.setServers(["8.8.8.8", "1.1.1.1"]);
} catch {
  // ignore if custom DNS cannot be set
}

// Ensure critical test environment variables are always defined across all test suites
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret-key-at-least-32-chars-long";
process.env.JWT_EXPIRE = process.env.JWT_EXPIRE || "7d";
process.env.NODE_ENV = "test";

// Jest ignores `testTimeout` inside `projects`, so the integration timeout set in
// jest.config.js never applied and every test ran with the 5s default. Hashing
// passwords and transactions against the in-memory replica set routinely exceed
// that on slower machines. Individual suites may still call jest.setTimeout.
jest.setTimeout(120000);

// acceptBid() uses a real MongoDB session/transaction (session.withTransaction),
// and transactions only work against a replica set — a single standalone
// in-memory MongoDB instance will reject them. MongoMemoryReplSet spins up a
// real (single-node) replica set in memory so transactional code under test
// behaves exactly like it does against Atlas in production.
let replSet: MongoMemoryReplSet | undefined;
let isolatedTestDb: mongoose.mongo.Db | undefined;

beforeAll(async () => {
  // mongodb-memory-server v10 uses MONGOMS_MD5_CHECK; the older
  // MONGOMS_DISABLE_MD5_CHECK flag is ignored and causes every suite to fail
  // before the first test when mirrors serve a different checksum file.
  process.env.MONGOMS_MD5_CHECK = "0";
  process.env.MONGOMS_STARTUP_TIMEOUT = "60000";

  const mongoUri = process.env.MONGO_URI;
  if (mongoUri) {
    // Use the provided MongoDB connection (Atlas or local) with a dedicated test database
    const testUri = mongoUri.includes("?")
      ? mongoUri.replace(/\/\?/, "/tutorera_test?")
      : mongoUri.endsWith("/")
        ? `${mongoUri}tutorera_test`
        : `${mongoUri}/tutorera_test`;
    await mongoose.connect(testUri, { runtimeAdapters: { os } } as mongoose.ConnectOptions);
    isolatedTestDb = mongoose.connection.db;
    console.log("DEBUG: Connected to", mongoose.connection.host, "db=", mongoose.connection.db?.databaseName);
  } else {
    replSet = await MongoMemoryReplSet.create({
      binary: { version: "6.0.24" },
      replSet: { count: 1 },
      instanceOpts: [{ launchTimeout: 60000 }],
    });
    const uri = replSet.getUri();
    // Driver >=7.6 loads `os` via dynamic import(), which fails inside Jest's vm sandbox and
    // yields empty client metadata (handshake rejected). Supply it explicitly.
    await mongoose.connect(uri, { runtimeAdapters: { os } } as mongoose.ConnectOptions);
    isolatedTestDb = mongoose.connection.db;
  }

  // Mongoose builds collections and indexes in the background after connecting. A transaction
  // snapshot taken while that is still in flight can predate the catalog change, so reads and
  // updateMany calls inside the transaction silently match nothing (seen as intermittent
  // 0-row results in transactional tests under CI load). Wait for every registered model to
  // finish initialising before any test body runs.
  await Promise.all(Object.values(mongoose.models).map(model =>
    typeof model.init === "function" ? Promise.resolve(model.init()).catch(() => undefined) : undefined));
}, 120000);

afterEach(async () => {
  // Reset all collections between tests so one test's data never leaks into
  // another — each test should be able to run in isolation, in any order.
  // Refuse destructive cleanup if application code replaced the connection.
  const allowedHosts = ["127.0.0.1", "localhost", "::1"];
  const isAtlas = !!process.env.MONGO_URI;
  if (!isolatedTestDb || mongoose.connection.db !== isolatedTestDb) {
    throw new Error("Refusing test cleanup outside the isolated MongoDB instance");
  }
  if (!isAtlas && !allowedHosts.includes(mongoose.connection.host)) {
    throw new Error("Refusing test cleanup outside the isolated MongoDB instance");
  }
  const collections = mongoose.connection.collections;
  for (const key of Object.keys(collections)) {
    await collections[key].deleteMany({});
  }
});

afterAll(async () => {
  await mongoose.disconnect();
  if (replSet) {
    await replSet.stop();
  }
});
