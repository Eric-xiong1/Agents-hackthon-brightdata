const { afterEach, test } = require("node:test");
const assert = require("node:assert/strict");

const Moss = require("../../adapters/moss");

afterEach(async () => {
  await Moss.close();
  Moss.init({ env: {} });
});

test("without credentials, memory remains available in-process and hydrates stable preferences", async () => {
  const uid = "memory-only-user";
  Moss.init({ env: {} });

  await Moss.remember(uid, "pref-1", "User likes quiet places", {
    type: "preference",
    patch: { crowd_preference: "quiet", current_state: "tired" },
  });
  const recalled = await Moss.recall(uid, "quiet");
  const hydrated = await Moss.hydrateProfile(uid);

  assert.equal(Moss.mode(), "in-memory");
  assert.equal(Moss.health().configured, false);
  assert.equal(recalled.length, 1);
  assert.equal(recalled[0].id, "pref-1");
  assert.deepEqual(hydrated.patch, { crowd_preference: "quiet" });
  assert.deepEqual(hydrated.restored_from, ["pref-1"]);
});

test("one SessionIndex is reused and writes use addDocs with upsert", async () => {
  const calls = { session: [], load: [], add: [], query: [], push: 0, close: 0 };
  const fakeSession = {
    loadIndex: async name => { calls.load.push(name); throw new Error("index not found"); },
    addDocs: async (docs, options) => { calls.add.push({ docs, options }); return { added: 1, updated: 0 }; },
    query: async (query, options) => {
      calls.query.push({ query, options });
      return { docs: [{ id: "pref-1", text: "quiet", score: 0.91, metadata: { type: "preference" } }] };
    },
    pushIndex: async () => { calls.push += 1; return { indexName: "x" }; },
    close: async () => { calls.close += 1; },
  };
  const fakeClient = {
    session: async (name, model) => { calls.session.push({ name, model }); return fakeSession; },
    deleteIndex: async () => {},
    close: async () => {},
  };
  Moss.init({
    env: {
      MOSS_PROJECT_ID: "pid",
      MOSS_PROJECT_KEY: "pkey",
      MOSS_MODEL: "moss-minilm",
      MOSS_QUERY_ALPHA: "0.55",
      MOSS_PUSH_ON_TRIP_END: "false",
    },
    clientFactory: async () => fakeClient,
  });

  assert.equal(Moss.health().configured, true);
  await Moss.remember("session-user", "pref-1", "quiet", {
    type: "preference",
    patch: { crowd_preference: "quiet" },
  });
  await Moss.remember("session-user", "pref-2", "art", {
    type: "preference",
    patch: { interests: ["art"] },
  });
  await Moss.flush("session-user");
  const hits = await Moss.recall("session-user", "quiet art", { topK: 3 });
  await Moss.push("session-user");

  assert.equal(calls.session.length, 1);
  assert.equal(calls.load.length, 1);
  assert.equal(calls.add.length, 2);
  assert.deepEqual(calls.add[0].options, { upsert: true });
  assert.equal(calls.query[0].options.topK, 3);
  assert.equal(calls.query[0].options.alpha, 0.55);
  assert.equal(calls.push, 1);
  assert.equal(hits[0].id, "pref-1");
  assert.equal(Moss.mode(), "live");
  assert.equal(Object.hasOwn(fakeClient, "createIndex"), false);
});

test("an existing cloud SessionIndex is loaded and its documents hydrate the mirror", async () => {
  const fakeSession = {
    loadIndex: async () => 1,
    getDocs: async () => [{
      id: "cloud-pref",
      text: "User prefers quiet places",
      metadata: { type: "preference", at: "2026-01-01T00:00:00.000Z" },
      payload: JSON.stringify({ crowd_preference: "quiet" }),
    }],
    close: async () => {},
  };
  Moss.init({
    env: {
      MOSS_PROJECT_ID: "pid",
      MOSS_PROJECT_KEY: "pkey",
      MOSS_PUSH_ON_TRIP_END: "false",
    },
    clientFactory: async () => ({
      session: async () => fakeSession,
      close: async () => {},
    }),
  });

  const hydrated = await Moss.hydrateProfile("returning-user");

  assert.deepEqual(hydrated.patch, { crowd_preference: "quiet" });
  assert.deepEqual(hydrated.restored_from, ["cloud-pref"]);
  assert.equal(Moss.allDocs("returning-user")[0].id, "cloud-pref");
});

test("a Moss session failure degrades to the in-memory mirror", async t => {
  t.mock.method(console, "warn", () => {});
  Moss.init({
    env: { MOSS_PROJECT_ID: "pid", MOSS_PROJECT_KEY: "pkey" },
    clientFactory: async () => ({
      session: async () => { throw new Error("credential rejected"); },
      close: async () => {},
    }),
  });

  await Moss.remember("degraded-user", "pref-1", "avoid crowds", {
    type: "preference",
    patch: { crowd_preference: "quiet" },
  });
  const hits = await Moss.recall("degraded-user", "crowds");

  assert.equal(Moss.mode(), "degraded");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, "pref-1");
  assert.equal(Moss.health().last_error, "credential rejected");
});

