const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const { createApp } = require("../../server");

function place(overrides = {}) {
  return {
    place_id: "touristy",
    name: "Popular Plaza",
    category: ["art"],
    rating: 4.5,
    open_now: true,
    closing_at: null,
    closing_time: "23:00",
    price_level: 0,
    walking_minutes: 5,
    crowd_score: 0.5,
    touristy_score: 0.95,
    seating: true,
    address: null,
    photo: null,
    source_url: null,
    latitude: null,
    longitude: null,
    desc: "Popular public art",
    fetched_at: new Date().toISOString(),
    provenance: "cache",
    ...overrides,
  };
}

function makeBrightData(overrides = {}) {
  let candidates = overrides.candidates || [
    place(),
    place({
      place_id: "quiet",
      name: "Quiet Gallery",
      touristy_score: 0.05,
      walking_minutes: 7,
      desc: "A quiet local gallery",
    }),
  ];
  const calls = { reset: 0, fetch: [], collect: [], refresh: [] };
  const quality = overrides.quality || {
    place_count: candidates.length,
    category_count: 1,
    categories: ["art"],
    radius_meters: 2000,
    within_radius: true,
    meets_target: false,
  };
  return {
    calls,
    reset() { calls.reset += 1; },
    cachedPlaces() { return structuredClone(candidates); },
    async collectNearby(options = {}) {
      calls.collect.push(options);
      if (overrides.collectNearby) return overrides.collectNearby(options);
      return {
        places: structuredClone(candidates),
        quality,
        source: overrides.mode === "live" ? "brightdata" : "cache",
        duration_ms: 5,
        snapshots: [],
      };
    },
    async fetchNearby(options = {}) {
      calls.fetch.push(options);
      if (overrides.fetchError) throw overrides.fetchError;
      return structuredClone(candidates);
    },
    async refreshPlace(id, options = {}) {
      calls.refresh.push({ id, options });
      const current = candidates.find(candidate => candidate.place_id === id);
      if (!current) return null;
      const fresh = {
        ...current,
        open_now: options.simulateClosed ? false : current.open_now,
        fetched_at: new Date().toISOString(),
      };
      candidates = candidates.map(candidate => candidate.place_id === id ? fresh : candidate);
      return structuredClone(fresh);
    },
    mode: () => overrides.mode || "cached",
    health: () => ({
      mode: overrides.mode || "cached",
      collector_configured: false,
      last_success_at: null,
      last_error: overrides.lastError || null,
      place_count: quality.place_count,
      category_count: quality.category_count,
      duration_ms: null,
      snapshots: [],
    }),
    close: async () => {},
  };
}

function makeMoss(overrides = {}) {
  const docs = new Map();
  const calls = {
    resetTrip: [],
    deleteMemory: [],
    hydrate: [],
    remember: [],
    recall: [],
    push: [],
  };
  const list = uid => {
    if (!docs.has(uid)) docs.set(uid, []);
    return docs.get(uid);
  };
  return {
    calls,
    resetTrip(uid) { calls.resetTrip.push(uid); },
    async deleteMemory(uid) { calls.deleteMemory.push(uid); docs.delete(uid); },
    async hydrateProfile(uid) {
      calls.hydrate.push(uid);
      return overrides.hydrated || { patch: {}, restored_from: [] };
    },
    async remember(uid, id, text, metadata) {
      calls.remember.push({ uid, id, text, metadata });
      const doc = {
        id,
        text,
        metadata,
        payload: metadata.patch ? JSON.stringify(metadata.patch) : undefined,
      };
      list(uid).push(doc);
      return doc;
    },
    async recall(uid, situation) {
      calls.recall.push({ uid, situation });
      const result = [...(overrides.memories || [])];
      result.meta = overrides.recallMeta || {
        source: overrides.mode === "live" ? "moss" : "local",
        timed_out: false,
        duration_ms: 1,
      };
      return result;
    },
    async push(uid) { calls.push.push(uid); return overrides.pushResult || null; },
    allDocs: uid => list(uid),
    mode: () => overrides.mode || "in-memory",
    health: () => ({
      mode: overrides.mode || "in-memory",
      sessions: 0,
      pending_writes: 0,
      failed_writes: 0,
      query_deadline_ms: 500,
      last_recall: overrides.recallMeta || null,
      last_error: null,
    }),
    close: async () => {},
  };
}

