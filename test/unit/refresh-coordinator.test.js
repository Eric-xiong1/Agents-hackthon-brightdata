const { test } = require("node:test");
const assert = require("node:assert/strict");

const { createRefreshCoordinator } = require("../../lib/refresh-coordinator");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("does not overlap collections and retains only the latest queued position", async () => {
  let now = 0;
  const runs = [];
  const first = deferred();
  const coordinator = createRefreshCoordinator({
    intervalMs: 60_000,
    now: () => now,
    collect: request => {
      runs.push(request);
      return first.promise;
    },
  });

  assert.equal(coordinator.submit("u", { latitude: 1, longitude: 1 }, { force: true }).state, "started");
  assert.equal(coordinator.submit("u", { latitude: 2, longitude: 2 }).state, "queued_latest");
  assert.equal(coordinator.submit("u", { latitude: 3, longitude: 3 }).state, "queued_latest");
  assert.equal(runs.length, 1);

  first.resolve({ places: [], quality: { place_count: 0 } });
  await coordinator.waitForIdle("u");

  assert.equal(coordinator.status("u").pending_position.latitude, 3);
  assert.equal(coordinator.status("u").in_flight, false);
});

test("starts a new collection after the 60 second interval", async () => {
  let now = 0;
  const runs = [];
  const coordinator = createRefreshCoordinator({
    intervalMs: 60_000,
    now: () => now,
    collect: async request => {
      runs.push(request);
      return { places: [], quality: { place_count: 0 } };
    },
  });

  coordinator.submit("u", { latitude: 1, longitude: 1 }, { force: true });
  await coordinator.waitForIdle("u");
  assert.equal(coordinator.submit("u", { latitude: 2, longitude: 2 }).state, "throttled");

  now = 60_000;
  assert.equal(coordinator.submit("u", { latitude: 2, longitude: 2 }).state, "started");
  await coordinator.waitForIdle("u");

  assert.equal(runs.length, 2);
  assert.equal(runs[1].latitude, 2);
});

test("publishes successful snapshots atomically and records failures", async () => {
  const published = [];
  let fail = false;
  const coordinator = createRefreshCoordinator({
    collect: async request => {
      if (fail) throw new Error("Authorization: Bearer should-not-leak");
      return { places: [{ place_id: "p1" }], quality: { place_count: 1 } };
    },
    publish: (uid, result, request) => published.push({ uid, result, request }),
  });

  coordinator.submit("alice", { latitude: 1, longitude: 2 }, { force: true });
  await coordinator.waitForIdle("alice");
  assert.equal(published.length, 1);
  assert.equal(published[0].result.places[0].place_id, "p1");

  fail = true;
  coordinator.submit("bob", { latitude: 3, longitude: 4 }, { force: true });
  await coordinator.waitForIdle("bob");
  assert.equal(published.length, 1);
  assert.equal(coordinator.status("bob").state, "degraded");
  assert.ok(!coordinator.status("bob").last_error.includes("should-not-leak"));
});

test("publishes progressive snapshots while keeping the collection in flight", async () => {
  const published = [];
  let releaseFinal;
  const finalGate = new Promise(resolve => { releaseFinal = resolve; });
  const coordinator = createRefreshCoordinator({
    collect: async (request, uid, progress) => {
      progress({ places: [{ place_id: "broad" }], partial: true });
      return finalGate;
    },
    publish: (uid, result) => published.push({ uid, result }),
  });

  coordinator.submit("progress-user", { latitude: 1, longitude: 2 }, { force: true });
  await Promise.resolve();

  assert.equal(published.length, 1);
  assert.equal(published[0].result.partial, true);
  assert.equal(coordinator.status("progress-user").in_flight, true);

  releaseFinal({ places: [{ place_id: "final" }], partial: false });
  await coordinator.waitForIdle("progress-user");
  assert.equal(published.length, 2);
  assert.equal(published[1].result.partial, false);
});

test("close stops accepting new work", async () => {
  const coordinator = createRefreshCoordinator({
    collect: async () => ({ places: [], quality: {} }),
  });

  await coordinator.close();

  assert.equal(coordinator.submit("u", { latitude: 1, longitude: 1 }).state, "closed");
});
