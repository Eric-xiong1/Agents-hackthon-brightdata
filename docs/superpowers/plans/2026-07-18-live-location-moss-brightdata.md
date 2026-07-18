# Live Location, Bright Data, and Moss Latency Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Greedy Trip use the browser’s current location, refresh Bright Data nearby-place discovery every 60 seconds without blocking the UI, and keep Moss-backed interactions within explicit latency deadlines.

**Architecture:** Provider-independent nearby-place processing lives in `lib/nearby.js`; per-user throttling and non-overlap live in `lib/refresh-coordinator.js`. The Bright Data adapter owns the official Google Maps async discovery protocol, while the Moss adapter owns its local-first write queue and recall deadline. Express composes those units into background refresh APIs, and a small browser location controller drives GPS and polling.

**Tech Stack:** Node.js 24, CommonJS, Express 4, Node test runner, Supertest, Bright Data Google Scraper REST API, `@brightdata/sdk` compatibility path, `@moss-dev/moss` SessionIndex, browser Geolocation API.

---

This workspace is not a Git repository. Every “checkpoint” below runs the relevant tests and inspects changed files; no commit command is possible unless the user initializes Git later.

### Task 1: Provider-independent nearby-place processing

**Files:**
- Create: `lib/nearby.js`
- Create: `test/unit/nearby.test.js`
- Modify: `lib/place.js`

- [ ] **Step 1: Write failing tests for distance, classification, deduplication, and quality**

Add tests that use the intended API:

```js
const {
  haversineMeters,
  classifyProviderCategory,
  mergeNearbyPlaces,
  summarizeQuality,
  missingCategoryQueries,
} = require("../../lib/nearby");

test("filters outside 2km, deduplicates and reports four categories", () => {
  const center = { latitude: 37.7749, longitude: -122.4194 };
  const rows = [
    raw("a", "Cafe A", "Coffee shop", 37.7750, -122.4195),
    raw("a", "Cafe A duplicate", "Coffee shop", 37.7750, -122.4195),
    raw("b", "Gallery", "Art gallery", 37.7760, -122.4180),
    raw("c", "Landmark", "Tourist attraction", 37.7770, -122.4170),
    raw("d", "Tech", "Science museum", 37.7780, -122.4160),
    raw("far", "Too Far", "Coffee shop", 37.90, -122.40),
  ];
  const places = mergeNearbyPlaces([], rows, center, 2000);
  const quality = summarizeQuality(places, 2000);
  assert.deepEqual(places.map(p => p.place_id), ["a", "b", "c", "d"]);
  assert.equal(quality.category_count, 4);
  assert.equal(quality.within_radius, true);
  assert.ok(places.every(p => p.distance_meters <= 2000));
});

test("requests only categories absent from the current snapshot", () => {
  assert.deepEqual(
    missingCategoryQueries([{ category: ["food"] }, { category: ["art"] }]),
    ["landmark", "hidden_gem", "tech"],
  );
});
```

- [ ] **Step 2: Run the tests and verify RED**

Run:

```powershell
node --test test/unit/nearby.test.js
```

Expected: FAIL because `lib/nearby.js` does not exist.

- [ ] **Step 3: Implement the minimal nearby API**

`lib/nearby.js` must export:

```js
module.exports = {
  BUSINESS_CATEGORIES,
  CATEGORY_QUERIES,
  haversineMeters,
  classifyProviderCategory,
  mergeNearbyPlaces,
  summarizeQuality,
  missingCategoryQueries,
};
```

Rules:

- `haversineMeters(a, b)` returns a rounded finite distance.
- Provider category strings map deterministically into the five existing business categories.
- `mergeNearbyPlaces(existing, rawRows, center, radiusMeters)` normalizes through `normalizePlace`, computes distance and estimated walking minutes, filters outside the radius, and deduplicates by `place_id` or normalized name/address/coordinates.
- `summarizeQuality()` returns `place_count`, `category_count`, `categories`, `radius_meters`, `within_radius`, and `meets_target`.
- `missingCategoryQueries()` returns only absent categories in stable order.

Extend `normalizePlace()` so a provider category string can be mapped before filtering, and preserve `distance_meters` plus `walking_time_estimated`.