test("start-trip resets only trip state, hydrates long-term preferences and forwards location options", async () => {
  const brightdata = makeBrightData();
  const moss = makeMoss({
    hydrated: {
      patch: { crowd_preference: "quiet", current_state: "tired", is_admin: true },
      restored_from: ["pref-quiet"],
    },
  });
  const app = createApp({ brightdata, moss });

  const response = await request(app).post("/api/start-trip").send({
    user_id: "alice",
    location: "Union Square",
    query: "art",
    radius: 900,
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.profile.user_id, "alice");
  assert.equal(response.body.profile.crowd_preference, "quiet");
  assert.equal(response.body.profile.current_state, "exploring");
  assert.equal(response.body.profile.is_admin, undefined);
  assert.deepEqual(response.body.restored_preferences, { crowd_preference: "quiet" });
  assert.deepEqual(response.body.restored_from, ["pref-quiet"]);
  assert.deepEqual(moss.calls.resetTrip, ["alice"]);
  assert.deepEqual(moss.calls.deleteMemory, []);
  assert.deepEqual(brightdata.calls.fetch[0], {
    location: "Union Square",
    query: "art",
    radiusMeters: 900,
  });
});

test("start-trip only deletes long-term memory when reset_memory is explicit", async () => {
  const moss = makeMoss();
  const app = createApp({ brightdata: makeBrightData(), moss });

  const response = await request(app).post("/api/start-trip").send({
    user_id: "alice",
    reset_memory: true,
  });

  assert.equal(response.status, 200);
  assert.deepEqual(moss.calls.deleteMemory, ["alice"]);
});

test("an explicitly invalid user_id is rejected instead of silently becoming demo_user", async () => {
  const app = createApp({ brightdata: makeBrightData(), moss: makeMoss() });

  const blank = await request(app).post("/api/start-trip").send({ user_id: " " });
  const tooLong = await request(app).post("/api/interview").send({
    user_id: "x".repeat(65),
    qIndex: 0,
    text: "art",
  });

  assert.equal(blank.status, 400);
  assert.equal(blank.body.error, "invalid_user_id");
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.error, "invalid_user_id");
});

test("interview validates input and stores its structured patch in Moss", async () => {
  const moss = makeMoss();
  const app = createApp({ brightdata: makeBrightData(), moss });

  const invalid = await request(app).post("/api/interview").send({
    user_id: "alice",
    qIndex: 4,
    text: "art",
  });
  const valid = await request(app).post("/api/interview").send({
    user_id: "alice",
    qIndex: 0,
    text: "art and hidden places",
  });

  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error, "invalid_qIndex");
  assert.equal(valid.status, 200);
  assert.deepEqual(valid.body.patch.interests, ["art", "hidden_gem"]);
  assert.equal(moss.calls.remember.length, 1);
  assert.deepEqual(moss.calls.remember[0].metadata.patch.interests, ["art", "hidden_gem"]);
});

test("high-relevance Moss memory is whitelisted, reported and applied to ranking", async () => {
  const moss = makeMoss({
    memories: [{
      id: "avoid-tourists",
      text: "User avoids touristy places",
      score: 0.9,
      payload: JSON.stringify({ touristy_preference: "strongly_avoid", hacked: true }),
      metadata: { type: "preference" },
    }],
  });
  const app = createApp({ brightdata: makeBrightData(), moss });
  await request(app).post("/api/start-trip").send({ user_id: "alice" });

  const response = await request(app).post("/api/recommend").send({ user_id: "alice" });

  assert.equal(response.status, 200);
  assert.equal(response.body.place.place_id, "quiet");
  assert.equal(response.body.appliedMemories.length, 1);
  assert.deepEqual(response.body.appliedMemories[0].applied, {
    touristy_preference: "strongly_avoid",
  });
  assert.equal(response.body.appliedMemories[0].applied.hacked, undefined);
});

