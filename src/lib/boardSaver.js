import { boardPayloadEqual, mergeBoardVersions } from "./boardSync.js";
import { normalizeBoardDocument, updateDataGuarded } from "./db.js";

/**
 * One opened board: the drawing as the learner sees it, and the stored version
 * it was built on. Once another board is opened, this one is `left` and keeps
 * its own last drawing until that is saved. `stopped`: its profile was reset or
 * restored, or its document deleted, so nothing more is saved for it.
 */
export const createBoardDraft = (documentId, board, profileGeneration = "") => ({
  documentId, profileGeneration, board, base: board, queued: false, left: false, stopped: false,
});
export const draftChanged = (draft) => !boardPayloadEqual(draft.board, draft.base);

/** Whether the stored profile still has this board. Checked inside the
 * transaction that saves it, so it also fences a save that began before a reset. */
const belongsTo = ({ documentId, profileGeneration }, profile) => {
  if ((profile?.syncMeta?.generation || "") !== profileGeneration) return false;
  if ((profile?.deletedCustomDocumentIds || []).includes(documentId)) return false;
  // Neither stored nor deleted: the note itself is still waiting to be saved.
  if (documentId.startsWith("custom/") && !(profile?.customDocuments || []).some((document) => document.id === documentId)) {
    throw new Error("The note of this board is not stored yet");
  }
  return true;
};

/**
 * Saves boards one after another. A save can take 8 seconds to fail, and the
 * learner draws on meanwhile. So each save takes the drawing and its base when
 * its turn comes, not when it was asked for.
 */
export const createBoardSaver = (update = updateDataGuarded) => {
  let queue = Promise.resolve();
  const underWay = new Map();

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

  return {
    /**
     * Resolves to what was stored, `committed`, or null if there was nothing to
     * save; `draft` is up to date then. Returns null if a save of this board
     * waits already: that one takes the latest drawing.
     */
    save(draft, writerId) {
      if (draft.queued) return null;
      draft.queued = true;
      const turn = queue.then(() => {
        draft.queued = false;
        return saveNow(draft, writerId);
      });
      queue = turn.catch(() => {});
      const { documentId } = draft;
      const done = queue.then(() => { if (underWay.get(documentId) === done) underWay.delete(documentId); });
      underWay.set(documentId, done);
      return turn;
    },
    /** Waits until no save of this document's board is under way. */
    async settled(documentId) {
      while (underWay.has(documentId)) await underWay.get(documentId);
    },
  };
};
