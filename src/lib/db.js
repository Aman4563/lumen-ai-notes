import { createId } from "./id.js";
import { normalizePageSize } from "./boardGeometry.js";
import { normalizeMistakes } from "./mistakes.js";
import { aiClippingIds, withAiDraftTag } from "./aiProvenance.js";
import { normalizeAssessments } from "./assessment.js";
import { normalizeScheduleRule } from "./review.js";
import {
  assertOwnedDataBudgetTransition,
  isOwnedDataKey,
  jsonBytes,
  MAX_BOARD_RECORDS,
  MAX_OWNED_DATA_BYTES,
  StorageBudgetError,
  summarizeOwnedData,
  summarizeOwnedRecordBytes,
} from "./storageBudget.js";
import { learnerError } from "./learnerError.js";
import { durableLocalStorage } from "./safeStorage.js";

const DB_NAME = "lumen-ai-notes";
const DB_VERSION = 1;
const STORE = "study-data";
const FALLBACK_KEY = "lumen-ai-notes-fallback";
const FALLBACK_ENVELOPE_VERSION = 1;
const AUTHORITATIVE_SNAPSHOT_KEY = "__lumenAuthoritativeSnapshot";
const STORAGE_BUDGET_LEDGER_KEY = "__lumenStorageBudgetLedger";
const STORAGE_BUDGET_LEDGER_VERSION = 1;
export const PROFILE_VERSION = 4;

// How long the browser may take. The first opening of a page can be slow (a
// cold phone, a database being repaired); a later one is not waited for long,
// because the learner's save stands behind it. A transaction that shows no
// progress for its limit counts as failed: without one, a database that never
// answers would hold up that save and every later one.
const FIRST_OPEN_LIMIT_MS = 8_000;
const OPEN_LIMIT_MS = 1_800;
const TRANSACTION_LIMIT_MS = 8_000;
const FALLBACK_ATTEMPTS = 5;

let databasePromise;
let openedBefore = false;
let memoryFallback = {};
let budgetLedgerCache;

// The last value this tab read or saved, for each owned record. While the
// database can't be read, a save builds on it instead of on nothing.
const lastSeen = new Map();

/**
 * How two versions of a record become one when nobody knows the version both
 * came from. profileSync.js and boardSync.js register theirs when they load;
 * they import this module, so it can't import them. The list is shared by every
 * copy of this module in one page.
 */
const recordMerges = globalThis[Symbol.for("lumen.record-merges")] ||= {};
export const registerRecordMerge = (kind, merge) => {
  recordMerges[kind] = merge;
};

const isInternalStorageKey = (key) => key === AUTHORITATIVE_SNAPSHOT_KEY || key === STORAGE_BUDGET_LEDGER_KEY;
const publicEntries = (entries) => Object.fromEntries(
  Object.entries(entries || {}).filter(([key]) => !isInternalStorageKey(key)),
);

const makeBudgetLedgerFromSummary = (summary, revision = 0) => {
  return {
    version: STORAGE_BUDGET_LEDGER_VERSION,
    revision: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round(Number(revision) || 0))),
    bytes: summary.bytes,
    boardRecords: summary.boardRecords,
    recordBytes: summary.recordBytes,
    updatedAt: new Date().toISOString(),
  };
};
const makeBudgetLedgerFromRecords = (records, revision = 0) => makeBudgetLedgerFromSummary(
  summarizeOwnedData(publicEntries(records)),
  revision,
);
const makeBudgetLedgerFromRecordBytes = (recordBytes, revision = 0) => makeBudgetLedgerFromSummary(
  summarizeOwnedRecordBytes(recordBytes),
  revision,
);

const normalizeBudgetLedger = (value) => {
  if (!value || value.version !== STORAGE_BUDGET_LEDGER_VERSION || !value.recordBytes || typeof value.recordBytes !== "object" || Array.isArray(value.recordBytes)) return null;
  const summary = summarizeOwnedRecordBytes(value.recordBytes);
  if (summary.bytes !== value.bytes || summary.boardRecords !== value.boardRecords) return null;
  // Invalid keys/byte values are removed by summarizeOwnedRecordBytes. Treat
  // that as corruption rather than silently trusting an incomplete ledger.
  if (Object.keys(summary.recordBytes).length !== Object.keys(value.recordBytes).length) return null;
  return {
    version: STORAGE_BUDGET_LEDGER_VERSION,
    revision: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round(Number(value.revision) || 0))),
    bytes: summary.bytes,
    boardRecords: summary.boardRecords,
    recordBytes: summary.recordBytes,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : "",
  };
};

const cacheBudgetLedger = (value) => {
  const normalized = normalizeBudgetLedger(value);
  if (normalized && (!budgetLedgerCache || normalized.revision >= budgetLedgerCache.revision)) budgetLedgerCache = normalized;
  return normalized;
};

const nextLedgerForRecord = (currentLedger, key, value, deleted = false) => {
  const recordBytes = { ...currentLedger.recordBytes };
  if (deleted) delete recordBytes[key];
  else recordBytes[key] = jsonBytes(value);
  const next = makeBudgetLedgerFromRecordBytes(recordBytes, currentLedger.revision + 1);
  assertOwnedDataBudgetTransition(currentLedger, next);
  return next;
};

const unknownBudgetError = () => new StorageBudgetError(
  "Lumen cannot safely measure the existing workspace while durable storage is unavailable. Retry when storage access recovers; no data was changed.",
  { code: "BUDGET_STATE_UNAVAILABLE" },
);

/** The database can't be read although the record list says that something is
 * stored there. Nobody may take that for "nothing saved yet". */
export class StorageReadError extends Error {
  constructor(cause) {
    super("Your saved work could not be read. Nothing was changed.", { cause });
    this.name = "StorageReadError";
    this.code = "STORED_DATA_UNREADABLE";
  }
}

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const isBoardKey = (key) => typeof key === "string" && key.startsWith("board:");

// Which stored value this is: every save raises the revision and names its
// writer. `null`: nothing is stored.
const versionOf = (value) => value === undefined || value === null ? null : {
  generation: String(value.syncMeta?.generation || ""),
  revision: Number(value.syncMeta?.revision) || 0,
  writerId: String(value.syncMeta?.writerId || ""),
};
const sameVersion = (left, right) => Boolean(left && right)
  && left.generation === right.generation
  && left.revision === right.revision
  && left.writerId === right.writerId;

/**
 * One change the database did not take. `basedOn` is the version of the stored
 * value it was built on: null if nothing was stored, absent if nobody knows (an
 * entry of an earlier Lumen, or one made while the record could not be read).
 * A board also names the generation of the profile it belongs to.
 */
const makeFallbackEntry = (value, deleted = false, { basedOn, profileGeneration } = {}) => ({
  __lumenFallback: FALLBACK_ENVELOPE_VERSION,
  revision: createId(),
  updatedAt: new Date().toISOString(),
  deleted,
  value: deleted ? undefined : value,
  basedOn,
  profileGeneration,
});
const unwrapFallbackEntry = (entry) => entry?.__lumenFallback === FALLBACK_ENVELOPE_VERSION
  ? { value: entry.value, deleted: Boolean(entry.deleted), basedOn: entry.basedOn, profileGeneration: entry.profileGeneration }
  : { value: entry, deleted: false };
const sameFallbackEntry = (left, right) => left?.__lumenFallback === FALLBACK_ENVELOPE_VERSION && left.revision
  ? left.revision === right?.revision
  : JSON.stringify(left) === JSON.stringify(right);

/**
 * A waiting change and the stored record as one value; undefined when nothing
 * is left. Built on exactly this stored value, the change applies as it is.
 * Otherwise somebody saved in between, or nobody knows: the record's ordinary
 * merge joins both without a common version, and a deletion gives way to the
 * record that changed. The result depends only on its two inputs, so two tabs
 * that join the same pair get the same version. Throws when there is no merge.
 */
const joinEntry = (key, entry, stored) => {
  const { value, deleted, basedOn } = unwrapFallbackEntry(entry);
  if (value === undefined && !deleted) return stored;
  if (stored === undefined || sameVersion(basedOn, versionOf(stored))) return deleted ? undefined : value;
  if (deleted) return stored;
  const merge = recordMerges[isBoardKey(key) ? "board" : key];
  if (!merge) throw new Error("No merge is loaded for this record");
  return merge(value, stored, { now: entry?.updatedAt, writerId: entry?.revision });
};

/** `joinEntry` for a board. It belongs to its profile: after a reset or restore
 * it is dropped, and once its document is deleted only its deletion counts. */
const joinBoardEntry = (key, entry, stored, profile) => {
  const { deleted, profileGeneration } = unwrapFallbackEntry(entry);
  if (typeof profileGeneration === "string" && profileGeneration !== String(profile?.syncMeta?.generation || "")) return stored;
  if (profile?.deletedCustomDocumentIds?.includes?.(key.slice("board:".length))) return deleted ? undefined : stored;
  return joinEntry(key, entry, stored);
};

/** The record `key` with its waiting change, if there is one. `readStored`
 * gives the stored value of a key; a board also asks for the profile. */
const joinWaiting = (key, journal, readStored) => {
  const stored = readStored(key);
  if (!isOwnedDataKey(key) || !hasOwn(journal, key)) return stored;
  if (!isBoardKey(key)) return joinEntry(key, journal[key], stored);
  return joinBoardEntry(key, journal[key], stored, joinWaiting("profile", journal, readStored));
};

const rememberRecord = (key, value) => {
  const seen = versionOf(lastSeen.get(key));
  const next = versionOf(value);
  // A late answer, or a database that never got what this tab saved.
  if (seen && next && seen.generation === next.generation && next.revision < seen.revision) return;
  lastSeen.set(key, value);
};
const rememberOnly = (entries) => {
  lastSeen.clear();
  Object.entries(entries).forEach(([key, value]) => { if (isOwnedDataKey(key)) lastSeen.set(key, value); });
};
const hasAuthoritativeSnapshot = (entries) => entries?.[AUTHORITATIVE_SNAPSHOT_KEY]?.version === 1;
const visibleFallbackEntries = (entries) => Object.fromEntries(
  Object.entries(entries || {}).flatMap(([key, entry]) => {
    if (isInternalStorageKey(key)) return [];
    const candidate = unwrapFallbackEntry(entry);
    return candidate.deleted ? [] : [[key, candidate.value]];
  }),
);

// Returned only when the browser refused the read, never for a missing key.
const UNREADABLE = Symbol("unreadable journal");