test("low-relevance Moss memory is displayed but not applied", async () => {
  const moss = makeMoss({
    memories: [{
      id: "weak",
      text: "Maybe avoid tourists",
      score: 0.1,
      payload: JSON.stringify({ touristy_preference: "strongly_avoid" }),
      metadata: {},
    }],
  });
  const app = createApp({ brightdata: makeBrightData(), moss });
  await request(app).post("/api/start-trip").send({ user_id: "alice" });

  const response = await request(app).post("/api/recommend").send({ user_id: "alice" });

  assert.equal(response.status, 200);
  assert.equal(response.body.place.place_id, "touristy");
  assert.equal(response.body.memories.length, 1);
  assert.deepEqual(response.body.appliedMemories, []);
});

test("rejection feedback updates profile, writes memory and changes the next recommendation", async () => {
  const moss = makeMoss();
  const app = createApp({ brightdata: makeBrightData(), moss });
  await request(app).post("/api/start-trip").send({ user_id: "alice" });
  const first = await request(app).post("/api/recommend").send({ user_id: "alice" });

  const feedback = await request(app).post("/api/feedback").send({
    user_id: "alice",
    place_id: first.body.place.place_id,
    text: "No, that sounds too touristy",
    context: "deciding",
  });
  const second = await request(app).post("/api/recommend").send({ user_id: "alice" });

  assert.equal(feedback.status, 200);
  assert.equal(feedback.body.action, "rejected");
  assert.equal(feedback.body.profile.touristy_preference, "strongly_avoid");
  assert.equal(moss.calls.remember.at(-1).metadata.patch.touristy_preference, "strongly_avoid");
  assert.notEqual(second.body.place.place_id, first.body.place.place_id);
});

test("a refreshed closure is persisted in candidates and the next recommendation changes", async () => {
  const app = createApp({ brightdata: makeBrightData(), moss: makeMoss() });
  await request(app).post("/api/start-trip").send({ user_id: "alice" });
  const first = await request(app).post("/api/recommend").send({ user_id: "alice" });

  const refreshed = await request(app).post("/api/refresh-place").send({
    user_id: "alice",
    place_id: first.body.place.place_id,
    simulate_closed: true,
  });
  const second = await request(app).post("/api/recommend").send({ user_id: "alice" });

  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body.place.open_now, false);
  assert.notEqual(second.body.place.place_id, first.body.place.place_id);
});

test("refresh-place returns 404 for an unknown place", async () => {
  const app = createApp({ brightdata: makeBrightData(), moss: makeMoss() });

  const response = await request(app).post("/api/refresh-place").send({
    user_id: "alice",
    place_id: "missing",
  });

  assert.equal(response.status, 404);
  assert.equal(response.body.error, "place_not_found");
});

test("health exposes provider status without credentials", async () => {
  const app = createApp({
    brightdata: makeBrightData({ mode: "degraded" }),
    moss: makeMoss({ mode: "live" }),
  });

  const response = await request(app).get("/api/health");
  const serialized = JSON.stringify(response.body);

  assert.equal(response.status, 200);
  assert.equal(response.body.brightdata.mode, "degraded");
  assert.equal(response.body.moss.mode, "live");
  assert.ok(!serialized.includes("MOSS_PROJECT_KEY"));
  assert.ok(!serialized.includes("BRIGHTDATA_API_KEY"));
});

