import { AsyncLocalStorage } from "node:async_hooks";

/**
 * One simulated browser for tests of saved work: an IndexedDB and a
 * localStorage that several tabs share, and that can fail for one tab only.
 *
 * As in a browser, transactions run one after another in the order they were
 * opened, a transaction works on its own copy and changes the database only
 * when it commits, and an abort leaves nothing behind. Everything runs on
 * setImmediate, so a test may replace setTimeout to let hours pass.
 *
 * A tab's code runs through `tab.run(action)`: the global `indexedDB` and
 * `localStorage` find out from there which tab is asking.
 *
 * Failures of a tab:
 * - `tab.fail(kind, steps)` lets the next `steps` openings of a transaction
 *   fail (Infinity: all of them). Kinds: "transaction" (opening it throws),
 *   "closed" (the same with InvalidStateError, a connection the browser
 *   closed), "request" (a read or write fails), "commit" (everything is
 *   undone at the end), "open" (the database itself does not open), "hang"
 *   (no answer ever comes), "held" (fails once `tab.release()` is called),
 *   "slow" (works, one step for each `tab.release()`), "slow open" (the
 *   database opens once `tab.release()` is called).
 * - `tab.webStorage = "full"` refuses writes, `"blocked"` refuses everything.
 * - `tab.loseConnection()` closes the kept connection, as browsers do.
 */
