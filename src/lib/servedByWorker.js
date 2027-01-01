/**
 * Resolves once the service worker serves this page, and never where none
 * does. A file that loads earlier never passes the worker, so it would not be
 * stored for offline use, not even when its lesson is read later. So there is
 * no time limit, and nothing is loaded ahead after a forced reload, which goes
 * past the worker.
 */
export const servedByWorker = ({ container = globalThis.navigator?.serviceWorker } = {}) => new Promise((resolve) => {
  if (container?.controller) resolve();
  else container?.addEventListener("controllerchange", resolve, { once: true });
});