test("provider exceptions are handled by the unified JSON 500 response", async t => {
  t.mock.method(console, "error", () => {});
  const app = createApp({
    brightdata: makeBrightData({ fetchError: new Error("upstream failed") }),
    moss: makeMoss(),
  });

  const response = await request(app).post("/api/start-trip").send({ user_id: "alice" });

  assert.equal(response.status, 500);
  assert.deepEqual(response.body, { ok: false, error: "internal_error" });
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("GPS start-trip responds before background Bright Data collection completes", async () => {
  const gate = deferred();
  const brightdata = makeBrightData({ collectNearby: () => gate.promise });
  const app = createApp({ brightdata, moss: makeMoss() });

  const started = performance.now();
  const response = await request(app).post("/api/start-trip").send({
    user_id: "gps-user",
    position: {
      latitude: 37.7749,
      longitude: -122.4194,
      accuracy: 25,
      captured_at: "2026-07-18T20:00:00.000Z",
    },
    radius: 2000,
  });
  const duration = performance.now() - started;

  assert.equal(response.status, 200);
  assert.ok(duration < 300, `start-trip took ${duration}ms`);
  assert.equal(response.body.nearby.refresh_state, "started");
  assert.equal(brightdata.calls.collect.length, 1);
  assert.equal(brightdata.calls.collect[0].latitude, 37.7749);
  assert.equal(brightdata.calls.collect[0].radiusMeters, 2000);

  gate.resolve({
    places: [place({ place_id: "gps-live", provenance: "brightdata" })],
    quality: {
      place_count: 1,
      category_count: 1,
      categories: ["art"],
      radius_meters: 2000,
      within_radius: true,
      meets_target: false,
    },
    source: "brightdata",
    duration_ms: 10,
    snapshots: ["s_1"],
  });
  await app.locals.nearbyCoordinator.waitForIdle("gps-user");
});

test("GPS start-trip recommends cached candidates immediately while live collection continues", async () => {
  const gate = deferred();
  const brightdata = makeBrightData({ collectNearby: () => gate.promise });
  const app = createApp({ brightdata, moss: makeMoss() });

  const started = await request(app).post("/api/start-trip").send({
    user_id: "instant-user",
    position: { latitude: 37.7749, longitude: -122.4194, accuracy: 20 },
    radius: 2000,
  });
  const recommendation = await request(app).post("/api/recommend").send({
    user_id: "instant-user",
  });

  assert.equal(started.body.candidates, 2);
  assert.equal(started.body.nearby.source, "cache");
  assert.equal(started.body.nearby.refresh_state, "started");
  assert.equal(recommendation.body.ok, true);
  assert.equal(recommendation.body.place.provenance, "cache");
  assert.equal(app.locals.nearbyCoordinator.status("instant-user").in_flight, true);

  gate.resolve({
    places: [place({ place_id: "live", provenance: "brightdata" })],
    quality: {
      place_count: 1,
      category_count: 1,
      categories: ["art"],
      radius_meters: 2000,
      within_radius: true,
      meets_target: false,
    },
    source: "brightdata",
    duration_ms: 1,
    snapshots: ["s_live"],
  });
  await app.locals.nearbyCoordinator.waitForIdle("instant-user");
});

test("invalid GPS coordinates return 400 without calling Bright Data", async () => {
  const brightdata = makeBrightData();
  const app = createApp({ brightdata, moss: makeMoss() });

  const response = await request(app).post("/api/start-trip").send({
    user_id: "invalid-gps",
    position: { latitude: 91, longitude: 0, accuracy: 5 },
  });

  assert.equal(response.status, 400);
  assert.equal(response.body.error, "invalid_position");
  assert.equal(brightdata.calls.collect.length, 0);
});

test("location-refresh is throttled inside 60 seconds", async () => {
  const brightdata = makeBrightData();
  const app = createApp({ brightdata, moss: makeMoss() });
  const position = { latitude: 37.7749, longitude: -122.4194, accuracy: 10 };

  await request(app).post("/api/start-trip").send({
    user_id: "throttle-user",
    position,
  });
  await app.locals.nearbyCoordinator.waitForIdle("throttle-user");
  const response = await request(app).post("/api/location-refresh").send({
    user_id: "throttle-user",
    position: { ...position, latitude: 37.775 },
  });

  assert.equal(response.status, 202);
  assert.equal(response.body.refresh_state, "throttled");
  assert.equal(brightdata.calls.collect.length, 1);
});

test("nearby-status publishes a new live candidate version atomically", async () => {
  const brightdata = makeBrightData({ mode: "live" });
  const app = createApp({ brightdata, moss: makeMoss() });

  await request(app).post("/api/start-trip").send({
    user_id: "status-user",
    position: { latitude: 37.7749, longitude: -122.4194, accuracy: 10 },
  });
  await app.locals.nearbyCoordinator.waitForIdle("status-user");
  const response = await request(app).get("/api/nearby-status").query({ user_id: "status-user" });

  assert.equal(response.status, 200);
  assert.equal(response.body.nearby.version, 1);
  assert.equal(response.body.nearby.source, "brightdata");
  assert.equal(response.body.candidates.length, 2);
  assert.equal(response.body.nearby.quality.place_count, 2);
});

test("nearby-status exposes a redacted Bright Data provider error", async () => {
  const app = createApp({
    brightdata: makeBrightData({
      mode: "degraded",
      lastError: "snapshot timed out after 180000ms",
    }),
    moss: makeMoss(),
  });

  const response = await request(app).get("/api/nearby-status").query({
    user_id: "provider-error-user",
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.nearby.last_error, "snapshot timed out after 180000ms");
});

test("location responses round the user's precise GPS without changing provider coordinates", async () => {
  const brightdata = makeBrightData({
    mode: "live",
    candidates: [place({
      place_id: "precise-provider-place",
      latitude: 37.775012345,
      longitude: -122.419512345,
    })],
  });
  const app = createApp({ brightdata, moss: makeMoss() });

  const started = await request(app).post("/api/start-trip").send({
    user_id: "privacy-user",
    position: {
      latitude: 37.774912345,
      longitude: -122.419412345,
      accuracy: 8.4,
      captured_at: "2026-07-18T20:00:00.000Z",
    },
  });
  await app.locals.nearbyCoordinator.waitForIdle("privacy-user");
  const status = await request(app).get("/api/nearby-status").query({ user_id: "privacy-user" });

  assert.equal(started.body.nearby.position.latitude, 37.7749);
  assert.equal(started.body.nearby.position.longitude, -122.4194);
  assert.equal(started.body.nearby.position.accuracy, 8);
  assert.equal(status.body.nearby.position.latitude, 37.7749);
  assert.equal(status.body.nearby.position.longitude, -122.4194);
  assert.equal(status.body.candidates[0].latitude, 37.775012345);
  assert.equal(status.body.candidates[0].longitude, -122.419512345);
});

test("recommend reports live_data_loading when no candidate snapshot is ready", async () => {
  const gate = deferred();
  const brightdata = makeBrightData({
    candidates: [],
    collectNearby: () => gate.promise,
  });
  const app = createApp({ brightdata, moss: makeMoss() });

  await request(app).post("/api/start-trip").send({
    user_id: "loading-user",
    position: { latitude: 37.7749, longitude: -122.4194, accuracy: 10 },
  });
  const response = await request(app).post("/api/recommend").send({ user_id: "loading-user" });

  assert.equal(response.status, 200);
  assert.equal(response.body.ok, false);
  assert.equal(response.body.reason, "live_data_loading");

  gate.resolve({
    places: [],
    quality: {
      place_count: 0,
      category_count: 0,
      categories: [],
      radius_meters: 2000,
      within_radius: false,
      meets_target: false,
    },
    source: "brightdata",
    duration_ms: 1,
    snapshots: [],
  });
  await app.locals.nearbyCoordinator.waitForIdle("loading-user");
});

test("recommend exposes Moss recall timing and source", async () => {
  const moss = makeMoss({
    recallMeta: { source: "local", timed_out: true, duration_ms: 500 },
  });
  const app = createApp({ brightdata: makeBrightData(), moss });
  await request(app).post("/api/start-trip").send({ user_id: "meta-user" });

  const response = await request(app).post("/api/recommend").send({ user_id: "meta-user" });

  assert.deepEqual(response.body.moss_recall, {
    source: "local",
    timed_out: true,
    duration_ms: 500,
  });
});
