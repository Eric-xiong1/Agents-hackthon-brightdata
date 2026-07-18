(function initLocationModule(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.GreedyLocation = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function locationFactory() {
  function errorName(error) {
    if (!error) return "geolocation_failed";
    if (error.code === 1) return "permission_denied";
    if (error.code === 2) return "position_unavailable";
    if (error.code === 3) return "position_timeout";
    return "geolocation_failed";
  }

  function createLocationController({
    geolocation = typeof navigator !== "undefined" ? navigator.geolocation : null,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    intervalMs = 60_000,
    timeoutMs = 10_000,
  } = {}) {
    let timer = null;

    function capture() {
      return new Promise((resolve, reject) => {
        if (!geolocation || typeof geolocation.getCurrentPosition !== "function") {
          reject(new Error("geolocation_unavailable"));
          return;
        }
        geolocation.getCurrentPosition(
          position => resolve({
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
            accuracy: position.coords.accuracy,
            captured_at: new Date(position.timestamp || Date.now()).toISOString(),
          }),
          error => reject(new Error(errorName(error))),
          {
            enableHighAccuracy: true,
            timeout: timeoutMs,
            maximumAge: 0,
          },
        );
      });
    }

    function stop() {
      if (timer !== null) {
        clearIntervalFn(timer);
        timer = null;
      }
    }

    async function start(onPosition, onError = () => {}) {
      stop();
      const first = await capture();
      await onPosition(first);
      timer = setIntervalFn(async () => {
        try {
          await onPosition(await capture());
        } catch (error) {
          onError(error);
        }
      }, intervalMs);
      return first;
    }

    return {
      capture,
      start,
      stop,
      active: () => timer !== null,
    };
  }

  return { createLocationController };
});