const readFallbackText = () => {
  try {
    return durableLocalStorage.getItem(FALLBACK_KEY, UNREADABLE);
  } catch {
    return UNREADABLE;
  }
};
const parseFallback = (text) => {
  try {
    const parsed = text === UNREADABLE ? null : JSON.parse(text || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch { /* the copy in memory counts */ }
  return { ...memoryFallback };
};
const readFallback = () => parseFallback(readFallbackText());

// Returns false when the browser refuses the write. The copy in memory keeps
// this tab usable even then. `keepRefused: false` is for study data: a refused
// change stays on the screen and is saved again from there. Left here as well,
// it would be joined with the learner's own later version.
const writeFallback = (value, { keepRefused = true, text = JSON.stringify(value) } = {}) => {
  const before = memoryFallback;
  memoryFallback = value;
  let written = false;
  try {
    written = durableLocalStorage.setItem(FALLBACK_KEY, text);
  } catch { /* refused */ }
  if (!written && !keepRefused) memoryFallback = before;
  return written;
};

/**
 * Changes the reserve store. `change` gets what is there and returns what shall
 * be there, or null to leave it as it is. Another tab may run in a process of
 * its own and write between any two steps here, and localStorage knows no
 * transaction. So the store is looked at once more right before the write, and
 * if it is not what `change` worked with, `change` starts again, a few times at
 * most. This narrows the gap, it does not close it: an entry written between
 * the last look and the write is still overwritten. False if nothing was written.
 */
const changeFallback = (change, options) => {
  for (let attempt = 0; attempt < FALLBACK_ATTEMPTS; attempt += 1) {
    const seen = readFallbackText();
    const next = change(parseFallback(seen));
    if (!next) return true;
    const text = JSON.stringify(next);
    if (readFallbackText() === seen) return writeFallback(next, { ...options, text });
  }
  return false;
};

const fallbackBudgetLedger = (entries = readFallback()) => {
  const mirrored = normalizeBudgetLedger(entries?.[STORAGE_BUDGET_LEDGER_KEY]);
  // The mirror is behind when Web Storage refused the last one.
  return mirrored && budgetLedgerCache && budgetLedgerCache.revision > mirrored.revision ? budgetLedgerCache : mirrored || budgetLedgerCache || null;
};

const mirrorBudgetLedger = (ledger) => {
  const normalized = cacheBudgetLedger(ledger);
  if (!normalized) return false;
  return changeFallback((entries) => {
    const existing = normalizeBudgetLedger(entries[STORAGE_BUDGET_LEDGER_KEY]);
    if (existing && existing.revision > normalized.revision) {
      cacheBudgetLedger(existing);
      return null;
    }
    return { ...entries, [STORAGE_BUDGET_LEDGER_KEY]: normalized };
  });
};

const fallbackLedgerForMutation = (entries) => {
  if (hasAuthoritativeSnapshot(entries)) return makeBudgetLedgerFromRecords(visibleFallbackEntries(entries));
  return fallbackBudgetLedger(entries);
};

/** Puts a record aside that is not study data. There is no merge for it, so it
 * is kept in memory for this visit even if the browser refuses the write. */
const putAside = (key, entry) => changeFallback((entries) => ({ ...entries, [key]: entry }));

/** Puts one change aside. `build` makes it from what is in the reserve store:
 * `{ value, deleted, origin }`, or null for no change. */
const persistFallbackOwnedMutation = (key, build, databaseError) => {
  let made;
  let nextLedger;
  const written = changeFallback((journal) => {
    made = build(journal);
    if (!made) return null;
    const { value, deleted = false, origin } = made;
    const currentLedger = fallbackLedgerForMutation(journal);
    if (!currentLedger) throw unknownBudgetError();
    nextLedger = nextLedgerForRecord(currentLedger, key, value, deleted);
    const entries = { ...journal, [STORAGE_BUDGET_LEDGER_KEY]: nextLedger };
    if (!hasAuthoritativeSnapshot(journal)) entries[key] = makeFallbackEntry(value, deleted, origin);
    else if (deleted) delete entries[key];
    else entries[key] = makeFallbackEntry(value);
    return entries;
  }, { keepRefused: false });
  if (!written) throw new Error(made.deleted ? "The deletion could not be persisted" : "Persistent browser storage is unavailable", { cause: databaseError });
  if (made) cacheBudgetLedger(nextLedger);
};

// Removes the entry a save has taken over, and only that one: another tab may
// have put newer work aside in the meantime.
const removeFallbackEntry = (key, entry) => {
  if (entry === undefined) return;
  changeFallback((entries) => {
    if (!hasOwn(entries, key) || !sameFallbackEntry(entries[key], entry)) return null;
    const { [key]: _takenOver, ...others } = entries;
    return others;
  });
};

class StorageTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = "StorageTimeoutError";
  }
}

const forgetDatabase = (pending) => {
  if (databasePromise === pending) databasePromise = undefined;
};

const openDatabase = () => {
  if (!databasePromise) {
    const limit = openedBefore ? OPEN_LIMIT_MS : FIRST_OPEN_LIMIT_MS;
    openedBefore = true;
    const pending = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(error);
      };
      const timeout = setTimeout(() => fail(new StorageTimeoutError("IndexedDB did not become available")), limit);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      request.onsuccess = () => {
        if (settled) {
          request.result?.close?.();
          return;
        }
        settled = true;
        clearTimeout(timeout);
        const db = request.result;
        // A connection the browser has closed is not kept.
        db.onclose = () => forgetDatabase(pending);
        db.onversionchange = () => {
          forgetDatabase(pending);
          db.close?.();
        };
        resolve(db);
      };
      request.onerror = () => fail(request.error || new Error("IndexedDB could not be opened"));
      request.onblocked = () => fail(new Error("IndexedDB is blocked"));
    });
    databasePromise = pending;
    pending.catch(() => forgetDatabase(pending));
  }
  return databasePromise;
};

/**
 * One transaction as a promise. `work` places its requests at once and settles
 * the promise; `progress` starts its time limit again. A kept connection that
 * turns out to be closed is opened again, once.
 */
const inTransaction = async (mode, work) => {
  let pending = openDatabase();
  let db = await pending;
  let transaction;
  try {
    transaction = db.transaction(STORE, mode);
  } catch (error) {
    if (error?.name !== "InvalidStateError") throw error;
    forgetDatabase(pending);
    pending = openDatabase();
    db = await pending;
    transaction = db.transaction(STORE, mode);
  }
  return new Promise((resolve, reject) => {
    let timer;
    let settled = false;
    const settle = (finish) => (value) => {
      settled = true;
      clearTimeout(timer);
      finish(value);
    };
    const giveUp = () => {
      // An abort that comes too late changes nothing: what is committed after
      // all is joined with the waiting change like any other stored value.
      try { transaction.abort(); } catch { /* already finishing */ }
      forgetDatabase(pending);
      try { db.close?.(); } catch { /* already closed */ }
      settle(reject)(new StorageTimeoutError("The browser's database did not answer"));
    };
    const progress = () => {
      if (settled) return;
      clearTimeout(timer);
      timer = setTimeout(giveUp, TRANSACTION_LIMIT_MS);
    };
    progress();
    try {
      work(transaction, { resolve: settle(resolve), reject: settle(reject), progress });
    } catch (error) {
      settle(reject)(error);
    }
  });
};

const withStore = (mode, action) => inTransaction(mode, (transaction, { resolve, reject }) => {
  const request = action(transaction.objectStore(STORE));
  let result;
  request.onsuccess = () => {
    result = request.result;
  };
  request.onerror = () => reject(request.error);
  transaction.oncomplete = () => resolve(result);
  transaction.onerror = () => reject(transaction.error);
  transaction.onabort = () => reject(transaction.error || new Error("Storage transaction was aborted"));
});

/** Several stored records from one moment, as a function from key to value. */
const readStoredRecords = (keys) => inTransaction("readonly", (transaction, { resolve, reject }) => {
  const store = transaction.objectStore(STORE);
  const requests = new Map(keys.map((key) => [key, store.get(key)]));
  requests.forEach((request) => {
    request.onerror = () => reject(request.error || new Error("The stored record could not be read"));
  });
  transaction.oncomplete = () => resolve((key) => requests.get(key)?.result);
  transaction.onerror = () => reject(transaction.error || new Error("The stored records could not be read"));
  transaction.onabort = () => reject(transaction.error || new Error("The stored records could not be read"));
});

// A board is judged by its profile, so both are always read together.
const recordsNeededFor = (key, guardKey = "") => [...new Set([key, ...(isBoardKey(key) ? ["profile"] : []), ...(guardKey ? [guardKey] : [])])];

class StorageUpdaterError extends Error {
  constructor(cause) {
    super("The storage updater could not produce a value", { cause });
    this.name = "StorageUpdaterError";
  }
}

/**
 * Reads one owned record, joins the change that waits for it, and stores what
 * `updater` makes of both, in one transaction. The waiting entry is removed
 * after the commit. `replace` and `deleted` overwrite on purpose and don't join;
 * `recover` only takes the waiting entry over.
 */
const atomicOwnedMutation = (key, updater, { deleted = false, replace = false, recover = false, guardKey = "", guard = null } = {}) => inTransaction("readwrite", (transaction, { resolve, reject, progress }) => {
  const store = transaction.objectStore(STORE);
  const ledgerRequest = store.get(STORAGE_BUDGET_LEDGER_KEY);
  const recordRequests = new Map(recordsNeededFor(key, guardKey).map((name) => [name, store.get(name)]));
  const readStored = (name) => recordRequests.get(name).result;
  let unread = recordRequests.size + 1;
  let scanStarted = false;
  let mutationStarted = false;
  let nextValue;
  let committedLedger;
  let applied = false;
  let entry;
  let explicitError;

  const fail = (error) => {
    explicitError = error;
    try { transaction.abort?.(); } catch { /* already aborting */ }
    reject(explicitError);
  };
  const failInput = (error) => fail(error instanceof StorageBudgetError ? error : new StorageUpdaterError(error));

  const commit = (currentLedger) => {
    if (mutationStarted) return;
    mutationStarted = true;
    let journal;
    let guardValue;
    let currentValue;
    try {
      journal = readFallback();
      // Another tab's reset or restore waits there. It replaces the database,
      // so this change belongs into it.
      if (hasAuthoritativeSnapshot(journal)) throw new Error("A replacement of all data is waiting");
      if (guard) guardValue = joinWaiting(guardKey, journal, readStored);
      if (!deleted && !replace) currentValue = joinWaiting(key, journal, readStored);
    } catch (error) {
      fail(error);
      return;
    }
    try {
      if (guard && !guard(guardValue)) {
        nextValue = currentValue;
        return;
      }
      entry = journal[key];
      const storedValue = readStored(key);
      nextValue = deleted ? undefined : updater(currentValue);
      applied = true;
      const removed = deleted || (recover && nextValue === undefined);
      if (recover && nextValue === storedValue) return;
      committedLedger = nextLedgerForRecord(currentLedger, key, nextValue, removed);
      if (removed) store.delete(key);
      else store.put(nextValue, key);
      store.put(committedLedger, STORAGE_BUDGET_LEDGER_KEY);
    } catch (error) {
      failInput(error);
    }
  };

  // The mirrored ledger in the fallback journal only gives way to a newer one,
  // and a change that waited there has raised its revision.
  const newestLedgerRevision = () => Math.max(
    normalizeBudgetLedger(ledgerRequest.result)?.revision || 0,
    budgetLedgerCache?.revision || 0,
    normalizeBudgetLedger(readFallback()[STORAGE_BUDGET_LEDGER_KEY])?.revision || 0,
  );

  const rebuildFromStore = () => {
    if (scanStarted) return;
    scanStarted = true;
    progress();
    const keysRequest = store.getAllKeys();
    const valuesRequest = store.getAll();
    let keysReady = false;
    let valuesReady = false;
    const finish = () => {
      if (!keysReady || !valuesReady) return;
      try {
        const records = {};
        keysRequest.result.forEach((storedKey, index) => {
          if (!isInternalStorageKey(storedKey)) records[storedKey] = valuesRequest.result[index];
        });
        commit(makeBudgetLedgerFromRecords(records, newestLedgerRevision()));
      } catch (error) {
        failInput(error);
      }
    };
    keysRequest.onsuccess = () => { keysReady = true; finish(); };
    valuesRequest.onsuccess = () => { valuesReady = true; finish(); };
    keysRequest.onerror = () => reject(keysRequest.error || new Error("The storage budget ledger could not be rebuilt"));
    valuesRequest.onerror = () => reject(valuesRequest.error || new Error("The storage budget ledger could not be rebuilt"));
  };

  const inspect = () => {
    unread -= 1;
    if (unread || mutationStarted || scanStarted) return;
    const ledger = normalizeBudgetLedger(ledgerRequest.result);
    if (!ledger) {
      rebuildFromStore();
      return;
    }
    try {
      const storedValue = readStored(key);
      const ledgerHasRecord = hasOwn(ledger.recordBytes, key);
      const storeHasRecord = storedValue !== undefined;
      const targetMatches = ledgerHasRecord === storeHasRecord
        && (!storeHasRecord || ledger.recordBytes[key] === jsonBytes(storedValue));
      if (!targetMatches) rebuildFromStore();
      else commit({ ...ledger, revision: newestLedgerRevision() });
    } catch (error) {
      failInput(error);
    }
  };

  ledgerRequest.onsuccess = inspect;
  ledgerRequest.onerror = () => reject(ledgerRequest.error || new Error("The storage budget ledger could not be read"));
  recordRequests.forEach((request) => {
    request.onsuccess = inspect;
    request.onerror = () => reject(request.error || new Error("The stored record could not be read"));
  });
  transaction.oncomplete = () => {
    if (committedLedger) {
      cacheBudgetLedger(committedLedger);
      mirrorBudgetLedger(committedLedger);
    }
    if (applied) removeFallbackEntry(key, entry);
    rememberRecord(key, nextValue);
    resolve({ applied, value: nextValue, ledger: committedLedger });
  };
  transaction.onerror = () => reject(explicitError || transaction.error || new Error("Storage mutation failed"));
  transaction.onabort = () => reject(explicitError || transaction.error || new Error("Storage mutation was aborted"));
});

