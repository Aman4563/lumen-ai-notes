import { safeSessionStorage } from "./safeStorage.js";

/**
 * On-device Lite's unsent question. Like the Mac tutor's draft it survives
 * leaving the page, a change of engine and a reload, in this tab only. It is
 * never written to the profile, a backup or localStorage, and the permission to
 * search the web is not part of it.
 */
const LITE_DRAFT_KEY = "lumen.ai.lite-draft.v1";

export const readLiteDraft = (storage = safeSessionStorage) => {
  let draft = null;
  try { draft = JSON.parse(storage.getItem(LITE_DRAFT_KEY) || "null"); } catch { /* not readable: an empty box */ }
  return {
    prompt: typeof draft?.prompt === "string" ? draft.prompt : "",
    modeId: typeof draft?.modeId === "string" ? draft.modeId : "",
  };
};

export const rememberLiteDraft = ({ prompt, modeId }, storage = safeSessionStorage) => {
  storage.setItem(LITE_DRAFT_KEY, JSON.stringify({ prompt, modeId }));
};

/**
 * What On-device Lite opens with when a question moves there from the Mac
 * tutor: the question with its cursor, below an unsent one that On-device Lite
 * already keeps. An empty box moves nothing, so what is kept stays as it is.
 */
export const questionForLite = (moved, kept) => {
  const draft = kept.prompt.trim();
  const question = moved.prompt.trim();
  if (!question && (draft || kept.modeId)) return { prompt: kept.prompt, modeId: kept.modeId || moved.modeId, focused: moved.focused };
  if (!draft || draft === question) return moved;
  const above = `${draft}\n\n`;
  const below = (position) => (Number.isInteger(position) ? above.length + position : undefined);
  return { ...moved, prompt: above + moved.prompt, selectionStart: below(moved.selectionStart), selectionEnd: below(moved.selectionEnd) };
};
