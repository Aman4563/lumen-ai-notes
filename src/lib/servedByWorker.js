/**
 * Resolves once the service worker serves this page. A file that loads
 * earlier, on a first visit, never passes the worker, so it would not be
 * stored for offline use, not even when its lesson is read later. Where no
 * worker can come, or none has come within the limit, nothing waits for it.
 */
export const servedByWorker = ({ container = globalThis.navigator?.serviceWorker, limit = 15_000 } = {}) => new Promise((resolve) => {
  if (!container || container.controller) {
    resolve();
    return;
  }
  const timer = setTimeout(resolve, limit);
  const settle = () => { clearTimeout(timer); resolve(); };
  container.addEventListener("controllerchange", settle, { once: true });
  // A worker takes its pages over before it counts as activated. One that is
  // activated and does not serve this page (a forced reload) never will.
  Promise.resolve(container.getRegistration?.())
    .then((registration) => { if (registration?.active?.state === "activated") settle(); })
    .catch(settle);
});