- [ ] **Step 4: Run the unit tests and verify GREEN**

Run:

```powershell
node --test test/unit/nearby.test.js test/unit/place.test.js
```

Expected: all tests PASS.

### Task 2: Per-user 60-second refresh coordinator

**Files:**
- Create: `lib/refresh-coordinator.js`
- Create: `test/unit/refresh-coordinator.test.js`

- [ ] **Step 1: Write failing behavioral tests**

Use an injected clock and deferred collection:

```js
test("does not overlap and retains only the latest queued position", async () => {
  let now = 0;
  const runs = [];
  const gates = [];
  const coordinator = createRefreshCoordinator({
    intervalMs: 60_000,
    now: () => now,
    collect: request => {
      runs.push(request);
      return new Promise(resolve => gates.push(resolve));
    },
  });

  assert.equal(coordinator.submit("u", { latitude: 1, longitude: 1 }, { force: true }).state, "started");
  assert.equal(coordinator.submit("u", { latitude: 2, longitude: 2 }).state, "queued_latest");
  assert.equal(coordinator.submit("u", { latitude: 3, longitude: 3 }).state, "queued_latest");
  assert.equal(runs.length, 1);

  gates[0]({ places: [], quality: {} });
  await coordinator.waitForIdle("u");
  assert.equal(coordinator.status("u").pending_position.latitude, 3);
});

test("starts a new collection after 60 seconds", async () => {
  let now = 0;
  const runs = [];
  const coordinator = createRefreshCoordinator({
    intervalMs: 60_000,
    now: () => now,
    collect: async request => { runs.push(request); return { places: [], quality: {} }; },
  });
  coordinator.submit("u", { latitude: 1, longitude: 1 }, { force: true });
  await coordinator.waitForIdle("u");
  now = 60_000;
  coordinator.submit("u", { latitude: 2, longitude: 2 });
  await coordinator.waitForIdle("u");
  assert.equal(runs.length, 2);
});
```

- [ ] **Step 2: Run and verify RED**

```powershell
node --test test/unit/refresh-coordinator.test.js
```

Expected: FAIL because the module is missing.

- [ ] **Step 3: Implement the coordinator**

Export:

```js
function createRefreshCoordinator({
  collect,
  publish = () => {},
  intervalMs = 60_000,
  now = Date.now,
}) { /* state map, submit, status, waitForIdle, close */ }

module.exports = { createRefreshCoordinator };
```

Required invariants:

- One `in_flight` Promise per user.
- New requests during a run replace `pending_position`.
- Requests before the interval return `throttled` or `queued_latest`.
- Results publish atomically through `publish(uid, result, request)`.
- Errors are stored as redacted messages and do not erase the previous successful snapshot.
- `close()` stops accepting work and waits for active jobs.

- [ ] **Step 4: Run and verify GREEN**

```powershell
node --test test/unit/refresh-coordinator.test.js
```

Expected: all tests PASS.

### Task 3: Bright Data Google Maps asynchronous discovery

**Files:**
- Modify: `adapters/brightdata.js`
- Modify: `test/adapters/brightdata.test.js`
- Modify: `test/live/providers.test.js`

- [ ] **Step 1: Replace collector-only expectations with failing discovery tests**

Inject `fetchImpl` and assert the official protocol:

```js
test("location discovery triggers, polls and downloads Google Maps records", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("/trigger?")) return json({ snapshot_id: "s_1" });
    if (String(url).includes("/progress/s_1")) return json({ status: "ready" });
    return json([{
      place_id: "p1",
      name: "Live Cafe",
      category: "Coffee shop",
      latitude: 37.775,
      longitude: -122.419,
      rating: 4.7,
      url: "https://www.google.com/maps/place/p1",
    }]);
  };
  BrightData.init({
    env: { BRIGHTDATA_API_KEY: "secret", BRIGHTDATA_POLL_INTERVAL_MS: "1" },
    fetchImpl,
  });
  const result = await BrightData.collectNearby({
    latitude: 37.7749,
    longitude: -122.4194,
    radiusMeters: 2000,
  });
  assert.match(calls[0].url, /discover_by=location/);
  assert.equal(result.places[0].provenance, "brightdata");
  assert.equal(result.places[0].category[0], "food");
});
```

