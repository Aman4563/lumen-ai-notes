import { boardPayloadEqual, mergeBoardVersions } from "./boardSync.js";
import { normalizeBoardDocument, updateDataGuarded } from "./db.js";
import { PROFILE_REPLACEMENT_EVENT } from "./profileSync.js";
import { createSaveRetry } from "./saveRetry.js";

/**
 * One opened board: the drawing as the learner sees it, the stored version it
 * was built on, and the profile it belongs to. Once another board is opened,
 * this one is `left` and keeps its own last drawing until that is saved.
 * `failed`: its last save failed and the drawing is still not stored.
 * `stopped`: its profile was reset or restored, or its document deleted, so
 * nothing more is saved for it.
 */
export const createBoardDraft = (documentId, board, profileGeneration = "") => ({
  documentId, profileGeneration, board, base: board, writerId: "", queued: false, saving: false, failed: false, told: false, left: false, stopped: false,
});
export const draftChanged = (draft) => !boardPayloadEqual(draft.board, draft.base);
/** While a save waits or is under way, the store may still get an older drawing. */
export const draftBusy = (draft) => draft.queued || draft.saving;

const isOf = ({ documentId, profileGeneration }, profile) => (profile?.syncMeta?.generation || "") === profileGeneration
  && !(profile?.deletedCustomDocumentIds || []).includes(documentId);

/** Whether the stored profile still has this board. Checked inside the
 * transaction that saves it, so it also fences a save that began before a reset. */
const belongsTo = (draft, profile) => {
  if (!isOf(draft, profile)) return false;
  const { documentId } = draft;
  // Neither stored nor deleted: the note itself is still waiting to be saved.
  if (documentId.startsWith("custom/") && !(profile?.customDocuments || []).some((document) => document.id === documentId)) {
    throw new Error("The note of this board is not stored yet");
  }
  return true;
};

/**
 * Saves boards one after another, and keeps the drawings of this page that are
 * not saved, until they are.
 *
 * A save can take 8 seconds to fail, and the learner draws on meanwhile. So each
 * save takes the drawing and its base when its turn comes, not when it was asked
 * for. A drawing that no store took stays here, never in the reserve store's
 * copy in memory: it is saved again, shown when its board is opened again, and
 * joined into every file made from the stored records.
 */