export const createSimulatedBrowser = () => {
  const running = new AsyncLocalStorage();
  const disk = new Map();
  const local = new Map();
  const queue = [];
  let current = null;
  const failure = (name, message) => new DOMException(message, name);
  const currentTab = () => {
    const tab = running.getStore();
    if (!tab) throw new Error("Storage was used outside tab.run()");
    return tab;
  };

  const startNext = () => {
    if (current || !queue.length) return;
    current = queue.shift();
    current.start();
  };

  const createTransaction = (tab, kind) => {
    const requests = [];
    let work = null;
    let finished = false;
    let started = false;
    let busy = false;
    const transaction = { error: null, oncomplete: null, onerror: null, onabort: null };
    const inTab = (action) => running.run(tab, action);
    const finish = () => {
      finished = true;
      if (current === control) current = null;
      else if (queue.includes(control)) queue.splice(queue.indexOf(control), 1);
      setImmediate(startNext);
    };
    const abort = (error) => {
      if (finished) return;
      transaction.error = error;
      const open = requests.splice(0);
      finish();
      setImmediate(() => inTab(() => {
        open.forEach(({ request }) => {
          request.error = failure("AbortError", "The transaction was aborted");
          request.onerror?.({ target: request });
        });
        transaction.onabort?.({ target: transaction });
      }));
    };
    const step = () => {
      if (finished || busy || !started) return;
      if (kind === "hang") return;
      busy = true;
      const next = kind === "slow" ? (action) => { tab.held.push(action); } : setImmediate;
      next(() => inTab(() => {
        busy = false;
        if (finished) return;
        if (!requests.length) {
          if (kind === "commit") {
            abort(failure("QuotaExceededError", "The database could not write"));
            return;
          }
          disk.clear();
          work.forEach((value, key) => disk.set(key, value));
          finish();
          tab.beforeComplete?.();
          transaction.oncomplete?.({ target: transaction });
          return;
        }
        const { request, operation } = requests.shift();
        if (kind === "request" || kind === "held") {
          request.error = failure("UnknownError", "The database could not be read");
          transaction.error = request.error;
          request.onerror?.({ target: request });
          transaction.onerror?.({ target: transaction });
          abort(request.error);
          return;
        }
        request.result = operation();
        try {
          request.onsuccess?.({ target: request });
        } catch (error) {
          abort(failure("AbortError", error.message));
          throw error;
        }
        step();
      }));
    };
    const control = {
      start: () => {
        const begin = () => {
          started = true;
          work = new Map(disk);
          step();
        };
        if (kind === "held") tab.held.push(begin);
        else begin();
      },
    };
    const place = (operation) => {
      if (finished) throw failure("TransactionInactiveError", "The transaction has finished");
      const request = { result: undefined, error: null, onsuccess: null, onerror: null };
      requests.push({ request, operation });
      step();
      return request;
    };
    transaction.abort = () => {
      if (finished) throw failure("InvalidStateError", "The transaction has finished");
      abort(null);
    };
    transaction.objectStore = () => ({
      get: (key) => place(() => structuredClone(work.get(key))),
      put: (value, key) => {
        const copy = structuredClone(value);
        return place(() => { work.set(key, copy); return key; });
      },
      delete: (key) => place(() => { work.delete(key); }),
      clear: () => place(() => { work.clear(); }),
      getAllKeys: () => place(() => [...work.keys()]),
      getAll: () => place(() => [...work.values()].map((value) => structuredClone(value))),
    });
    queue.push(control);
    setImmediate(startNext);
    return transaction;
  };

  const createConnection = (tab) => {
    const connection = {
      closed: false,
      onclose: null,
      onversionchange: null,
      objectStoreNames: { contains: () => true },
      close() { connection.closed = true; },
      transaction() {
        if (connection.closed) throw failure("InvalidStateError", "The database connection is closed");
        const kind = tab.takeFailure(["transaction", "closed", "request", "commit", "hang", "held", "slow"]);
        if (kind === "closed") throw failure("InvalidStateError", "The database connection is closing");
        if (kind === "transaction") throw failure("UnknownError", "The database could not start a transaction");
        return createTransaction(tab, kind);
      },
    };
    tab.connections.push(connection);
    return connection;
  };

  globalThis.indexedDB = {
    open() {
      const tab = currentTab();
      const request = { result: undefined, error: null, onsuccess: null, onerror: null, onblocked: null, onupgradeneeded: null };
      const answer = tab.takeFailure(["slow open"]) ? (action) => { tab.held.push(action); } : setImmediate;
      answer(() => running.run(tab, () => {
        if (tab.takeFailure(["open"])) {
          request.error = failure("UnknownError", "The database could not be opened");
          request.onerror?.();
          return;
        }
        request.result = createConnection(tab);
        request.onsuccess?.();
      }));
      return request;
    },
  };
  const reach = (writing) => {
    const tab = currentTab();
    if (tab.webStorage === "blocked") throw failure("SecurityError", "The operation is insecure.");
    if (writing && tab.webStorage === "full") throw failure("QuotaExceededError", "The quota has been exceeded.");
  };
  globalThis.localStorage = {
    getItem: (key) => { reach(false); return local.has(key) ? local.get(key) : null; },
    setItem: (key, value) => { reach(true); local.set(key, String(value)); },
    removeItem: (key) => { reach(true); local.delete(key); },
  };

  const openTab = () => {
    const tab = {
      connections: [],
      held: [],
      webStorage: "ok",
      beforeComplete: null,
      failing: { kind: "", steps: 0 },
      fail(kind, steps = Infinity) { tab.failing = { kind, steps }; },
      heal() { tab.failing = { kind: "", steps: 0 }; },
      takeFailure(kinds) {
        if (tab.failing.steps <= 0 || !kinds.includes(tab.failing.kind)) return "";
        tab.failing.steps -= 1;
        return tab.failing.kind;
      },
      release() { tab.held.splice(0).forEach((begin) => begin()); },
      loseConnection() {
        tab.connections.splice(0).forEach((connection) => {
          connection.closed = true;
          running.run(tab, () => connection.onclose?.());
        });
      },
      run: (action) => running.run(tab, action),
    };
    return tab;
  };

  return {
    openTab,
    /** What the database holds, and what waits in localStorage. */
    stored: (key) => structuredClone(disk.get(key)),
    store: (key, value) => { disk.set(key, structuredClone(value)); },
    local,
    journal: () => JSON.parse(local.get("lumen-ai-notes-fallback") || "{}"),
    writeJournal: (entries) => { local.set("lumen-ai-notes-fallback", JSON.stringify(entries)); },
  };
};

/** Lets everything that is ready to run, run. */
export const settleStorage = async (turns = 60) => {
  for (let turn = 0; turn < turns; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
};
