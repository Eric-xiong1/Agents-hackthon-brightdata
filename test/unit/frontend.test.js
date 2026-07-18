const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "../../public/index.html"), "utf8");
const locationSource = fs.readFileSync(path.join(__dirname, "../../public/location.js"), "utf8");

test("frontend never contains server credential variable names", () => {
  assert.doesNotMatch(html, /MOSS_PROJECT_KEY|BRIGHTDATA_API_KEY|Authorization:\s*Bearer/);
});

test("frontend distinguishes live, degraded, cached and in-memory provider modes", () => {
  assert.match(html, /data-mode/);
  assert.match(html, /degraded/);
  assert.match(html, /in-memory/);
});

test("frontend prevents duplicate actions while API requests are pending", () => {
  assert.match(html, /button:disabled/);
  assert.match(html, /setBusy/);
});

test("frontend checks HTTP status and surfaces non-blocking request failures", () => {
  assert.match(html, /response\.ok/);
  assert.match(html, /unhandledrejection/);
});

test("recommendation cards expose provider provenance and fetch time", () => {
  assert.match(html, /provenance/);
  assert.match(html, /fetched_at/);
});

test("frontend loads the GPS controller and never hardcodes Powell Station", () => {
  assert.match(html, /location\.js/);
  assert.match(locationSource, /getCurrentPosition/);
  assert.match(locationSource, /60_000/);
  assert.doesNotMatch(html, /Powell Station/);
});

test("frontend explains file mode instead of throwing when the location bundle is unavailable", () => {
  assert.match(html, /<script src="\.\/location\.js"><\/script>/);
  assert.match(html, /location\.protocol==="file:"/);
  assert.match(html, /window\.GreedyLocation/);
  assert.match(html, /http:\/\/localhost:3000/);
});

test("frontend provides manual location fallback and live acceptance metrics", () => {
  assert.match(html, /manualLocation/);
  assert.match(html, /nearbyQuality/);
  assert.match(html, /nearbyCount/);
  assert.match(html, /nearbyCategories/);
  assert.match(html, /nearbySource/);
  assert.match(html, /nearbyVersion/);
  assert.match(html, /nearbyLastSuccess/);
  assert.match(html, /nearbyError/);
  assert.match(html, /locationAccuracy/);
  assert.match(html, /mossMode/);
  assert.match(html, /mossLatency/);
  assert.match(html, /mossApplied/);
});

test("frontend refreshes location and polls nearby status", () => {
  assert.match(html, /location-refresh/);
  assert.match(html, /nearby-status/);
  assert.match(html, /live_data_loading/);
  assert.match(html, /cached places immediately/i);
  assert.match(html, /live data updates in the background/i);
});

test("ending a trip stops GPS and nearby polling before pushing Moss", () => {
  assert.match(html, /endTrip/);
  assert.match(html, /api\("end-trip"\)/);
  assert.match(html, /locationController\)this\.locationController\.stop/);
  assert.match(html, /clearInterval\(this\.nearbyPoll\)/);
});
