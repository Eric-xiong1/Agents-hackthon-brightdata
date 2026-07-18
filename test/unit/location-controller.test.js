const { test } = require("node:test");
const assert = require("node:assert/strict");

const { createLocationController } = require("../../public/location");

test("captures immediately and every 60 seconds while active", async () => {
  const callbacks = [];
  const intervals = [];
  const optionsSeen = [];
  const controller = createLocationController({
    geolocation: {
      getCurrentPosition(success, _failure, options) {
        optionsSeen.push(options);
        success({
          coords: { latitude: 1, longitude: 2, accuracy: 10 },
          timestamp: 123,
        });
      },
    },
    setIntervalFn: (fn, ms) => {
      intervals.push({ fn, ms });
      return 1;
    },
    clearIntervalFn: () => {},
  });

  await controller.start(position => callbacks.push(position));

  assert.equal(callbacks.length, 1);
  assert.deepEqual(callbacks[0], {
    latitude: 1,
    longitude: 2,
    accuracy: 10,
    captured_at: new Date(123).toISOString(),
  });
  assert.equal(intervals[0].ms, 60_000);
  assert.equal(optionsSeen[0].enableHighAccuracy, true);
  assert.equal(optionsSeen[0].maximumAge, 0);

  await intervals[0].fn();
  assert.equal(callbacks.length, 2);
});

test("reports denied geolocation so the UI can request a manual address", async () => {
  const controller = createLocationController({
    geolocation: {
      getCurrentPosition(_success, failure) {
        failure({ code: 1 });
      },
    },
  });

  await assert.rejects(controller.capture(), /permission_denied/);
});

test("reports unavailable geolocation", async () => {
  const controller = createLocationController({ geolocation: null });

  await assert.rejects(controller.capture(), /geolocation_unavailable/);
});

test("stop clears the one-minute timer", async () => {
  const cleared = [];
  const controller = createLocationController({
    geolocation: {
      getCurrentPosition(success) {
        success({
          coords: { latitude: 1, longitude: 2, accuracy: 10 },
          timestamp: Date.now(),
        });
      },
    },
    setIntervalFn: () => 42,
    clearIntervalFn: id => cleared.push(id),
  });
  await controller.start(() => {});

  controller.stop();

  assert.deepEqual(cleared, [42]);
  assert.equal(controller.active(), false);
});
