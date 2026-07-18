const { afterEach, test } = require("node:test");
const assert = require("node:assert/strict");

const BrightData = require("../../adapters/brightdata");

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? "OK" : "Error",
    async json() { return body; },
    async text() { return JSON.stringify(body); },
  };
}

function liveRow(index, category = "Coffee shop") {
  return {
    place_id: `live-${index}`,
    name: `Live Place ${index}`,
    category,
    latitude: 37.7749 + index * 0.00001,
    longitude: -122.4194 + index * 0.00001,
    rating: 4.5,
    open_now: true,
    url: `https://www.google.com/maps/place/live-${index}`,
  };
}

afterEach(async () => {
  await BrightData.close();
  BrightData.init({ env: {} });
});

test("without an API key, cached places remain usable and are marked cache", async () => {
  BrightData.init({ env: {} });

  const places = await BrightData.fetchNearby();

  assert.ok(places.length > 0);
  assert.ok(places.every(place => place.provenance === "cache"));
  assert.equal(BrightData.mode(), "cached");
  assert.equal(BrightData.health().api_key_configured, false);
  assert.equal(BrightData.health().last_error, null);
});

test("a successful Scraper Studio response becomes normalized live data", async () => {
  const calls = [];
  const fakeClient = {
    scraperStudio: {
      run: async (collector, options) => {
        calls.push({ collector, options });
        return [{
          input: options.input,
          data: [{
            id: "live-1",
            title: "Live Gallery",
            category: ["art"],
            is_open: true,
            closes_at: "21:30",
            lat: 37.78,
            lng: -122.41,
            url: "https://example.test/live-1",
          }],
          error: null,
        }];
      },
    },
    close: async () => {},
  };
  BrightData.init({
    env: {
      BRIGHTDATA_API_KEY: "secret",
      BRIGHTDATA_COLLECTOR_ID: "collector-1",
      BRIGHTDATA_COUNTRY: "us",
    },
    clientFactory: () => fakeClient,
  });

  const places = await BrightData.fetchNearby({
    location: "Powell Station",
    query: "quiet art",
    radiusMeters: 800,
    limit: 5,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].collector, "collector-1");
  assert.equal(calls[0].options.input.radius, 800);
  assert.equal(places.length, 1);
  assert.equal(places[0].place_id, "live-1");
  assert.equal(places[0].name, "Live Gallery");
  assert.equal(places[0].open_now, true);
  assert.equal(places[0].closing_time, "21:30");
  assert.equal(places[0].longitude, -122.41);
  assert.equal(places[0].provenance, "brightdata");
  assert.equal(BrightData.mode(), "live");
  assert.equal(BrightData.health().api_key_configured, true);
  assert.ok(BrightData.health().last_success_at);
});

test("a failed live call falls back to cache and reports degraded", async t => {
  t.mock.method(console, "warn", () => {});
  BrightData.init({
    env: {
      BRIGHTDATA_API_KEY: "secret",
      BRIGHTDATA_COLLECTOR_ID: "collector-1",
    },
    clientFactory: () => ({
      scraperStudio: { run: async () => { throw new Error("Authorization: Bearer super-secret"); } },
      close: async () => {},
    }),
  });

  const places = await BrightData.fetchNearby();

  assert.ok(places.length > 0);
  assert.ok(places.every(place => place.provenance === "cache"));
  assert.equal(BrightData.mode(), "degraded");
  assert.ok(!BrightData.health().last_error.includes("super-secret"));
});

test("a key without a structured collector stays cached and does not fake live", async () => {
  let calls = 0;
  BrightData.init({
    env: { BRIGHTDATA_API_KEY: "secret" },
    clientFactory: () => ({
      scraperStudio: { run: async () => { calls += 1; return []; } },
      close: async () => {},
    }),
  });

  const places = await BrightData.fetchNearby();

  assert.equal(calls, 0);
  assert.ok(places.every(place => place.provenance === "cache"));
  assert.equal(BrightData.mode(), "cached");
});