test("indexName is stable, bounded and never exposes arbitrary raw input", () => {
  const raw = "user@example.com/../../secret";
  const first = Moss.indexName(raw);
  const second = Moss.indexName(raw);

  assert.equal(first, second);
  assert.match(first, /^greedy-trip-[a-zA-Z0-9_-]+$/);
  assert.ok(first.length <= 70);
  assert.ok(!first.includes("@"));
  assert.ok(!first.includes("/"));
});

test("deleteMemory removes the cloud index and local mirror explicitly", async () => {
  const deleted = [];
  const fakeSession = {
    loadIndex: async () => { throw new Error("not found"); },
    addDocs: async () => ({ added: 1, updated: 0 }),
    close: async () => {},
  };
  Moss.init({
    env: { MOSS_PROJECT_ID: "pid", MOSS_PROJECT_KEY: "pkey", MOSS_PUSH_ON_TRIP_END: "false" },
    clientFactory: async () => ({
      session: async () => fakeSession,
      deleteIndex: async name => { deleted.push(name); },
      close: async () => {},
    }),
  });
  await Moss.remember("delete-user", "pref", "art", {
    type: "preference",
    patch: { interests: ["art"] },
  });

  await Moss.deleteMemory("delete-user");

  assert.equal(Moss.allDocs("delete-user").length, 0);
  assert.deepEqual(deleted, [Moss.indexName("delete-user")]);
});

test("remember returns before a slow remote addDocs finishes", async () => {
  let release;
  const remoteGate = new Promise(resolve => { release = resolve; });
  const fakeSession = {
    loadIndex: async () => 0,
    addDocs: async () => remoteGate,
    close: async () => {},
  };
  Moss.init({
    env: {
      MOSS_PROJECT_ID: "pid",
      MOSS_PROJECT_KEY: "pkey",
      MOSS_PUSH_ON_TRIP_END: "false",
      MOSS_QUERY_DEADLINE_MS: "50",
    },
    clientFactory: async () => ({
      session: async () => fakeSession,
      close: async () => {},
    }),
  });

  const delayedRelease = setTimeout(() => release({ added: 1 }), 80);
  const started = performance.now();
  const doc = await Moss.remember("latency-user", "m1", "quiet", { type: "preference" });
  const duration = performance.now() - started;
  clearTimeout(delayedRelease);

  assert.equal(doc.id, "m1");
  assert.ok(duration < 30, `remember took ${duration}ms`);
  assert.equal(Moss.health().pending_writes, 1);

  release({ added: 1 });
  await Moss.flush("latency-user");
  assert.equal(Moss.health().pending_writes, 0);
});

test("recall falls back to local memory after its deadline", async () => {
  const fakeSession = {
    loadIndex: async () => 0,
    addDocs: async () => ({}),
    query: async () => new Promise(resolve => {
      setTimeout(() => resolve({ docs: [] }), 120);
    }),
    close: async () => {},
  };
  Moss.init({
    env: {
      MOSS_PROJECT_ID: "pid",
      MOSS_PROJECT_KEY: "pkey",
      MOSS_PUSH_ON_TRIP_END: "false",
      MOSS_QUERY_DEADLINE_MS: "30",
    },
    clientFactory: async () => ({
      session: async () => fakeSession,
      close: async () => {},
    }),
  });
  await Moss.remember("timeout-user", "m1", "quiet", { type: "preference" });

  const started = performance.now();
  const result = await Moss.recall("timeout-user", "quiet");
  const duration = performance.now() - started;

  assert.equal(result.meta.source, "local");
  assert.equal(result.meta.timed_out, true);
  assert.ok(result.meta.duration_ms < 100);
  assert.ok(duration < 100, `recall took ${duration}ms`);
  assert.equal(result[0].id, "m1");
});

test("remote recall merges recent local documents that are still queued", async () => {
  let release;
  const remoteGate = new Promise(resolve => { release = resolve; });
  const fakeSession = {
    loadIndex: async () => 0,
    addDocs: async () => remoteGate,
    query: async () => ({
      docs: [{ id: "cloud", text: "cloud memory", score: 0.8, metadata: {} }],
    }),
    close: async () => {},
  };
  Moss.init({
    env: {
      MOSS_PROJECT_ID: "pid",
      MOSS_PROJECT_KEY: "pkey",
      MOSS_PUSH_ON_TRIP_END: "false",
    },
    clientFactory: async () => ({
      session: async () => fakeSession,
      close: async () => {},
    }),
  });
  const delayedRelease = setTimeout(() => release({}), 80);
  await Moss.remember("merge-user", "local", "new local memory", { type: "preference" });

  const result = await Moss.recall("merge-user", "memory", { topK: 5 });

  assert.equal(result.meta.source, "moss");
  assert.deepEqual(result.map(doc => doc.id), ["cloud", "local"]);
  clearTimeout(delayedRelease);
  release({});
  await Moss.flush("merge-user");
});