/**
 * What a record is for this tab, and the version that is built on. `readStored`
 * is null while the database can't be read: then the waiting change counts,
 * else the last value this tab read or saved. `unread`: neither is there, but
 * the record list says that something is stored. `blind`: this tab hasn't even
 * looked, so what it shows can't be built on.
 */
const currentRecord = (key, journal, readStored) => {
  if (hasAuthoritativeSnapshot(journal)) return { value: visibleFallbackEntries(journal)[key] };
  const waiting = hasOwn(journal, key) ? unwrapFallbackEntry(journal[key]) : null;
  if (readStored) {
    try {
      return { value: joinWaiting(key, journal, readStored), basedOn: versionOf(readStored(key)) };
    } catch {
      // It can't be joined: it stays, and further changes are added to it.
    }
  }
  if (waiting) return { value: waiting.deleted ? undefined : waiting.value, basedOn: waiting.basedOn };
  const value = lastSeen.get(key);
  if (value !== undefined) return { value, basedOn: versionOf(value) };
  const unread = hasOwn(fallbackBudgetLedger(journal)?.recordBytes || {}, key);
  return { value: undefined, basedOn: unread ? undefined : null, unread, blind: unread && !lastSeen.has(key) };
};

const readUnlessTimedOut = (keys, databaseError) => databaseError instanceof StorageTimeoutError
  ? Promise.resolve(null)
  : readStoredRecords(keys).catch(() => null);

/**
 * Puts a change aside that the database did not take. The read is the last
 * thing awaited: from looking at the waiting entry to writing the new one
 * nothing else runs in this process. A tab in another process can still write
 * in between; `changeFallback` narrows that gap and does not close it.
 */
const journalOwnedMutation = async (key, updater, databaseError, { deleted = false, replace = false, guardKey = "", guard = null } = {}) => {
  const readStored = await readUnlessTimedOut(recordsNeededFor(key, guardKey), databaseError);
  let result;
  persistFallbackOwnedMutation(key, (journal) => {
    const current = currentRecord(key, journal, readStored);
    if (guard) {
      const guardRecord = currentRecord(guardKey, journal, readStored);
      if (guardRecord.unread) throw new StorageReadError(databaseError);
      if (!guard(guardRecord.value)) {
        result = { applied: false, value: current.value };
        return null;
      }
    }
    if (current.blind && !replace && !deleted) throw new StorageReadError(databaseError);
    const value = deleted ? undefined : updater(current.value);
    result = { applied: true, value };
    return {
      value,
      deleted,
      origin: {
        basedOn: current.basedOn,
        profileGeneration: isBoardKey(key) ? versionOf(currentRecord("profile", journal, readStored).value)?.generation : undefined,
      },
    };
  }, databaseError);
  if (result.applied) rememberRecord(key, result.value);
  return result;
};

/** Changes one owned record in the database or, if that fails, in the journal. */
const changeOwnedRecord = async (key, updater, options = {}) => {
  try {
    return await atomicOwnedMutation(key, updater, options);
  } catch (databaseError) {
    if (databaseError instanceof StorageBudgetError) throw databaseError;
    if (databaseError instanceof StorageUpdaterError) throw databaseError.cause;
    return journalOwnedMutation(key, updater, databaseError, options);
  }
};

const replaceDatabaseEntries = async (entries, { enforceBudget = false, fallbackOverlay = null, currentSnapshot = null, stillWanted = null } = {}) => {
  const safeEntries = publicEntries(entries);
  const committedLedger = await inTransaction("readwrite", (transaction, { resolve, reject, progress }) => {
    const store = transaction.objectStore(STORE);
    let nextLedger;
    let explicitError;

    const writeReplacement = (currentRecords = null, currentRevision = 0) => {
      try {
        nextLedger = makeBudgetLedgerFromRecords(safeEntries, currentRevision + 1);
        if (enforceBudget) {
          const currentLedger = makeBudgetLedgerFromRecords(currentRecords || {}, currentRevision);
          assertOwnedDataBudgetTransition(currentLedger, nextLedger);
        }
        // A large restore may take longer than one save: every record that is
        // written shows that the database is still at work.
        store.clear().onsuccess = progress;
        Object.entries(safeEntries).forEach(([key, value]) => { store.put(value, key).onsuccess = progress; });
        store.put(nextLedger, STORAGE_BUDGET_LEDGER_KEY);
      } catch (error) {
        explicitError = error;
        try { transaction.abort?.(); } catch { /* already aborting */ }
        reject(error);
      }
    };

    if (!enforceBudget) {
      // Asked inside the transaction, when no other write can come between.
      const turn = store.get(STORAGE_BUDGET_LEDGER_KEY);
      turn.onsuccess = () => {
        if (!stillWanted || stillWanted()) {
          writeReplacement(null, Math.max(budgetLedgerCache?.revision || 0, normalizeBudgetLedger(turn.result)?.revision || 0));
          return;
        }
        explicitError = new Error("The waiting replacement was already taken over");
        try { transaction.abort?.(); } catch { /* already aborting */ }
        reject(explicitError);
      };
      turn.onerror = () => reject(turn.error || new Error("Storage replacement failed"));
    } else {
      const keysRequest = store.getAllKeys();
      const valuesRequest = store.getAll();
      let keysReady = false;
      let valuesReady = false;
      const finish = () => {
        if (!keysReady || !valuesReady) return;
        const currentRecords = {};
        let currentRevision = 0;
        keysRequest.result.forEach((key, index) => {
          if (key === STORAGE_BUDGET_LEDGER_KEY) {
            currentRevision = normalizeBudgetLedger(valuesRequest.result[index])?.revision || 0;
          } else if (!isInternalStorageKey(key)) currentRecords[key] = valuesRequest.result[index];
        });
        currentRevision = Math.max(
          currentRevision,
          budgetLedgerCache?.revision || 0,
          normalizeBudgetLedger(fallbackOverlay?.[STORAGE_BUDGET_LEDGER_KEY])?.revision || 0,
        );
        if (currentSnapshot) {
          Object.keys(currentRecords).forEach((key) => delete currentRecords[key]);
          Object.assign(currentRecords, publicEntries(currentSnapshot));
        } else if (fallbackOverlay) {
          Object.entries(fallbackOverlay).forEach(([key, entry]) => {
            if (isInternalStorageKey(key)) return;
            const candidate = unwrapFallbackEntry(entry);
            if (candidate.deleted) delete currentRecords[key];
            else currentRecords[key] = candidate.value;
          });
        }
        writeReplacement(currentRecords, currentRevision);
      };
      keysRequest.onsuccess = () => { progress(); keysReady = true; finish(); };
      valuesRequest.onsuccess = () => { progress(); valuesReady = true; finish(); };
      keysRequest.onerror = () => reject(keysRequest.error || new Error("Stored keys could not be inspected before replacement"));
      valuesRequest.onerror = () => reject(valuesRequest.error || new Error("Stored records could not be inspected before replacement"));
    }
    transaction.oncomplete = () => resolve(nextLedger);
    transaction.onerror = () => reject(explicitError || transaction.error || new Error("Storage replacement failed"));
    transaction.onabort = () => reject(explicitError || transaction.error || new Error("Storage replacement was aborted"));
  });
  cacheBudgetLedger(committedLedger);
  mirrorBudgetLedger(committedLedger);
  return committedLedger;
};

const sameJournal = (left, right) => {
  const text = (entries) => JSON.stringify({ ...entries, [STORAGE_BUDGET_LEDGER_KEY]: undefined });
  return text(left) === text(right);
};

/**
 * Carries out the reset or restore that waits in the journal. Only while it is
 * still the one that was read: another tab may have carried it out and saved
 * on, or put further work aside with it.
 */
const reconcileAuthoritativeSnapshot = async (fallback) => {
  const snapshot = visibleFallbackEntries(fallback);
  rememberOnly(snapshot);
  await replaceDatabaseEntries(snapshot, { stillWanted: () => sameJournal(readFallback(), fallback) });
  const ledger = budgetLedgerCache || makeBudgetLedgerFromRecords(snapshot);
  changeFallback((entries) => sameJournal(entries, fallback) ? { [STORAGE_BUDGET_LEDGER_KEY]: ledger } : null);
};

/** What waits in the journal after the replacement in it was carried out, if it could be. */
const settleAuthoritativeSnapshot = async (fallback) => {
  if (!hasAuthoritativeSnapshot(fallback)) return fallback;
  try {
    await reconcileAuthoritativeSnapshot(fallback);
  } catch {
    // The authoritative snapshot remains the source of truth until the full
    // clear-and-replace transaction can be committed atomically.
  }
  return readFallback();
};

export const getData = async (key) => {
  if (isInternalStorageKey(key)) return undefined;
  const fallback = await settleAuthoritativeSnapshot(readFallback());
  if (hasAuthoritativeSnapshot(fallback)) return visibleFallbackEntries(fallback)[key];
  const hasFallback = hasOwn(fallback, key);
  if (isOwnedDataKey(key)) {
    let databaseError;
    if (hasFallback) {
      // Take the waiting change over before answering.
      try {
        return (await atomicOwnedMutation(key, (value) => value, { recover: true })).value;
      } catch (error) {
        // It stays in the journal for the next attempt.
        databaseError = error;
      }
    }
    const readStored = await readUnlessTimedOut(recordsNeededFor(key), databaseError);
    const { value, unread } = currentRecord(key, readFallback(), readStored);
    if (unread) throw new StorageReadError(databaseError);
    rememberRecord(key, value);
    return value;
  }
  try {
    const stored = await withStore("readonly", (store) => store.get(key));
    if (!hasFallback) return stored;

    // A fallback entry only remains when a newer IndexedDB mutation failed.
    // Reconcile it before trusting the older IndexedDB value, preventing data
    // from appearing to roll back after a transient Safari storage failure.
    const candidate = unwrapFallbackEntry(fallback[key]);
    try {
      await withStore("readwrite", (store) => candidate.deleted ? store.delete(key) : store.put(candidate.value, key));
      removeFallbackEntry(key, fallback[key]);
    } catch {
      // Keep the journal entry for the next recovery attempt.
    }
    return candidate.deleted ? undefined : candidate.value;
  } catch {
    if (!hasFallback) return undefined;
    const candidate = unwrapFallbackEntry(fallback[key]);
    return candidate.deleted ? undefined : candidate.value;
  }
};