export const createBoardSaver = (update = updateDataGuarded) => {
  let queue = Promise.resolve();
  const underWay = new Map();
  // The open board, and every board that was left and is not saved yet.
  const drafts = new Map();
  const listeners = new Set();
  let replacing = false;
  let failing = false;
  let onLeftUnsaved = () => {};
  let onLeftStored = () => {};
  // The open board is tried again by the Whiteboard that shows it.
  const retry = createSaveRetry(() => leftDrafts().forEach((draft) => { if (draft.failed) saveQuietly(draft); }));
  const leftDrafts = () => [...drafts.values()].filter((draft) => draft.left);

  /** Forgets a board that was left and is done with, and says so if the state changed. */
  const review = (draft) => {
    const done = () => draft.stopped ? !replacing : !draftBusy(draft) && !draft.failed && !draftChanged(draft);
    if (draft.left && drafts.get(draft.documentId) === draft && done()) drafts.delete(draft.documentId);
    if (!leftDrafts().some(({ failed }) => failed)) retry.saved();
    const now = [...drafts.values()].some(({ failed, stopped }) => failed && !stopped);
    if (now === failing) return;
    failing = now;
    listeners.forEach((listener) => listener());
  };

  const saveNow = async (draft, writerId, earlier = { committed: null, conflicts: [] }) => {
    const { board: drawing, base } = draft;
    if (draft.stopped || boardPayloadEqual(drawing, base)) return earlier;
    let conflicts = [];
    const { applied, value } = await update(`board:${draft.documentId}`, "profile", (profile) => belongsTo(draft, profile), (stored) => {
      if (draft.stopped) throw new Error("The board's profile is being replaced");
      const merged = mergeBoardVersions(base, drawing, stored, { writerId });
      conflicts = merged.conflicts;
      return merged.board;
    });
    if (!applied) {
      draft.stopped = true;
      return earlier;
    }
    const committed = normalizeBoardDocument(value);
    draft.base = committed;
    if (boardPayloadEqual(draft.board, drawing)) draft.board = committed;
    else {
      const rebased = mergeBoardVersions(drawing, draft.board, committed, { advanceRevision: false, writerId });
      draft.board = rebased.board;
      conflicts = [...conflicts, ...rebased.conflicts];
    }
    const result = { committed, conflicts: [...earlier.conflicts, ...conflicts] };
    // The screen saves later edits of its own board; one that was left has nobody else.
    return draft.left ? saveNow(draft, writerId, result) : result;
  };

  const takeTurn = async (draft) => {
    draft.queued = false;
    draft.saving = true;
    try {
      const result = await saveNow(draft, draft.writerId);
      draft.failed = false;
      if (draft.left && result.committed) onLeftStored(draft.documentId, result.committed);
      return result;
    } catch (error) {
      draft.failed = !draft.stopped && draftChanged(draft);
      if (draft.failed && draft.left) {
        if (!draft.told) onLeftUnsaved(error);
        draft.told = true;
        retry.failed();
      }
      throw error;
    } finally {
      draft.saving = false;
      review(draft);
    }
  };

  const save = (draft, writerId = draft.writerId) => {
    draft.writerId = writerId;
    if (draft.queued) return null;
    draft.queued = true;
    const turn = queue.then(() => takeTurn(draft));
    queue = turn.catch(() => {});
    const { documentId } = draft;
    const done = queue.then(() => { if (underWay.get(documentId) === done) underWay.delete(documentId); });
    underWay.set(documentId, done);
    return turn;
  };
  const saveQuietly = (draft) => { save(draft)?.catch(() => { /* it stays in `drafts` */ }); };

  /** Resolves when no save of this board waits or is under way. */
  const settled = async (documentId) => {
    while (underWay.has(documentId)) await underWay.get(documentId);
  };

  return {
    /**
     * Resolves to what was stored, `committed`, or null if there was nothing to
     * save; `draft` is up to date then. Returns null if a save of this board
     * waits already: that one takes the latest drawing.
     */
    save,
    settled,
    /**
     * To be awaited before a board is read again: a save of it that is under way
     * ends first, and no new try changes the store between the read and `open`.
     */
    returnTo(documentId) {
      const kept = drafts.get(documentId);
      if (kept) kept.left = false;
      return settled(documentId);
    },
    /**
     * The draft of a board that was just read. A drawing kept for it is joined
     * with the stored board through its own base. It is dropped if its profile
     * was reset or restored, or its document deleted.
     */
    open(documentId, stored, profile) {
      const kept = drafts.get(documentId);
      if (!kept || (kept.stopped && !replacing) || !isOf(kept, profile)) {
        const draft = createBoardDraft(documentId, normalizeBoardDocument(stored), profile?.syncMeta?.generation || "");
        drafts.set(documentId, draft);
        review(draft);
        return draft;
      }
      kept.told = false;
      if (stored !== undefined) {
        const board = normalizeBoardDocument(stored);
        kept.board = draftChanged(kept) ? mergeBoardVersions(kept.base, kept.board, board, { advanceRevision: false, writerId: kept.writerId }).board : board;
        kept.base = board;
      }
      if (!draftChanged(kept)) kept.failed = false;
      review(kept);
      return kept;
    },
    /** The board is no longer shown. What is not saved of it is kept and tried again. */
    leave(documentId, writerId) {
      const draft = drafts.get(documentId);
      if (!draft) return;
      draft.left = true;
      draft.writerId = writerId;
      if (!draft.stopped && draftChanged(draft)) saveQuietly(draft);
      else review(draft);
    },
    /** What could not be saved of an open board is no longer on it. */
    undone(draft) {
      draft.failed = false;
      review(draft);
    },
    /**
     * Puts every drawing that is not saved into `records`. To be called in the
     * step in which they were read: a save that ends in between would make them
     * older than the drawing's base, and what they lack would count as deleted.
     * Nothing is stored. Returns "" if there was none, otherwise a text that
     * differs when one of them does.
     */
    join(records) {
      const unsaved = [];
      drafts.forEach((draft) => {
        if (draft.stopped || !isOf(draft, records.profile) || !draftChanged(draft)) return;
        const key = `board:${draft.documentId}`;
        records[key] = mergeBoardVersions(draft.base, draft.board, records[key], { advanceRevision: false, writerId: draft.writerId }).board;
        const { syncMeta: _syncMeta, ...drawing } = normalizeBoardDocument(draft.board);
        unsaved.push([key, drawing]);
      });
      return unsaved.length ? JSON.stringify(unsaved) : "";
    },
    /** Whether a drawing could not be saved and still is not. */
    failing: () => failing,
    /** Whether `profile` has a board whose drawing is not stored, tried or not. */
    unsaved: (profile) => [...drafts.values()].some((draft) => !draft.stopped && isOf(draft, profile) && (draftChanged(draft) || draftBusy(draft))),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Follows the page until the returned function is called. For boards that
     * were left: `onLeftUnsaved(error)` once for each that could not be saved,
     * `onLeftStored(documentId, board)` when one was stored. */
    listen({ page = document, network = window, ...handlers }) {
      ({ onLeftUnsaved, onLeftStored } = handlers);
      const stopRetry = retry.listen(page, network);
      const onReplacement = (event) => {
        replacing = event.detail?.phase !== "cancel";
        const all = [...drafts.values()];
        all.forEach((draft) => { draft.stopped = replacing; });
        all.forEach(review);
        if (!replacing) leftDrafts().forEach(saveQuietly);
      };
      network.addEventListener(PROFILE_REPLACEMENT_EVENT, onReplacement);
      return () => {
        stopRetry();
        network.removeEventListener(PROFILE_REPLACEMENT_EVENT, onReplacement);
      };
    },
  };
};

export const boardSaver = createBoardSaver();