Add tests for:

- invalid coordinates never call fetch;
- missing API key returns a clearly cached result;
- insufficient first-pass results trigger only missing-category queries;
- authorization errors are redacted;
- live health reports place count, category count, duration, snapshot ID status, and last success.

- [ ] **Step 2: Run adapter tests and verify RED**

```powershell
node --test test/adapters/brightdata.test.js
```

Expected: FAIL because `collectNearby()` and `fetchImpl` injection are absent.

- [ ] **Step 3: Implement the official async workflow**

Configuration:

```js
cfg = {
  apiKey,
  datasetId: env.BRIGHTDATA_GOOGLE_MAPS_DATASET_ID || "gd_m8ebnr0q2qlklc02fz",
  country: (env.BRIGHTDATA_COUNTRY || "us").toUpperCase(),
  pollIntervalMs: positive(env.BRIGHTDATA_POLL_INTERVAL_MS, 5000),
  discoveryTimeoutMs: positive(env.BRIGHTDATA_DISCOVERY_TIMEOUT_MS, 180000),
  radiusMeters: positive(env.BRIGHTDATA_RADIUS_METERS, 2000),
};
```

Implement:

```js
async function triggerLocationDiscovery(position, keywords) {}
async function waitForSnapshot(snapshotId) {}
async function downloadSnapshot(snapshotId) {}
async function collectNearby(options) {}
function cachedPlaces() {}
```

Use:

- `POST /datasets/v3/trigger?...&type=discover_new&discover_by=location`
- `GET /datasets/v3/progress/{snapshotId}`
- `GET /datasets/v3/snapshot/{snapshotId}?format=json`

The first trigger contains the broad keyword. If quality is insufficient, a second trigger contains only missing-category keywords. Process every record through `mergeNearbyPlaces()`.

Keep the existing Scraper Studio mapper and `refreshPlace()` as a compatibility path when `BRIGHTDATA_COLLECTOR_ID` exists.

- [ ] **Step 4: Run and verify GREEN**

```powershell
node --test test/adapters/brightdata.test.js test/unit/nearby.test.js
```

Expected: all tests PASS.

### Task 4: Moss local-first writes and a 500ms recall deadline

**Files:**
- Modify: `adapters/moss.js`
- Modify: `test/adapters/moss.test.js`

- [ ] **Step 1: Write failing latency and queue tests**

```js
test("remember returns before a slow remote addDocs finishes", async () => {
  let release;
  const remoteGate = new Promise(resolve => { release = resolve; });
  const fakeSession = {
    loadIndex: async () => 0,
    addDocs: async () => remoteGate,
    close: async () => {},
  };
  initMoss(fakeSession, { MOSS_QUERY_DEADLINE_MS: "50" });
  const started = performance.now();
  const doc = await Moss.remember("u", "m1", "quiet", { type: "preference" });
  assert.equal(doc.id, "m1");
  assert.ok(performance.now() - started < 30);
  assert.equal(Moss.health().pending_writes, 1);
  release({ added: 1 });
  await Moss.flush("u");
  assert.equal(Moss.health().pending_writes, 0);
});

test("recall falls back to local memory after its deadline", async () => {
  const fakeSession = {
    loadIndex: async () => 0,
    addDocs: async () => ({}),
    query: async () => new Promise(() => {}),
    close: async () => {},
  };
  initMoss(fakeSession, { MOSS_QUERY_DEADLINE_MS: "30" });
  await Moss.remember("u", "m1", "quiet", { type: "preference" });
  const result = await Moss.recall("u", "quiet");
  assert.equal(result.meta.source, "local");
  assert.equal(result.meta.timed_out, true);
  assert.ok(result.meta.duration_ms < 100);
  assert.equal(result.docs[0].id, "m1");
});
```

- [ ] **Step 2: Run and verify RED**

```powershell
node --test test/adapters/moss.test.js
```

Expected: FAIL because writes still block and recall has no metadata/deadline.

- [ ] **Step 3: Implement local-first queuing**

Changes:

- Mirror update remains synchronous.
- `remember()` enqueues `getSession()` plus `addDocs()` and returns the document immediately.
- Per-user Promise chains preserve write order.
- `flush(uid)` waits for one user; `close()` flushes all users.
- Pending and failed counts appear in `health()`.
- Limited retry count is two retries with bounded backoff.

Recall returns:

```js
{
  docs: [{ id, text, score, metadata, payload }],
  meta: { source: "moss" | "local", duration_ms, timed_out }
}
```

Merge remote hits with local mirror documents by ID so recent unsynced writes remain visible.

- [ ] **Step 4: Update existing call sites in tests and verify GREEN**

```powershell
node --test test/adapters/moss.test.js
```

Expected: all tests PASS and no unhandled rejection.

### Task 5: Express background refresh APIs and latency metadata

**Files:**
- Modify: `server.js`
- Modify: `test/api/server.test.js`
- Modify: `test/api/offline-smoke.test.js`

- [ ] **Step 1: Write failing API tests**

Add tests for:

```js
test("start-trip accepts GPS and responds before background collection completes", async () => {
  const gate = deferred();
  const brightdata = makeBrightData({ collectNearby: () => gate.promise });
  const started = performance.now();
  const response = await request(createApp({ brightdata, moss: makeMoss() }))
    .post("/api/start-trip")
    .send({
      user_id: "alice",
      position: { latitude: 37.7749, longitude: -122.4194, accuracy: 25 },
      radius: 2000,
    });
  assert.equal(response.status, 200);
  assert.ok(performance.now() - started < 300);
  assert.equal(response.body.nearby.refresh_state, "started");
});
```

Also test:

- invalid latitude/longitude returns 400 and does not collect;
- `POST /api/location-refresh` is throttled inside 60 seconds;
- `GET /api/nearby-status` publishes a new candidate version after collection;
- recommend returns `live_data_loading` when no candidate snapshot is ready;
- interview/feedback do not wait for Moss remote writes;
- recommendation returns `moss_recall` metadata;
- health remains secret-free.

- [ ] **Step 2: Run and verify RED**

```powershell
node --test test/api/server.test.js
```

Expected: FAIL because the new payload and routes do not exist.

- [ ] **Step 3: Integrate the coordinator**

`createApp()` creates or accepts a refresh coordinator. Session state gains:

```js
nearby: {
  version: 0,
  refresh_state: "idle",
  position: null,
  quality: null,
  source: "none",
  last_success_at: null,
}
```

On publish:

- replace `s.candidates`;
- increment `version`;
- update quality/source/duration;
- never merge cached records into live counts.

`start-trip` starts Moss hydration and Bright Data refresh without awaiting discovery. `recommend` uses the best published snapshot and returns `live_data_loading` when appropriate.

Add `app.locals.closeProviders()` so boot shutdown can close the coordinator before provider clients.

- [ ] **Step 4: Run and verify GREEN**

```powershell
node --test test/api/server.test.js test/api/offline-smoke.test.js
```

Expected: all tests PASS.

### Task 6: Browser GPS, one-minute refresh, polling, and acceptance panel

**Files:**
- Create: `public/location.js`
- Create: `test/unit/location-controller.test.js`
- Modify: `public/index.html`
- Modify: `test/unit/frontend.test.js`

- [ ] **Step 1: Write failing controller tests**

```js
test("captures immediately and every 60 seconds while active", async () => {
  const callbacks = [];
  const intervals = [];
  const controller = createLocationController({
    geolocation: {
      getCurrentPosition(success) {
        success({ coords: { latitude: 1, longitude: 2, accuracy: 10 }, timestamp: 123 });
      },
    },
    setIntervalFn: (fn, ms) => { intervals.push({ fn, ms }); return 1; },
    clearIntervalFn: () => {},
  });
  await controller.start(position => callbacks.push(position));
  assert.equal(callbacks.length, 1);
  assert.equal(intervals[0].ms, 60_000);
  intervals[0].fn();
  await Promise.resolve();
  assert.equal(callbacks.length, 2);
});

test("reports denied geolocation so the UI can request a manual address", async () => {
  const controller = createLocationController({
    geolocation: { getCurrentPosition(_ok, fail) { fail({ code: 1 }); } },
  });
  await assert.rejects(controller.capture(), /permission_denied/);
});
```