export const setData = async (key, value) => {
  if (isInternalStorageKey(key)) throw new TypeError("Reserved storage metadata cannot be changed directly");
  const fallback = readFallback();
  if (hasAuthoritativeSnapshot(fallback)) {
    if (isOwnedDataKey(key)) {
      persistFallbackOwnedMutation(key, () => ({ value }));
      rememberRecord(key, value);
    } else if (!putAside(key, makeFallbackEntry(value))) throw new Error("Persistent browser storage is unavailable");
    try {
      await reconcileAuthoritativeSnapshot(readFallback());
    } catch {
      // Keep the entire replacement snapshot journaled; a partial database
      // write would allow records removed by reset/restore to resurrect.
    }
    return key;
  }
  if (isOwnedDataKey(key)) {
    await changeOwnedRecord(key, () => value, { replace: true });
    return key;
  }
  try {
    const result = await withStore("readwrite", (store) => store.put(value, key));
    removeFallbackEntry(key, fallback[key]);
    return result;
  } catch (databaseError) {
    if (!putAside(key, makeFallbackEntry(value))) throw new Error("Persistent browser storage is unavailable", { cause: databaseError });
    return key;
  }
};

/**
 * Atomically read, transform, and replace one record when IndexedDB is
 * available. Read/write transactions are serialized by the browser, which is
 * important for cross-tab profile reconciliation: a later tab sees the value
 * committed by an earlier tab before it computes its merge.
 *
 * The updater must be synchronous and side-effect free. When IndexedDB is
 * unavailable we retain the existing journal-backed fallback; the app's
 * BroadcastChannel/storage-event reconciliation closes races in that mode.
 */
export const updateData = async (key, updater) => {
  if (typeof updater !== "function") throw new TypeError("updateData requires an updater function");
  if (isInternalStorageKey(key)) throw new TypeError("Reserved storage metadata cannot be changed directly");
  const pendingFallback = readFallback();
  if (hasAuthoritativeSnapshot(pendingFallback)) {
    const currentValue = visibleFallbackEntries(pendingFallback)[key];
    const nextValue = updater(currentValue);
    await setData(key, nextValue);
    return nextValue;
  }
  if (isOwnedDataKey(key)) return (await changeOwnedRecord(key, updater)).value;
  try {
    return await inTransaction("readwrite", (transaction, { resolve, reject }) => {
      const store = transaction.objectStore(STORE);
      const readRequest = store.get(key);
      let nextValue;

      readRequest.onsuccess = () => {
        try {
          nextValue = updater(readRequest.result);
          store.put(nextValue, key);
        } catch (error) {
          transaction.abort();
          reject(error);
        }
      };
      readRequest.onerror = () => reject(readRequest.error);
      transaction.oncomplete = () => {
        removeFallbackEntry(key, pendingFallback[key]);
        resolve(nextValue);
      };
      transaction.onerror = () => reject(transaction.error || new Error("Storage update failed"));
      transaction.onabort = () => reject(transaction.error || new Error("Storage update was aborted"));
    });
  } catch (databaseError) {
    // This path cannot provide a transactional localStorage compare-and-swap.
    // It is intentionally paired with cross-tab message reconciliation in App.
    const currentValue = await getData(key);
    let nextValue;
    try {
      nextValue = updater(currentValue);
    } catch (updaterError) {
      throw updaterError;
    }
    try {
      await setData(key, nextValue);
      return nextValue;
    } catch (fallbackError) {
      throw new Error("The atomic storage update could not be persisted", { cause: fallbackError || databaseError });
    }
  }
};

/**
 * Atomically updates one record only while a second record satisfies `guard`.
 * Both reads and the optional write share one IndexedDB read/write transaction,
 * so a reset/restore of the profile and a whiteboard save have a defined order:
 * either the board commits before the replacement (and is cleared by it), or it
 * observes the new profile generation and is rejected.
 */
export const updateDataGuarded = async (key, guardKey, guard, updater) => {
  if (typeof guard !== "function" || typeof updater !== "function") {
    throw new TypeError("updateDataGuarded requires guard and updater functions");
  }
  if (isInternalStorageKey(key) || isInternalStorageKey(guardKey)) throw new TypeError("Reserved storage metadata cannot be changed directly");
  const pendingFallback = readFallback();
  if (hasAuthoritativeSnapshot(pendingFallback)) {
    const snapshot = visibleFallbackEntries(pendingFallback);
    if (!guard(snapshot[guardKey])) return { applied: false, value: snapshot[key] };
    const nextValue = updater(snapshot[key]);
    await setData(key, nextValue);
    return { applied: true, value: nextValue };
  }

  if (isOwnedDataKey(key)) {
    // Changes that wait in the journal are joined before the guard looks.
    const { applied, value } = await changeOwnedRecord(key, updater, { guardKey, guard });
    return { applied, value };
  }

  // Reconcile an outstanding journal entry before opening the guarded
  // transaction; otherwise it could inspect an older IndexedDB generation.
  if (hasOwn(pendingFallback, guardKey)) await getData(guardKey);
  if (hasOwn(pendingFallback, key)) await getData(key);

  let updaterFailure;
  try {
    return await inTransaction("readwrite", (transaction, { resolve, reject }) => {
      const store = transaction.objectStore(STORE);
      const valueRequest = store.get(key);
      const guardRequest = store.get(guardKey);
      let valueReady = false;
      let guardReady = false;
      let currentValue;
      let guardValue;
      let nextValue;
      let applied = false;
      let evaluated = false;

      const evaluate = () => {
        if (evaluated || !valueReady || !guardReady) return;
        evaluated = true;
        try {
          if (!guard(guardValue)) return;
          nextValue = updater(currentValue);
          applied = true;
          store.put(nextValue, key);
        } catch (error) {
          updaterFailure = error;
          transaction.abort();
        }
      };
      valueRequest.onsuccess = () => {
        currentValue = valueRequest.result;
        valueReady = true;
        evaluate();
      };
      guardRequest.onsuccess = () => {
        guardValue = guardRequest.result;
        guardReady = true;
        evaluate();
      };
      valueRequest.onerror = () => reject(valueRequest.error);
      guardRequest.onerror = () => reject(guardRequest.error);
      transaction.oncomplete = () => {
        if (applied) removeFallbackEntry(key, pendingFallback[key]);
        resolve({ applied, value: applied ? nextValue : currentValue });
      };
      transaction.onerror = () => reject(updaterFailure || transaction.error || new Error("Guarded storage update failed"));
      transaction.onabort = () => reject(updaterFailure || transaction.error || new Error("Guarded storage update was aborted"));
    });
  } catch (databaseError) {
    if (updaterFailure) throw updaterFailure;
    // localStorage cannot provide a multi-record transaction. The generation
    // check still prevents ordinary stale writes and the replacement event
    // fences the remaining narrow fallback race.
    const guardValue = await getData(guardKey);
    if (!guard(guardValue)) return { applied: false, value: await getData(key) };
    const value = await updateData(key, updater);
    return { applied: true, value };
  }
};

/** With `guard`, only if it accepts what is stored under `guardKey` when the record is removed. */
export const deleteData = async (key, { guardKey = "", guard = null } = {}) => {
  if (isInternalStorageKey(key)) throw new TypeError("Reserved storage metadata cannot be changed directly");
  const fallback = readFallback();
  if (hasAuthoritativeSnapshot(fallback)) {
    if (isOwnedDataKey(key)) {
      let applied = false;
      persistFallbackOwnedMutation(key, (journal) => {
        applied = !guard || Boolean(guard(visibleFallbackEntries(journal)[guardKey]));
        return applied ? { deleted: true } : null;
      });
      if (applied) rememberRecord(key, undefined);
    } else if (!putAside(key, undefined)) throw new Error("The deletion could not be persisted");
    try {
      await reconcileAuthoritativeSnapshot(readFallback());
    } catch {
      // Keep the authoritative snapshot for a later atomic reconciliation.
    }
    return undefined;
  }
  if (isOwnedDataKey(key)) {
    await changeOwnedRecord(key, () => undefined, { deleted: true, guardKey, guard });
    return undefined;
  }
  try {
    const result = await withStore("readwrite", (store) => store.delete(key));
    removeFallbackEntry(key, fallback[key]);
    return result;
  } catch (databaseError) {
    if (!putAside(key, makeFallbackEntry(undefined, true))) throw new Error("The deletion could not be persisted", { cause: databaseError });
    return undefined;
  }
};

/**
 * Every record, each joined with the change that waits for it. When the
 * database can't be read this throws a StorageReadError rather than leave a
 * record out. `lastSeen` (for the backup only) accepts what this tab last read
 * or saved instead, as long as that covers every record.
 */
export const getAllData = async ({ lastSeen: acceptLastSeen = false } = {}) => {
  const pending = readFallback();
  if (hasAuthoritativeSnapshot(pending)) {
    mirrorBudgetLedger(makeBudgetLedgerFromRecords(visibleFallbackEntries(pending), fallbackBudgetLedger(pending)?.revision || 0));
    const settled = await settleAuthoritativeSnapshot(readFallback());
    // Returning the snapshot (rather than stale IndexedDB records) preserves
    // the exact reset/restore result while storage is unavailable.
    if (hasAuthoritativeSnapshot(settled)) return visibleFallbackEntries(settled);
  }
  try {
    return await inTransaction("readonly", (transaction, { resolve, reject }) => {
      const store = transaction.objectStore(STORE);
      const keysRequest = store.getAllKeys();
      const valuesRequest = store.getAll();
      transaction.oncomplete = () => {
        const stored = new Map();
        let storedLedger = null;
        keysRequest.result.forEach((key, index) => {
          if (key === STORAGE_BUDGET_LEDGER_KEY) storedLedger = normalizeBudgetLedger(valuesRequest.result[index]);
          else if (!isInternalStorageKey(key)) stored.set(key, valuesRequest.result[index]);
        });
        const fallback = readFallback();
        const entries = {};
        new Set([...stored.keys(), ...Object.keys(fallback)]).forEach((key) => {
          if (isInternalStorageKey(key)) return;
          let value;
          if (isOwnedDataKey(key)) {
            ({ value } = currentRecord(key, fallback, (name) => stored.get(name)));
            rememberRecord(key, value);
          } else if (hasOwn(fallback, key)) {
            const candidate = unwrapFallbackEntry(fallback[key]);
            value = candidate.deleted ? undefined : candidate.value;
          } else value = stored.get(key);
          if (value !== undefined) entries[key] = value;
        });
        const fallbackLedger = normalizeBudgetLedger(fallback[STORAGE_BUDGET_LEDGER_KEY]);
        const logicalLedger = makeBudgetLedgerFromRecords(entries, Math.max(storedLedger?.revision || 0, fallbackLedger?.revision || 0));
        cacheBudgetLedger(logicalLedger);
        mirrorBudgetLedger(logicalLedger);
        resolve(entries);
      };
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error("The stored records could not be read"));
    });
  } catch (databaseError) {
    const fallback = readFallback();
    const stored = Object.keys(fallbackBudgetLedger(fallback)?.recordBytes || {});
    if (stored.length && !acceptLastSeen) throw new StorageReadError(databaseError);
    const entries = visibleFallbackEntries(fallback);
    if (acceptLastSeen) {
      new Set([...stored, ...lastSeen.keys()]).forEach((key) => {
        const { value, unread } = currentRecord(key, fallback, null);
        if (unread) throw new StorageReadError(databaseError);
        if (value !== undefined) entries[key] = value;
      });
    }
    return entries;
  }
};

