const FIRST_RETRY_MS = 5_000;
const NEXT_RETRY_MS = 30_000;

/**
 * Tries a failed save again until one succeeds: after 5 seconds, then every 30,
 * and at once when the learner comes back to the tab or the network returns.
 * The change itself stays where it is, on the screen; `onRetry` saves it.
 */
export const createSaveRetry = (onRetry) => {
  let timer;
  let waiting = false;
  let failures = 0;
  const rest = () => {
    clearTimeout(timer);
    waiting = false;
  };
  const retryNow = () => {
    if (!waiting) return;
    rest();
    onRetry();
  };
  return {
    get failing() { return failures > 0; },
    failed() {
      rest();
      failures += 1;
      waiting = true;
      timer = setTimeout(retryNow, failures === 1 ? FIRST_RETRY_MS : NEXT_RETRY_MS);
    },
    saved() {
      rest();
      failures = 0;
    },
    /** Follows the page and the network until the returned function is called. */
    listen(page = document, network = window) {
      const onVisibility = () => { if (page.visibilityState === "visible") retryNow(); };
      page.addEventListener("visibilitychange", onVisibility);
      network.addEventListener("online", retryNow);
      return () => {
        rest();
        page.removeEventListener("visibilitychange", onVisibility);
        network.removeEventListener("online", retryNow);
      };
    },
  };
};