test("refreshPlace handles unknown IDs and simulated closure deterministically", async () => {
  BrightData.init({ env: {} });

  assert.equal(await BrightData.refreshPlace("missing"), null);
  const closed = await BrightData.refreshPlace("union_art", { simulateClosed: true });

  assert.equal(closed.place_id, "union_art");
  assert.equal(closed.open_now, false);
});

test("Google Maps location discovery triggers, polls and downloads structured places", async () => {
  const calls = [];
  const categories = ["Coffee shop", "Art gallery", "Tourist attraction", "Science museum"];
  const rows = Array.from({ length: 20 }, (_, index) => liveRow(index, categories[index % categories.length]));
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("/trigger?")) return jsonResponse({ snapshot_id: "s_1" });
    if (String(url).includes("/progress/s_1")) return jsonResponse({ status: "ready" });
    if (String(url).includes("/snapshot/s_1")) return jsonResponse(rows);
    throw new Error(`unexpected URL: ${url}`);
  };
  BrightData.init({
    env: {
      BRIGHTDATA_API_KEY: "secret",
      BRIGHTDATA_POLL_INTERVAL_MS: "1",
      BRIGHTDATA_DISCOVERY_TIMEOUT_MS: "1000",
    },
    fetchImpl,
  });

  const result = await BrightData.collectNearby({
    latitude: 37.7749,
    longitude: -122.4194,
    radiusMeters: 2000,
  });

  assert.match(calls[0].url, /datasets\/v3\/trigger/);
  assert.match(calls[0].url, /discover_by=location/);
  const triggerBody = JSON.parse(calls[0].init.body);
  assert.equal(triggerBody[0].lat, 37.7749);
  assert.equal(triggerBody[0].long, -122.4194);
  assert.equal(triggerBody[0].keyword, "things to do nearby");
  assert.equal(result.source, "brightdata");
  assert.equal(result.places.length, 20);
  assert.equal(result.quality.category_count, 4);
  assert.equal(result.quality.meets_target, true);
  assert.ok(result.places.every(place => place.provenance === "brightdata"));
  assert.equal(BrightData.mode(), "live");
  assert.equal(BrightData.health().place_count, 20);
  assert.equal(BrightData.health().category_count, 4);
});

test("an insufficient broad result triggers one targeted missing-category batch", async () => {
  const triggerBodies = [];
  const progressUpdates = [];
  let snapshot = 0;
  const fetchImpl = async (url, init = {}) => {
    const value = String(url);
    if (value.includes("/trigger?")) {
      triggerBodies.push(JSON.parse(init.body));
      snapshot += 1;
      return jsonResponse({ snapshot_id: `s_${snapshot}` });
    }
    if (value.includes("/progress/")) return jsonResponse({ status: "ready" });
    if (value.includes("/snapshot/s_1")) return jsonResponse([liveRow(1, "Coffee shop")]);
    if (value.includes("/snapshot/s_2")) {
      return jsonResponse([
        liveRow(2, "Art gallery"),
        liveRow(3, "Tourist attraction"),
        liveRow(4, "Science museum"),
        liveRow(5, "Independent bookstore"),
      ]);
    }
    throw new Error(`unexpected URL: ${url}`);
  };
  BrightData.init({
    env: {
      BRIGHTDATA_API_KEY: "secret",
      BRIGHTDATA_POLL_INTERVAL_MS: "1",
      BRIGHTDATA_DISCOVERY_TIMEOUT_MS: "1000",
    },
    fetchImpl,
  });

  const result = await BrightData.collectNearby({
    latitude: 37.7749,
    longitude: -122.4194,
    radiusMeters: 2000,
    onProgress: update => progressUpdates.push(update),
  });

  assert.equal(progressUpdates.length, 1);
  assert.equal(progressUpdates[0].partial, true);
  assert.equal(progressUpdates[0].places.length, 1);
  assert.deepEqual(progressUpdates[0].snapshots, ["s_1"]);
  assert.equal(triggerBodies.length, 2);
  assert.equal(triggerBodies[0].length, 1);
  assert.equal(triggerBodies[1].length, 4);
  assert.deepEqual(
    triggerBodies[1].map(item => item.keyword),
    [
      "art museums galleries and cultural venues",
      "landmarks parks and tourist attractions",
      "local hidden gems independent shops and unusual places",
      "science technology museums and interactive experiences",
    ],
  );
  assert.equal(result.places.length, 5);
  assert.equal(result.quality.category_count, 5);
  assert.equal(result.quality.meets_target, false);
});