/** Lightweight, non-sensitive byte inventory for Settings. The durable ledger
 * avoids serializing the learner's entire workspace again on memory-constrained
 * phones. Rejects with BUDGET_STATE_UNAVAILABLE when no ledger was measured
 * (issue #147), so callers show "Not measured" rather than an empty workspace. */
export const getStorageBudgetSummary = async () => {
  if (!budgetLedgerCache) await getAllData().catch(() => {});
  // Issue #147: a database that would not open leaves no ledger (Chrome's
  // cookie blocking), and an empty one would read as a measured empty
  // workspace, so Storage health is told it is not measured.
  if (!budgetLedgerCache) throw unknownBudgetError();
  const ledger = budgetLedgerCache;
  const recordBytes = { ...ledger.recordBytes };
  return {
    bytes: ledger.bytes,
    boardRecords: ledger.boardRecords,
    profileBytes: recordBytes.profile || 0,
    boardBytes: Object.entries(recordBytes).reduce((total, [key, value]) => key.startsWith("board:") ? total + value : total, 0),
    maximumBytes: MAX_OWNED_DATA_BYTES,
    maximumBoards: MAX_BOARD_RECORDS,
  };
};

const STUDY_DATA_PROBE_KEY = "__lumenStudyDataProbe";

/**
 * Whether IndexedDB, where study data lives, takes a write right now: one
 * readwrite transaction adds and removes a probe record and must commit.
 * Nothing is left behind and it never throws. In a browser that never stored
 * anything, getData() treats a blocked database as "nothing saved yet", so
 * Settings needs this positive check before it says study data is being saved
 * (issue #139).
 */
export const checkStudyDataStorage = async () => {
  try {
    await withStore("readwrite", (store) => {
      store.put(1, STUDY_DATA_PROBE_KEY);
      return store.delete(STUDY_DATA_PROBE_KEY);
    });
    return true;
  } catch {
    return false;
  }
};

export const replaceAllData = async (entries) => {
  const safeEntries = publicEntries(entries);
  const fallback = readFallback();
  try {
    await replaceDatabaseEntries(safeEntries, {
      enforceBudget: true,
      fallbackOverlay: hasAuthoritativeSnapshot(fallback) ? null : fallback,
      currentSnapshot: hasAuthoritativeSnapshot(fallback) ? visibleFallbackEntries(fallback) : null,
    });
    writeFallback({ [STORAGE_BUDGET_LEDGER_KEY]: budgetLedgerCache });
    rememberOnly(safeEntries);
    return undefined;
  } catch (databaseError) {
    if (databaseError instanceof StorageBudgetError) throw databaseError;
    const currentLedger = hasAuthoritativeSnapshot(fallback)
      ? makeBudgetLedgerFromRecords(visibleFallbackEntries(fallback), fallbackBudgetLedger(fallback)?.revision || 0)
      : fallbackLedgerForMutation(fallback);
    if (!currentLedger) throw unknownBudgetError();
    const nextLedger = makeBudgetLedgerFromRecords(safeEntries, currentLedger.revision + 1);
    assertOwnedDataBudgetTransition(currentLedger, nextLedger);
    const journal = {
      [AUTHORITATIVE_SNAPSHOT_KEY]: {
        version: 1,
        revision: createId(),
        updatedAt: new Date().toISOString(),
      },
      [STORAGE_BUDGET_LEDGER_KEY]: nextLedger,
      ...Object.fromEntries(Object.entries(safeEntries).map(([key, value]) => [key, makeFallbackEntry(value)])),
    };
    if (!writeFallback(journal, { keepRefused: false })) throw learnerError("BACKUP_NOT_STORED", "The imported backup could not be persisted", databaseError);
    cacheBudgetLedger(nextLedger);
    rememberOnly(safeEntries);
    return undefined;
  }
};

export const initialProfile = {
  version: PROFILE_VERSION,
  syncMeta: {
    revision: 0,
    updatedAt: "",
    writerId: "",
    generation: "",
    replacedAt: "",
    replacementReason: "",
    conflicts: [],
  },
  progress: {},
  readingPositions: {},
  bookmarks: [],
  personalNotes: {},
  clippings: [],
  mistakes: [],
  collections: [],
  trash: [],
  assessments: [],
  goals: {
    targetParts: [],
    targetDate: "",
    dailyMinutes: 0,
  },
  activity: [],
  revisions: [],
  annotations: [],
  reviewItems: [],
  reviewAttempts: [],
  reviewSessions: [],
  reviewSettings: {
    scheduler: "sm2",
    requestRetention: 0.9,
    dailyNewLimit: 10,
    dailyReviewLimit: 50,
    fsrsWeights: [],
  },
  backupMeta: {
    lastExportAt: "",
    lastImportAt: "",
    lastRecoveryAt: "",
    lastIntegrity: "",
  },
  aiTutorHistory: [],
  aiTutorHistoryTombstones: [],
  edits: {},
  customDocuments: [],
  deletedCustomDocumentIds: [],
  recent: [],
  lastDocumentId: "",
  settings: {
    theme: "system",
    fontScale: 1,
    lineHeight: 1.72,
    contentWidth: "comfortable",
    voiceURI: "",
    speechLanguage: "auto",
    speechRate: 1,
    speechPitch: 1,
    speechVolume: 1,
    speechScope: "document",
    keepScreenAwake: false,
    // Explicit no-AI preference (AI-002): when false, AI surfaces and their
    // configuration checks stay off until the learner re-enables them.
    aiFeaturesEnabled: true,
    // Durable Mac-tutor messages kept locally; 0 keeps history session-only.
    aiHistoryRetention: 50,
    // Saved library searches (SEARCH-001); recents stay device-local.
    savedSearches: [],
    // Narration pronunciation overrides (AUDIO-001): [{ term, spoken }].
    pronunciations: [],
    // Opt-in app-icon badge with today's due-review count (PLAN-002).
    dueBadgeEnabled: false,
    narrationAutoAdvance: false,
  },
};

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const finiteUnitRecord = (value) => Object.fromEntries(
  Object.entries(isRecord(value) ? value : {})
    .filter(([key, item]) => typeof key === "string" && Number.isFinite(Number(item)))
    .map(([key, item]) => [key, Math.max(0, Math.min(1, Number(item)))]),
);
const stringRecord = (value, maximumLength) => Object.fromEntries(
  Object.entries(isRecord(value) ? value : {})
    .filter(([key, item]) => typeof key === "string" && typeof item === "string")
    .map(([key, item]) => [key, maximumLength ? item.slice(0, maximumLength) : item]),
);
const uniqueStrings = (value, limit = 500) => [...new Set(Array.isArray(value) ? value.filter((item) => typeof item === "string") : [])].slice(0, limit);
// An attempt's schedule rule is sparse like board rotation: only a valid rule is
// written, so attempts recorded before #148 stay byte-identical and replay as rule 1.
const sparseScheduleRule = (value) => {
  const scheduleRule = normalizeScheduleRule(value, 0);
  return scheduleRule ? { scheduleRule } : {};
};

const sanitizeStructuredValue = (value, state = { nodes: 0 }, depth = 0) => {
  if (state.nodes >= 2_000 || depth > 6) return null;
  state.nodes += 1;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return value.slice(0, 20_000);
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => sanitizeStructuredValue(item, state, depth + 1));
  if (!isRecord(value)) return null;
  return Object.fromEntries(
    Object.entries(value).slice(0, 100).map(([key, item]) => [key.slice(0, 100), sanitizeStructuredValue(item, state, depth + 1)]),
  );
};