- [ ] **Step 2: Run and verify RED**

```powershell
node --test test/unit/location-controller.test.js
```

Expected: FAIL because `public/location.js` does not exist.

- [ ] **Step 3: Implement and wire the controller**

`public/location.js` exports for both browser and CommonJS:

```js
const { createLocationController } = factory();
```

Controller methods:

- `capture()`
- `start(onPosition, onError)`
- `stop()`

Use high accuracy, 10-second browser timeout, zero maximum age for the first capture, and 60-second interval for later captures.

Update `public/index.html`:

- add manual location input shown only after GPS failure;
- remove the Powell Station hardcoding;
- call `start-trip` with the first position;
- call `location-refresh` on later positions;
- poll `nearby-status` while a refresh is active;
- show location source/accuracy, count, categories, radius, version, duration, and quality target;
- show Moss recall duration/source/pending writes;
- retry recommend when the reason is `live_data_loading`;
- stop timers on end/reset and when the page is hidden.

- [ ] **Step 4: Run and verify GREEN**

```powershell
node --test test/unit/location-controller.test.js test/unit/frontend.test.js
```

Expected: all tests PASS.

### Task 7: Environment, README, and live verification

**Files:**
- Modify: `.env.example`
- Modify: `README.md`
- Modify: `test/live/providers.test.js`

- [ ] **Step 1: Add explicit configuration**

Document and template:

```dotenv
BRIGHTDATA_GOOGLE_MAPS_DATASET_ID=gd_m8ebnr0q2qlklc02fz
BRIGHTDATA_DISCOVERY_TIMEOUT_MS=180000
BRIGHTDATA_POLL_INTERVAL_MS=5000
BRIGHTDATA_REFRESH_INTERVAL_MS=60000
BRIGHTDATA_RADIUS_METERS=2000
MOSS_QUERY_DEADLINE_MS=500
```

Explain that discovery normally takes 30 seconds to several minutes, refreshes never overlap, and the UI’s 5-second target is responsiveness rather than completed discovery.

- [ ] **Step 2: Update live tests**

Bright Data live test now skips only when `RUN_LIVE_TESTS` or `BRIGHTDATA_API_KEY` is absent and calls `collectNearby()` with a known test coordinate. It asserts real provenance, coordinates, source URL, quality summary, and live health.

Moss live test calls `flush(uid)` before `push(uid)` and asserts recall metadata.

- [ ] **Step 3: Run all non-live tests**

```powershell
npm.cmd test
```

Expected: all non-live tests PASS with zero failures.

- [ ] **Step 4: Run live tests with available credentials**

```powershell
$env:RUN_LIVE_TESTS="1"
npm.cmd run test:live
```

Expected in the current environment:

- Bright Data test runs because the API key is configured.
- Moss test is skipped until `MOSS_PROJECT_ID` and `MOSS_PROJECT_KEY` are set.
- Any Bright Data account activation or product-permission failure is reported as a live verification failure, not hidden by cache fallback.

### Task 8: Runtime and requirement audit

**Files:**
- Inspect: all modified files
- Inspect: `/api/health`, `/api/nearby-status`, browser UI

- [ ] **Step 1: Start the real server**

```powershell
npm.cmd start
```

Expected: `Greedy Trip running → http://localhost:3000`.

- [ ] **Step 2: Verify API health without secrets**

```powershell
Invoke-RestMethod http://localhost:3000/api/health | ConvertTo-Json -Depth 8
```

Expected: server up, Bright Data configured state visible, Moss in-memory until credentials exist, no secret values.

- [ ] **Step 3: Verify the offline location flow with API requests**

Send a valid GPS start request, confirm immediate response, inspect nearby status, and verify candidate version changes only after the background provider publishes.

- [ ] **Step 4: Audit every completion criterion**

Evidence must cover:

- browser GPS plus manual fallback;
- 60-second active-trip refresh and non-overlap;
- real Bright Data location discovery and honest quality counts;
- local-first Moss writes and 500ms recall deadline;
- acceptance panel metrics;
- all automated tests;
- live Bright Data result or an explicit account-level failure;
- Moss live result only after credentials are configured.