test("a targeted discovery failure keeps and returns the successful broad live snapshot", async t => {
  t.mock.method(console, "warn", () => {});
  let snapshot = 0;
  const fetchImpl = async (url, init = {}) => {
    const value = String(url);
    if (value.includes("/trigger?")) {
      snapshot += 1;
      return jsonResponse({ snapshot_id: `s_${snapshot}` });
    }
    if (value.includes("/progress/s_1")) return jsonResponse({ status: "ready" });
    if (value.includes("/snapshot/s_1")) {
      return jsonResponse([
        liveRow(1, "Coffee shop"),
        liveRow(2, "Art gallery"),
      ]);
    }
    if (value.includes("/progress/s_2")) {
      return jsonResponse({ error: "upstream timeout" }, 504);
    }
    throw new Error(`unexpected URL: ${url}`);
  };
  BrightData.init({
    env: {
      BRIGHTDATA_API_KEY: "secret",
      BRIGHTDATA_POLL_INTERVAL_MS: "1",
      BRIGHTDATA_DISCOVERY_TIMEOUT_MS: "1000",
    },
    fetchImpl,
  });

  const result = await BrightData.collectNearby({
    latitude: 37.7749,
    longitude: -122.4194,
    radiusMeters: 2000,
  });

  assert.equal(result.source, "brightdata");
  assert.equal(result.degraded, true);
  assert.equal(result.places.length, 2);
  assert.deepEqual(result.snapshots, ["s_1"]);
  assert.equal(BrightData.mode(), "degraded");
  assert.match(BrightData.health().last_error, /504/);
});

test("collectNearby rejects invalid coordinates without making a provider request", async () => {
  let calls = 0;
  BrightData.init({
    env: { BRIGHTDATA_API_KEY: "secret" },
    fetchImpl: async () => { calls += 1; return jsonResponse({}); },
  });

  await assert.rejects(
    BrightData.collectNearby({ latitude: 100, longitude: 0 }),
    /invalid_position/,
  );
  assert.equal(calls, 0);
});

test("collectNearby without a key returns an honestly cached snapshot", async () => {
  BrightData.init({ env: {} });

  const result = await BrightData.collectNearby({
    latitude: 37.7749,
    longitude: -122.4194,
    radiusMeters: 2000,
  });

  assert.equal(result.source, "cache");
  assert.ok(result.places.length > 0);
  assert.ok(result.places.every(place => place.provenance === "cache"));
  assert.equal(result.quality.meets_target, false);
});

test("Google Maps API errors are degraded and redact the configured key", async t => {
  t.mock.method(console, "warn", () => {});
  BrightData.init({
    env: {
      BRIGHTDATA_API_KEY: "super-secret-key",
      BRIGHTDATA_POLL_INTERVAL_MS: "1",
    },
    fetchImpl: async () => jsonResponse({
      error: "Authorization: Bearer super-secret-key",
    }, 401),
  });

  await assert.rejects(
    BrightData.collectNearby({ latitude: 37.7749, longitude: -122.4194 }),
    /Bright Data request failed/,
  );
  assert.equal(BrightData.mode(), "degraded");
  assert.ok(!BrightData.health().last_error.includes("super-secret-key"));
});