const normalizeAiTutorHistory = (value) => (Array.isArray(value) ? value : [])
  .slice(-50)
  .flatMap((message) => {
    if (!isRecord(message) || !["user", "assistant"].includes(message.role) || typeof message.content !== "string" || !message.content.trim()) return [];
    const citationSources = (Array.isArray(message.citationSources) ? message.citationSources : []).slice(0, 8).flatMap((source) => {
      if (!isRecord(source) || typeof source.id !== "string" || typeof source.title !== "string") return [];
      const original = isRecord(source.original) ? source.original : source;
      return [{
        id: source.id.slice(0, 240),
        title: source.title.slice(0, 200),
        section: typeof source.section === "string" ? source.section.slice(0, 200) : "",
        // Citation labels are stable for the lifetime of a tutor session and
        // can legitimately pass 99 after searching many different library
        // passages. Preserve the label so persisted [S#] links still resolve.
        citationNumber: Math.max(1, Math.min(9_999, Math.round(Number(source.citationNumber) || 1))),
        original: {
          id: typeof original.id === "string" ? original.id.slice(0, 240) : "",
          documentId: typeof original.documentId === "string" ? original.documentId.slice(0, 240) : "",
          slug: typeof original.slug === "string" ? original.slug.slice(0, 240) : "",
          title: typeof original.title === "string" ? original.title.slice(0, 200) : "",
          section: typeof (original.section ?? original.heading) === "string" ? (original.section ?? original.heading).slice(0, 200) : "",
          anchor: typeof original.anchor === "string" ? original.anchor.slice(0, 240) : "",
        },
      }];
    });
    const webSources = (Array.isArray(message.webSources) ? message.webSources : []).slice(0, 8).flatMap((source, index) => {
      if (!isRecord(source) || typeof source.title !== "string" || typeof source.url !== "string") return [];
      let url;
      try {
        const candidate = new URL(source.url);
        if (!["http:", "https:"].includes(candidate.protocol) || candidate.username || candidate.password) return [];
        candidate.hash = "";
        url = candidate.href.slice(0, 2_000);
      } catch {
        return [];
      }
      return [{
        index: Number.isSafeInteger(source.index) && source.index > 0 && source.index <= 99 ? source.index : index + 1,
        title: source.title.trim().slice(0, 300),
        url,
        snippet: typeof source.snippet === "string" ? source.snippet.trim().slice(0, 1_200) : "",
        source: typeof source.source === "string" ? source.source.trim().slice(0, 100) : "",
        publishedAt: typeof source.publishedAt === "string" ? source.publishedAt.trim().slice(0, 80) : "",
      }];
    }).filter((source) => source.title);
    const rawMemory = isRecord(message.conversationMemory) ? message.conversationMemory : null;
    const compactedMessages = Number.isSafeInteger(rawMemory?.compactedMessages)
      ? Math.max(0, Math.min(50, rawMemory.compactedMessages))
      : 0;
    const memorySummary = typeof rawMemory?.summary === "string" ? rawMemory.summary.trim().slice(0, 2_800) : "";
    const conversationMemory = compactedMessages && memorySummary ? { compactedMessages, summary: memorySummary } : null;
    const rawApproach = isRecord(message.approach) ? message.approach : null;
    const approachSummary = typeof rawApproach?.summary === "string" ? rawApproach.summary.trim().slice(0, 500) : "";
    const approachSteps = (Array.isArray(rawApproach?.steps) ? rawApproach.steps : [])
      .map((step) => typeof step === "string" ? step.trim().slice(0, 400) : "")
      .filter(Boolean)
      .slice(0, 6);
    const approach = approachSummary && approachSteps.length ? { summary: approachSummary, steps: approachSteps } : null;
    const rawUsage = isRecord(message.usage) ? message.usage : null;
    const usageKeys = ["inputTokens", "outputTokens", "totalTokens"];
    const usage = rawUsage && usageKeys.every((key) => Number.isSafeInteger(rawUsage[key]) && rawUsage[key] >= 0)
      ? Object.fromEntries(usageKeys.map((key) => [key, Math.min(rawUsage[key], 10_000_000)]))
      : null;
    const rawTrace = isRecord(message.retrievalTrace) ? message.retrievalTrace : null;
    const boundedCount = (candidate, maximum = 100_000) => Number.isSafeInteger(candidate)
      ? Math.max(0, Math.min(maximum, candidate))
      : null;
    const boundedRatio = (candidate) => Number.isFinite(candidate) ? Math.max(0, Math.min(1, candidate)) : null;
    const retrievalTrace = rawTrace ? {
      strategy: typeof (rawTrace.strategy ?? rawTrace.mode) === "string" ? (rawTrace.strategy ?? rawTrace.mode).trim().slice(0, 80) : "",
      summary: typeof rawTrace.summary === "string" ? rawTrace.summary.trim().slice(0, 500) : "",
      candidates: boundedCount(rawTrace.candidates ?? rawTrace.corpus?.documentsScanned),
      matchedDocuments: boundedCount(rawTrace.matchedDocuments ?? rawTrace.selection?.matchedDocuments),
      passages: boundedCount(rawTrace.passages ?? rawTrace.selection?.returnedPassages, 8),
      confidenceLevel: typeof (rawTrace.confidenceLevel ?? rawTrace.confidence?.level) === "string" ? (rawTrace.confidenceLevel ?? rawTrace.confidence.level).trim().slice(0, 40) : "",
      confidenceScore: boundedRatio(rawTrace.confidenceScore ?? rawTrace.confidence?.score),
      confidenceCoverage: boundedRatio(rawTrace.confidenceCoverage ?? rawTrace.confidence?.coverage),
      lexicalStrength: boundedRatio(rawTrace.lexicalStrength ?? rawTrace.confidence?.lexicalStrength),
      diversity: boundedRatio(rawTrace.diversity ?? rawTrace.confidence?.diversity),
      webFallbackRecommended: rawTrace.webFallbackRecommended === true || rawTrace.webFallback?.recommended === true,
      webFallbackCode: typeof (rawTrace.webFallbackCode ?? rawTrace.webFallback?.code) === "string" ? (rawTrace.webFallbackCode ?? rawTrace.webFallback.code).trim().slice(0, 80) : "",
      webFallbackReason: typeof (rawTrace.webFallbackReason ?? rawTrace.webFallback?.reason) === "string" ? (rawTrace.webFallbackReason ?? rawTrace.webFallback.reason).trim().slice(0, 240) : "",
      budgetTruncated: rawTrace.budgetTruncated === true || rawTrace.budget?.truncated === true,
      returnedBytes: boundedCount(rawTrace.returnedBytes ?? rawTrace.budget?.returnedBytes, 10_000_000),
      maximumBytes: boundedCount(rawTrace.maximumBytes ?? rawTrace.budget?.maximumBytes, 10_000_000),
    } : null;
    return [{
      id: typeof message.id === "string" && message.id ? message.id.slice(0, 200) : createId(),
      role: message.role,
      content: message.content.trim().slice(0, 40_000),
      mode: typeof message.mode === "string" ? message.mode.slice(0, 40) : "",
      createdAt: typeof message.createdAt === "string" && Number.isFinite(Date.parse(message.createdAt)) ? message.createdAt : new Date().toISOString(),
      requestId: typeof message.requestId === "string" ? message.requestId.slice(0, 240) : null,
      data: isRecord(message.data) || Array.isArray(message.data) ? sanitizeStructuredValue(message.data) : null,
      citationSources,
      webSources,
      webFallbackStatus: ["off", "armed", "not-needed", "searching", "used", "failed"].includes(message.webFallbackStatus)
        ? message.webFallbackStatus
        : "off",
      conversationMemory,
      retrievalTrace,
      approach,
      usage,
      responseProfile: ["fast", "balanced", "deep"].includes(message.responseProfile) ? message.responseProfile : "balanced",
      durationMs: Number.isFinite(message.durationMs) ? Math.max(0, Math.min(Math.round(message.durationMs), 315_000)) : null,
      incomplete: message.incomplete === true,
      truncated: message.truncated === true,
    }];
  });

const BOARD_TOOLS = new Set(["pen", "marker", "eraser", "line", "rectangle", "ellipse", "arrow", "text", "sticky"]);
export const normalizeBoardStrokes = (value) => (Array.isArray(value) ? value : [])
  .slice(0, 5_000)
  .filter((stroke) => isRecord(stroke) && Array.isArray(stroke.points))
  .map((stroke) => ({
    id: typeof stroke.id === "string" ? stroke.id.slice(0, 200) : createId(),
    tool: BOARD_TOOLS.has(stroke.tool) ? stroke.tool : "pen",
    color: typeof stroke.color === "string" && /^#[0-9a-f]{3,8}$/i.test(stroke.color) ? stroke.color : "#17283e",
    fill: typeof stroke.fill === "string" && /^#[0-9a-f]{3,8}$/i.test(stroke.fill) ? stroke.fill : "#fff1a8",
    width: Math.max(0.5, Math.min(100, Number(stroke.width) || 3)),
    fontSize: Math.max(12, Math.min(72, Number(stroke.fontSize) || 24)),
    text: typeof stroke.text === "string" ? stroke.text.slice(0, 10_000) : "",
    // Locked objects stay selectable but refuse mutation (BOARD-001).
    locked: stroke.locked === true,
    // Rotation is sparse: only written when non-zero, so legacy boards and
    // their backups stay byte-identical. Radians about the bounds center.
    ...(Number.isFinite(Number(stroke.rotation)) && Number(stroke.rotation) !== 0
      ? { rotation: Math.max(-Math.PI, Math.min(Math.PI, Number(stroke.rotation))) }
      : {}),
    points: stroke.points
      .slice(0, 20_000)
      .filter((point) => isRecord(point) && Number.isFinite(Number(point.x)) && Number.isFinite(Number(point.y)))
      .map((point) => ({ x: Math.max(0, Math.min(1, Number(point.x))), y: Math.max(0, Math.min(1, Number(point.y))) })),
  }))
  .filter((stroke) => stroke.points.length);

export const normalizeBoardDocument = (value) => {
  const fallbackPage = { id: createId(), name: "Page 1", objects: normalizeBoardStrokes(Array.isArray(value) ? value : []) };
  if (!isRecord(value) || !Array.isArray(value.pages)) return {
    version: 2,
    activePageId: fallbackPage.id,
    background: "grid",
    pages: [fallbackPage],
    syncMeta: { revision: 0, updatedAt: "", writerId: "", conflicts: [] },
  };
  const seen = new Set();
  // The editor ordinarily caps a board at 20 pages. A slightly wider storage
  // bound allows two tabs that each add the twentieth page concurrently to be
  // merged without silently discarding either page.
  const pages = value.pages.slice(0, 40).filter((page) => isRecord(page)).map((page, index) => {
    let id = typeof page.id === "string" && page.id && !seen.has(page.id) ? page.id.slice(0, 200) : createId();
    if (seen.has(id)) id = createId();
    seen.add(id);
    // Authoring size is sparse like rotation: legacy pages stay byte-identical
    // until the editor adopts the canvas they were drawn on (issue #55).
    const size = normalizePageSize(page.size);
    return {
      id,
      name: typeof page.name === "string" && page.name.trim() ? page.name.trim().slice(0, 60) : `Page ${index + 1}`,
      ...(size ? { size } : {}),
      objects: normalizeBoardStrokes(page.objects || page.strokes),
    };
  });
  if (!pages.length) pages.push(fallbackPage);
  return {
    version: 2,
    activePageId: pages.some((page) => page.id === value.activePageId) ? value.activePageId : pages[0].id,
    background: ["grid", "dots", "plain"].includes(value.background) ? value.background : "grid",
    pages,
    syncMeta: {
      revision: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round(Number(value.syncMeta?.revision) || 0))),
      updatedAt: typeof value.syncMeta?.updatedAt === "string" && Number.isFinite(Date.parse(value.syncMeta.updatedAt)) ? value.syncMeta.updatedAt : "",
      writerId: typeof value.syncMeta?.writerId === "string" ? value.syncMeta.writerId.slice(0, 200) : "",
      conflicts: (Array.isArray(value.syncMeta?.conflicts) ? value.syncMeta.conflicts : []).slice(-100).flatMap((conflict) => {
        if (!isRecord(conflict) || typeof conflict.id !== "string" || typeof conflict.kind !== "string") return [];
        return [{
          id: conflict.id.slice(0, 200),
          kind: conflict.kind.slice(0, 80),
          pageId: typeof conflict.pageId === "string" ? conflict.pageId.slice(0, 200) : "",
          objectId: typeof conflict.objectId === "string" ? conflict.objectId.slice(0, 200) : "",
          preservedId: typeof conflict.preservedId === "string" ? conflict.preservedId.slice(0, 200) : "",
          detectedAt: typeof conflict.detectedAt === "string" && Number.isFinite(Date.parse(conflict.detectedAt)) ? conflict.detectedAt : "",
        }];
      }),
    },
  };
};

