const { test } = require("node:test");
const assert = require("node:assert/strict");
require("dotenv").config();

const BrightData = require("../../adapters/brightdata");
const Moss = require("../../adapters/moss");

const enabled = process.env.RUN_LIVE_TESTS === "1";

test("Bright Data live collector returns provider-attributed places", {
  skip: !enabled || !process.env.BRIGHTDATA_API_KEY
    ? "set RUN_LIVE_TESTS=1 and BRIGHTDATA_API_KEY"
    : false,
  timeout: 240_000,
}, async () => {
  BrightData.init();
  try {
    const result = await BrightData.collectNearby({
      latitude: 37.7749,
      longitude: -122.4194,
      radiusMeters: 2000,
    });
    assert.equal(BrightData.mode(), "live");
    assert.equal(result.source, "brightdata");
    assert.ok(result.places.length > 0);
    assert.ok(result.places.every(place => place.provenance === "brightdata"));
    assert.ok(result.places.every(place => Number.isFinite(place.latitude)));
    assert.ok(result.places.every(place => Number.isFinite(place.longitude)));
    assert.ok(result.places.some(place => place.source_url));
    assert.equal(result.quality.radius_meters, 2000);
  } finally {
    await BrightData.close();
  }
});

test("Moss live session can add, query and push a disposable memory", {
  skip: !enabled || !process.env.MOSS_PROJECT_ID || !process.env.MOSS_PROJECT_KEY
    ? "set RUN_LIVE_TESTS=1, MOSS_PROJECT_ID and MOSS_PROJECT_KEY"
    : false,
}, async () => {
  const uid = `live-smoke-${Date.now()}`;
  Moss.init();
  try {
    await Moss.remember(uid, "smoke-memory", "User likes quiet art galleries", {
      type: "preference",
      patch: { interests: ["art"], crowd_preference: "quiet" },
    });
    await Moss.flush(uid);
    const hits = await Moss.recall(uid, "quiet art", { topK: 3 });
    const pushed = await Moss.push(uid);
    assert.equal(Moss.mode(), "live");
    assert.ok(hits.some(hit => hit.id === "smoke-memory"));
    assert.equal(hits.meta.source, "moss");
    assert.ok(pushed);
  } finally {
    await Moss.deleteMemory(uid);
    await Moss.close();
  }
});
