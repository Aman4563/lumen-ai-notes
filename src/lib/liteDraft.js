import { safeSessionStorage } from "./safeStorage.js";

/**
 * On-device Lite's unsent question. Like the Mac tutor's draft it survives
 * leaving the page, a change of engine and a reload, in this tab only. It is
 * never written to the profile, a backup or localStorage, and the permission to
 * search the web is not part of it.
 */
const LITE_DRAFT_KEY = "lumen.ai.lite-draft.v1";

/** The mode a visit starts in when the learner has chosen none. */
export const LITE_FIRST_MODE = "explain";

const asText = (value) => (typeof value === "string" ? value : "");

// Whether the box still ends with the last insert as it came: once edited, it
// is the learner's own text.
const endsWithInsert = ({ prompt, inserted }) => Boolean(inserted) && `\n\n${prompt.trim()}`.endsWith(`\n\n${inserted}`);

const ownText = (box) => {
  const text = box.prompt.trim();
  return endsWithInsert(box) ? text.slice(0, -box.inserted.length).trim() : text;
};

export const readLiteDraft = (storage = safeSessionStorage) => {
  let draft = null;
  try { draft = JSON.parse(storage.getItem(LITE_DRAFT_KEY) || "null"); } catch { /* not readable: an empty box */ }
  return { prompt: asText(draft?.prompt), modeId: asText(draft?.modeId), inserted: asText(draft?.inserted) };
};

/**
 * `modeId` is the mode the learner chose, or "" for none. `inserted` is the
 * last insert, kept only while the box still ends with it.
 */
export const rememberLiteDraft = ({ prompt, modeId, inserted = "" }, storage = safeSessionStorage) => {
  storage.setItem(LITE_DRAFT_KEY, JSON.stringify({ prompt, modeId, inserted: endsWithInsert({ prompt, inserted }) ? inserted : "" }));
};

/**
 * The question about an excerpt from a lecture. An excerpt too long for an
 * empty box ends at a word, with an ellipsis, and `shortened` says so.
 */
export const excerptQuestion = ({ text, title }, limit) => {
  const lead = `Explain this excerpt from my lecture${title ? ` “${title}”` : ""} in context:\n\n"`;
  const room = limit - lead.length - 1;
  const shortened = text.length > room;
  // One character past the room shows whether the last word is whole.
  const excerpt = shortened ? `${text.slice(0, room).replace(/\s+\S*$/u, "").slice(0, room - 1)}…` : text;
  return { prompt: `${lead}${excerpt}"`, shortened };
};

/**
 * The box after an insert: the excerpt or prepared question goes below the
 * learner's own text and takes the place of an insert nobody edited. Null when
 * there is no room for both; nothing is ever cut.
 */
export const insertIntoLite = (box, insert, limit) => {
  const own = ownText(box);
  if (own === insert) return { prompt: own, inserted: "" };
  const prompt = own ? `${own}\n\n${insert}` : insert;
  return prompt.length <= limit ? { prompt, inserted: insert } : null;
};

// Whether the box holds the question as such, not as part of a longer word.
const holdsQuestion = (box, question) => box.split(question)
  .some((after, index, parts) => index > 0 && !/[\p{L}\p{N}]$/u.test(parts[index - 1]) && !/^[\p{L}\p{N}]/u.test(after));

/**
 * What the box opens with after a reload that a failed search asks for: the
 * question that was searched, above what was typed since. `drops` is true when
 * there is no room for both, and only the searched one comes back.
 */
export const questionAfterReload = (question, box, limit) => {
  if (holdsQuestion(box, question)) return { prompt: box, drops: false };
  const typed = box.trim();
  const both = typed ? `${question}\n\n${typed}` : question;
  return both.length <= limit ? { prompt: both, drops: false } : { prompt: question, drops: true };
};

/**
 * What On-device Lite opens with when a question moves there from the Mac
 * tutor: the question with its cursor, below an unsent one that On-device Lite
 * already keeps. An empty box moves nothing, so what is kept stays as it is. A
 * moved insert takes the place of a kept one, as the next insert does.
 */
export const questionForLite = (moved, kept) => {
  // Nobody chose the mode every visit starts in.
  const modeId = moved.modeId === LITE_FIRST_MODE ? "" : moved.modeId;
  const question = moved.prompt.trim();
  if (!question) return { ...kept, modeId: kept.modeId || modeId, focused: moved.focused };
  const draft = endsWithInsert(moved) ? ownText(kept) : kept.prompt.trim();
  if (!draft || draft === question) return { ...moved, modeId };
  const above = `${draft}\n\n`;
  const below = (position) => (Number.isInteger(position) ? above.length + position : undefined);
  return { ...moved, modeId, prompt: above + moved.prompt, selectionStart: below(moved.selectionStart), selectionEnd: below(moved.selectionEnd) };
};