export const normalizeProfile = (value) => {
  const input = isRecord(value) ? value : {};
  const rawSettings = isRecord(input.settings) ? input.settings : {};
  const numberWithin = (candidate, minimum, maximum, fallback) => {
    const numeric = Number(candidate);
    return Number.isFinite(numeric) ? Math.max(minimum, Math.min(maximum, numeric)) : fallback;
  };
  const seenCustomIds = new Set();
  const customDocuments = (Array.isArray(input.customDocuments) ? input.customDocuments : [])
    .filter((doc) => {
      if (!isRecord(doc) || typeof doc.id !== "string" || !doc.id.startsWith("custom/") || typeof doc.raw !== "string" || seenCustomIds.has(doc.id)) return false;
      seenCustomIds.add(doc.id);
      return true;
    })
    .slice(0, 500)
    .map((doc) => ({
      id: doc.id,
      title: typeof doc.title === "string" && doc.title.trim() ? doc.title.trim().slice(0, 180) : "Untitled note",
      raw: doc.raw,
      createdAt: typeof doc.createdAt === "string" ? doc.createdAt : new Date().toISOString(),
      updatedAt: typeof doc.updatedAt === "string" ? doc.updatedAt : (doc.createdAt || new Date().toISOString()),
      tags: uniqueStrings(doc.tags, 20).map((tag) => tag.slice(0, 40)),
      collectionId: typeof doc.collectionId === "string" ? doc.collectionId.slice(0, 200) : "",
      archived: Boolean(doc.archived),
      pinned: Boolean(doc.pinned),
    }));
  const validCustomIds = new Set(customDocuments.map((doc) => doc.id));
  const clippings = (Array.isArray(input.clippings) ? input.clippings : [])
    .filter((clip) => isRecord(clip) && typeof clip.documentId === "string" && typeof clip.text === "string")
    .slice(0, 2_000)
    .map((clip) => ({
      id: typeof clip.id === "string" ? clip.id : createId(),
      documentId: clip.documentId,
      // AI-tutor answers saved to the notebook are ordinary clippings with a
      // declared origin/title so the UI can label them as generated drafts.
      origin: clip.origin === "ai-tutor" ? "ai-tutor" : "",
      title: typeof clip.title === "string" ? clip.title.slice(0, 200) : "",
      text: clip.text.trim().slice(0, 4_000),
      note: typeof clip.note === "string" ? clip.note.slice(0, 4_000) : "",
      pinned: Boolean(clip.pinned),
      anchor: isRecord(clip.anchor) ? {
        quote: typeof clip.anchor.quote === "string" ? clip.anchor.quote.slice(0, 4_000) : "",
        prefix: typeof clip.anchor.prefix === "string" ? clip.anchor.prefix.slice(-160) : "",
        suffix: typeof clip.anchor.suffix === "string" ? clip.anchor.suffix.slice(0, 160) : "",
        start: Math.max(0, Number(clip.anchor.start) || 0),
        end: Math.max(0, Number(clip.anchor.end) || 0),
        headingId: typeof clip.anchor.headingId === "string" ? clip.anchor.headingId.slice(0, 300) : "",
        sourceHash: typeof clip.anchor.sourceHash === "string" ? clip.anchor.sourceHash.slice(0, 100) : "",
      } : null,
      createdAt: typeof clip.createdAt === "string" ? clip.createdAt : new Date().toISOString(),
      updatedAt: typeof clip.updatedAt === "string" ? clip.updatedAt : (clip.createdAt || new Date().toISOString()),
    }))
    .filter((clip) => clip.text);
  const annotations = (Array.isArray(input.annotations) ? input.annotations : [])
    .filter((annotation) => isRecord(annotation) && typeof annotation.documentId === "string" && typeof annotation.quote === "string")
    .slice(0, 5_000)
    .map((annotation) => ({
      id: typeof annotation.id === "string" ? annotation.id.slice(0, 200) : createId(),
      documentId: annotation.documentId.slice(0, 500),
      quote: annotation.quote.trim().slice(0, 4_000),
      prefix: typeof annotation.prefix === "string" ? annotation.prefix.slice(-160) : "",
      suffix: typeof annotation.suffix === "string" ? annotation.suffix.slice(0, 160) : "",
      start: Math.max(0, Number(annotation.start) || 0),
      end: Math.max(0, Number(annotation.end) || 0),
      headingId: typeof annotation.headingId === "string" ? annotation.headingId.slice(0, 300) : "",
      sourceHash: typeof annotation.sourceHash === "string" ? annotation.sourceHash.slice(0, 100) : "",
      color: ["gold", "coral", "teal", "violet"].includes(annotation.color) ? annotation.color : "gold",
      purpose: ["important", "question", "definition", "interview"].includes(annotation.purpose) ? annotation.purpose : "important",
      comment: typeof annotation.comment === "string" ? annotation.comment.slice(0, 4_000) : "",
      tags: uniqueStrings(annotation.tags, 20).map((tag) => tag.slice(0, 40)),
      createdAt: typeof annotation.createdAt === "string" ? annotation.createdAt : new Date().toISOString(),
      updatedAt: typeof annotation.updatedAt === "string" ? annotation.updatedAt : (annotation.createdAt || new Date().toISOString()),
    }))
    .filter((annotation) => annotation.quote);
  const reviewTypes = new Set(["basic", "cloze", "formula", "derivation", "compare", "debugging", "code-output", "production-scenario"]);
  // A card made from an AI clipping before issue #81 has no ai-draft tag,
  // only the clipping id. It gains the tag here, so its provenance survives
  // the clipping's deletion, a card export and a mistake it logs.
  const aiClips = aiClippingIds(clippings);
  const cardTags = (item) => {
    const tags = uniqueStrings(item.tags, 30).map((tag) => tag.slice(0, 40));
    const fromAiClip = typeof item.sourceClippingId === "string" && item.sourceClippingId !== "" && aiClips.has(item.sourceClippingId.slice(0, 200));
    return fromAiClip ? withAiDraftTag(tags).slice(0, 30) : tags;
  };
  const reviewItems = (Array.isArray(input.reviewItems) ? input.reviewItems : [])
    .filter((item) => isRecord(item) && typeof item.front === "string" && typeof item.back === "string")
    .slice(0, 10_000)
    .map((item) => ({
      id: typeof item.id === "string" ? item.id.slice(0, 200) : createId(),
      type: reviewTypes.has(item.type) ? item.type : "basic",
      front: item.front.trim().slice(0, 10_000),
      back: item.back.trim().slice(0, 20_000),
      documentId: typeof item.documentId === "string" ? item.documentId.slice(0, 500) : "",
      sourceAnnotationId: typeof item.sourceAnnotationId === "string" ? item.sourceAnnotationId.slice(0, 200) : "",
      sourceClippingId: typeof item.sourceClippingId === "string" ? item.sourceClippingId.slice(0, 200) : "",
      tags: cardTags(item),
      suspended: Boolean(item.suspended),
      archived: Boolean(item.archived),
      buriedOnDay: typeof item.buriedOnDay === "string" ? item.buriedOnDay.slice(0, 160) : "",
      dueAt: typeof item.dueAt === "string" && Number.isFinite(Date.parse(item.dueAt)) ? item.dueAt : new Date().toISOString(),
      intervalDays: numberWithin(item.intervalDays, 0, 36_500, 0),
      ease: numberWithin(item.ease, 1.3, 3.5, 2.5),
      repetitions: Math.round(numberWithin(item.repetitions, 0, 100_000, 0)),
      reviewCount: Math.round(numberWithin(item.reviewCount, 0, 1_000_000, item.lastReviewedAt ? Math.max(1, Number(item.repetitions) || 0) : 0)),
      lapses: Math.round(numberWithin(item.lapses, 0, 100_000, 0)),
      // FSRS-4.5 opt-in scheduler state; 0/empty means unseeded.
      stability: numberWithin(item.stability, 0, 36_500, 0),
      difficulty: numberWithin(item.difficulty, 0, 10, 0),
      fsrsState: ["", "learning", "review", "relearning"].includes(item.fsrsState) ? item.fsrsState : "",
      createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
      updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : (item.createdAt || new Date().toISOString()),
      lastReviewedAt: typeof item.lastReviewedAt === "string" && Number.isFinite(Date.parse(item.lastReviewedAt)) ? item.lastReviewedAt : "",
    }))
    .filter((item) => item.front && item.back);
  const reviewItemIds = new Set(reviewItems.map((item) => item.id));
  const reviewAttempts = (Array.isArray(input.reviewAttempts) ? input.reviewAttempts : [])
    .filter((attempt) => isRecord(attempt) && reviewItemIds.has(attempt.reviewItemId) && ["again", "hard", "good", "easy"].includes(attempt.rating))
    .slice(-50_000)
    .map((attempt) => ({
      id: typeof attempt.id === "string" ? attempt.id.slice(0, 200) : createId(),
      reviewItemId: attempt.reviewItemId,
      rating: attempt.rating,
      elapsedMs: Math.round(numberWithin(attempt.elapsedMs, 0, 3_600_000, 0)),
      reviewedAt: typeof attempt.reviewedAt === "string" ? attempt.reviewedAt : new Date().toISOString(),
      previousDueAt: typeof attempt.previousDueAt === "string" ? attempt.previousDueAt : "",
      nextDueAt: typeof attempt.nextDueAt === "string" ? attempt.nextDueAt : "",
      previousIntervalDays: numberWithin(attempt.previousIntervalDays, 0, 36_500, 0),
      nextIntervalDays: numberWithin(attempt.nextIntervalDays, 0, 36_500, 0),
      confidence: Math.round(numberWithin(attempt.confidence, 1, 5, 3)),
      sessionKind: ["new", "review", "crunch"].includes(attempt.sessionKind) ? attempt.sessionKind : "review",
      sessionKey: typeof attempt.sessionKey === "string" ? attempt.sessionKey.slice(0, 160) : "",
      crunch: Boolean(attempt.crunch),
      ...sparseScheduleRule(attempt.scheduleRule),
      previousState: isRecord(attempt.previousState) ? {
        dueAt: typeof attempt.previousState.dueAt === "string" ? attempt.previousState.dueAt : "",
        intervalDays: numberWithin(attempt.previousState.intervalDays, 0, 36_500, 0),
        ease: numberWithin(attempt.previousState.ease, 1.3, 3.5, 2.5),
        repetitions: Math.round(numberWithin(attempt.previousState.repetitions, 0, 100_000, 0)),
        reviewCount: Math.round(numberWithin(attempt.previousState.reviewCount, 0, 1_000_000, 0)),
        lapses: Math.round(numberWithin(attempt.previousState.lapses, 0, 100_000, 0)),
        stability: numberWithin(attempt.previousState.stability, 0, 36_500, 0),
        difficulty: numberWithin(attempt.previousState.difficulty, 0, 10, 0),
        fsrsState: ["", "learning", "review", "relearning"].includes(attempt.previousState.fsrsState) ? attempt.previousState.fsrsState : "",
        lastReviewedAt: typeof attempt.previousState.lastReviewedAt === "string" ? attempt.previousState.lastReviewedAt : "",
        updatedAt: typeof attempt.previousState.updatedAt === "string" ? attempt.previousState.updatedAt : "",
      } : null,
    }));
  const reviewSessions = (Array.isArray(input.reviewSessions) ? input.reviewSessions : [])
    .filter((session) => isRecord(session) && typeof session.id === "string" && /^\d{4}-\d{2}-\d{2}@/.test(session.id))
    .slice(-730)
    .map((session) => ({
      id: session.id.slice(0, 160),
      localDate: typeof session.localDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(session.localDate) ? session.localDate : session.id.slice(0, 10),
      timeZone: typeof session.timeZone === "string" ? session.timeZone.slice(0, 100) : "UTC",
      newIntroduced: Math.round(numberWithin(session.newIntroduced, 0, 100_000, 0)),
      reviewCompleted: Math.round(numberWithin(session.reviewCompleted, 0, 100_000, 0)),
      crunchCompleted: Math.round(numberWithin(session.crunchCompleted, 0, 100_000, 0)),
      reviewedItemIds: uniqueStrings(session.reviewedItemIds, 10_000).filter((id) => reviewItemIds.has(id)),
      createdAt: typeof session.createdAt === "string" ? session.createdAt : new Date().toISOString(),
      updatedAt: typeof session.updatedAt === "string" ? session.updatedAt : new Date().toISOString(),
    }));
  const rawReviewSettings = isRecord(input.reviewSettings) ? input.reviewSettings : {};

  const isoOr = (candidate, fallback) => (typeof candidate === "string" && Number.isFinite(Date.parse(candidate)) ? candidate : fallback);
  const seenIds = () => {
    const seen = new Set();
    return (id) => !seen.has(id) && (seen.add(id), true);
  };
  const freshCollectionIds = seenIds();
  const collections = (Array.isArray(input.collections) ? input.collections : [])
    .filter((entry) => isRecord(entry) && typeof entry.id === "string" && typeof entry.name === "string" && entry.name.trim() && freshCollectionIds(entry.id))
    .slice(0, 100)
    .map((entry) => ({
      id: entry.id.slice(0, 200),
      name: entry.name.trim().slice(0, 60),
      createdAt: isoOr(entry.createdAt, new Date().toISOString()),
      updatedAt: isoOr(entry.updatedAt, isoOr(entry.createdAt, new Date().toISOString())),
    }));
  const freshTrashIds = seenIds();
  const trash = (Array.isArray(input.trash) ? input.trash : [])
    .filter((entry) => isRecord(entry) && typeof entry.id === "string" && typeof entry.documentId === "string" && typeof entry.raw === "string" && freshTrashIds(entry.id))
    .sort((left, right) => String(right.deletedAt || "").localeCompare(String(left.deletedAt || "")))
    .slice(0, 100)
    .map((entry) => ({
      id: entry.id.slice(0, 200),
      documentId: entry.documentId.slice(0, 500),
      title: typeof entry.title === "string" && entry.title.trim() ? entry.title.trim().slice(0, 180) : "Untitled note",
      raw: entry.raw.slice(0, 2 * 1024 * 1024),
      tags: uniqueStrings(entry.tags, 20).map((tag) => tag.slice(0, 40)),
      collectionId: typeof entry.collectionId === "string" ? entry.collectionId.slice(0, 200) : "",
      deletedAt: isoOr(entry.deletedAt, new Date().toISOString()),
      updatedAt: isoOr(entry.updatedAt, isoOr(entry.deletedAt, new Date().toISOString())),
    }));
  const freshActivityIds = seenIds();
  const activity = (Array.isArray(input.activity) ? input.activity : [])
    .filter((entry) => isRecord(entry) && typeof entry.id === "string" && typeof entry.kind === "string" && freshActivityIds(entry.id))
    .sort((left, right) => String(right.at || "").localeCompare(String(left.at || "")))
    .slice(0, 500)
    .map((entry) => ({
      id: entry.id.slice(0, 200),
      at: isoOr(entry.at, new Date().toISOString()),
      kind: entry.kind.toLocaleLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40) || "event",
      label: typeof entry.label === "string" ? entry.label.slice(0, 200) : "",
      refId: typeof entry.refId === "string" ? entry.refId.slice(0, 500) : "",
      updatedAt: isoOr(entry.updatedAt, isoOr(entry.at, new Date().toISOString())),
    }));
  const freshRevisionIds = seenIds();
  const perDocumentRevisions = new Map();
  const revisions = (Array.isArray(input.revisions) ? input.revisions : [])
    .filter((entry) => isRecord(entry) && typeof entry.id === "string" && typeof entry.documentId === "string" && typeof entry.text === "string" && freshRevisionIds(entry.id))
    .sort((left, right) => String(right.savedAt || "").localeCompare(String(left.savedAt || "")))
    .filter((entry) => {
      const count = perDocumentRevisions.get(entry.documentId) || 0;
      if (count >= 5) return false;
      perDocumentRevisions.set(entry.documentId, count + 1);
      return true;
    })
    .slice(0, 60)
    .map((entry) => ({
      id: entry.id.slice(0, 200),
      documentId: entry.documentId.slice(0, 500),
      text: entry.text.slice(0, 400_000),
      label: typeof entry.label === "string" ? entry.label.slice(0, 120) : "",
      savedAt: isoOr(entry.savedAt, new Date().toISOString()),
      updatedAt: isoOr(entry.updatedAt, isoOr(entry.savedAt, new Date().toISOString())),
    }));

  return {
    ...initialProfile,
    version: PROFILE_VERSION,
    syncMeta: {
      revision: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.round(Number(input.syncMeta?.revision) || 0))),
      updatedAt: typeof input.syncMeta?.updatedAt === "string" && Number.isFinite(Date.parse(input.syncMeta.updatedAt)) ? input.syncMeta.updatedAt : "",
      writerId: typeof input.syncMeta?.writerId === "string" ? input.syncMeta.writerId.slice(0, 200) : "",
      generation: typeof input.syncMeta?.generation === "string" ? input.syncMeta.generation.slice(0, 200) : "",
      replacedAt: typeof input.syncMeta?.replacedAt === "string" && Number.isFinite(Date.parse(input.syncMeta.replacedAt)) ? input.syncMeta.replacedAt : "",
      replacementReason: ["reset", "restore"].includes(input.syncMeta?.replacementReason) ? input.syncMeta.replacementReason : "",
      conflicts: (Array.isArray(input.syncMeta?.conflicts) ? input.syncMeta.conflicts : []).slice(-100).flatMap((conflict) => {
        if (!isRecord(conflict) || typeof conflict.id !== "string") return [];
        return [{
          id: conflict.id.slice(0, 240),
          kind: typeof conflict.kind === "string" ? conflict.kind.slice(0, 80) : "concurrent-update",
          collection: typeof conflict.collection === "string" ? conflict.collection.slice(0, 80) : "profile",
          recordId: typeof conflict.recordId === "string" ? conflict.recordId.slice(0, 240) : "",
          preservedRecordId: typeof conflict.preservedRecordId === "string" ? conflict.preservedRecordId.slice(0, 240) : "",
          detectedAt: typeof conflict.detectedAt === "string" && Number.isFinite(Date.parse(conflict.detectedAt)) ? conflict.detectedAt : "",
        }];
      }),
    },
    progress: finiteUnitRecord(input.progress),
    readingPositions: finiteUnitRecord(input.readingPositions || input.progress),
    personalNotes: stringRecord(input.personalNotes, 100_000),
    edits: stringRecord(input.edits, 5 * 1024 * 1024),
    settings: {
      theme: ["system", "paper", "dark", "contrast"].includes(rawSettings.theme) ? rawSettings.theme : initialProfile.settings.theme,
      fontScale: numberWithin(rawSettings.fontScale, 0.85, 1.35, initialProfile.settings.fontScale),
      lineHeight: numberWithin(rawSettings.lineHeight, 1.45, 2, initialProfile.settings.lineHeight),
      contentWidth: ["focused", "comfortable", "wide"].includes(rawSettings.contentWidth) ? rawSettings.contentWidth : initialProfile.settings.contentWidth,
      voiceURI: typeof rawSettings.voiceURI === "string" ? rawSettings.voiceURI.slice(0, 500) : "",
      speechLanguage: typeof rawSettings.speechLanguage === "string" && /^(auto|[a-z]{2,3}(?:-[a-z0-9]{2,8})*)$/i.test(rawSettings.speechLanguage)
        ? rawSettings.speechLanguage.slice(0, 80)
        : initialProfile.settings.speechLanguage,
      speechRate: numberWithin(rawSettings.speechRate, 0.6, 1.6, initialProfile.settings.speechRate),
      speechPitch: numberWithin(rawSettings.speechPitch, 0.7, 1.3, initialProfile.settings.speechPitch),
      speechVolume: numberWithin(rawSettings.speechVolume, 0, 1, initialProfile.settings.speechVolume),
      speechScope: ["sentence", "section", "selection", "document"].includes(rawSettings.speechScope)
        ? rawSettings.speechScope
        : initialProfile.settings.speechScope,
      keepScreenAwake: Boolean(rawSettings.keepScreenAwake),
      dueBadgeEnabled: Boolean(rawSettings.dueBadgeEnabled),
      narrationAutoAdvance: rawSettings.narrationAutoAdvance === true,
      aiFeaturesEnabled: rawSettings.aiFeaturesEnabled !== false,
      aiHistoryRetention: [0, 10, 25, 50].includes(rawSettings.aiHistoryRetention)
        ? rawSettings.aiHistoryRetention
        : initialProfile.settings.aiHistoryRetention,
      savedSearches: [...new Set((Array.isArray(rawSettings.savedSearches) ? rawSettings.savedSearches : [])
        .filter((entry) => typeof entry === "string" && entry.trim())
        .map((entry) => entry.trim().slice(0, 120)))].slice(0, 20),
      pronunciations: (Array.isArray(rawSettings.pronunciations) ? rawSettings.pronunciations : [])
        .filter((entry) => isRecord(entry) && typeof entry.term === "string" && typeof entry.spoken === "string" && entry.term.trim() && entry.spoken.trim())
        .map((entry) => ({ term: entry.term.trim().slice(0, 60), spoken: entry.spoken.trim().slice(0, 120) }))
        .slice(0, 50),
    },
    bookmarks: uniqueStrings(input.bookmarks),
    customDocuments,
    deletedCustomDocumentIds: uniqueStrings(input.deletedCustomDocumentIds, 1_000).map((id) => id.slice(0, 500)),
    clippings,
    mistakes: normalizeMistakes(input.mistakes),
    assessments: normalizeAssessments(input.assessments),
    goals: {
      targetParts: [...new Set((Array.isArray(input.goals?.targetParts) ? input.goals.targetParts : [])
        .filter((part) => Number.isInteger(part) && part >= 1 && part <= 23))].slice(0, 23),
      targetDate: typeof input.goals?.targetDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.goals.targetDate) ? input.goals.targetDate : "",
      dailyMinutes: [0, 15, 30, 60].includes(input.goals?.dailyMinutes) ? input.goals.dailyMinutes : 0,
    },
    collections,
    trash,
    activity,
    revisions,
    annotations,
    reviewItems,
    reviewAttempts,
    reviewSessions,
    reviewSettings: {
      scheduler: ["sm2", "fsrs"].includes(rawReviewSettings.scheduler) ? rawReviewSettings.scheduler : "sm2",
      requestRetention: numberWithin(rawReviewSettings.requestRetention, 0.7, 0.97, 0.9),
      dailyNewLimit: Math.round(numberWithin(rawReviewSettings.dailyNewLimit, 1, 100, initialProfile.reviewSettings.dailyNewLimit)),
      dailyReviewLimit: Math.round(numberWithin(rawReviewSettings.dailyReviewLimit, 1, 500, initialProfile.reviewSettings.dailyReviewLimit)),
      // Calibrated FSRS weights (issue #16): exactly 17 finite numbers or
      // empty (= published defaults). Bounds are enforced by the optimizer.
      fsrsWeights: Array.isArray(rawReviewSettings.fsrsWeights)
        && rawReviewSettings.fsrsWeights.length === 17
        && rawReviewSettings.fsrsWeights.every((weight) => Number.isFinite(Number(weight)))
        ? rawReviewSettings.fsrsWeights.map((weight) => Math.round(Number(weight) * 1e4) / 1e4)
        : [],
    },
    backupMeta: {
      lastExportAt: typeof input.backupMeta?.lastExportAt === "string" && Number.isFinite(Date.parse(input.backupMeta.lastExportAt)) ? input.backupMeta.lastExportAt : "",
      lastImportAt: typeof input.backupMeta?.lastImportAt === "string" && Number.isFinite(Date.parse(input.backupMeta.lastImportAt)) ? input.backupMeta.lastImportAt : "",
      lastRecoveryAt: typeof input.backupMeta?.lastRecoveryAt === "string" && Number.isFinite(Date.parse(input.backupMeta.lastRecoveryAt)) ? input.backupMeta.lastRecoveryAt : "",
      lastIntegrity: ["SHA-256", "FNV-1A-64-INSECURE-FALLBACK"].includes(input.backupMeta?.lastIntegrity) ? input.backupMeta.lastIntegrity : "",
    },
    aiTutorHistory: normalizeAiTutorHistory(input.aiTutorHistory),
    aiTutorHistoryTombstones: uniqueStrings(input.aiTutorHistoryTombstones, 1_000).map((id) => id.slice(0, 200)),
    recent: uniqueStrings(input.recent, 50),
    lastDocumentId: typeof input.lastDocumentId === "string" && (input.lastDocumentId.startsWith("notes/") || validCustomIds.has(input.lastDocumentId)) ? input.lastDocumentId : "",
  };
};
