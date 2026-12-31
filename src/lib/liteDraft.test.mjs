import assert from "node:assert/strict";
import test from "node:test";

import { excerptQuestion, insertIntoLite, questionAfterReload, questionForLite, readLiteDraft, rememberLiteDraft } from "./liteDraft.js";

const store = (value = null) => {
  const items = new Map(value === null ? [] : [["lumen.ai.lite-draft.v1", value]]);
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, text) => { items.set(key, text); } };
};
const moved = (prompt, more = {}) => ({ prompt, modeId: "quiz", focused: true, selectionStart: 3, selectionEnd: 5, ...more });

test("an unsent question comes back with its mode, and nothing else is kept", () => {
  const storage = store();
  rememberLiteDraft({ prompt: "  What is a norm?\n", modeId: "socratic", allowSearch: true }, storage);
  assert.deepEqual(readLiteDraft(storage), { prompt: "  What is a norm?\n", modeId: "socratic", inserted: "" });
  assert.deepEqual([...storage.items.keys()], ["lumen.ai.lite-draft.v1"]);
  assert.doesNotMatch(storage.items.get("lumen.ai.lite-draft.v1"), /allowSearch/, "the permission to search the web was kept");
});

test("a draft that can't be read is an empty box", () => {
  for (const value of [null, "", "{", "null", "[]", "7", '{"prompt":7,"modeId":{},"inserted":[]}']) assert.deepEqual(readLiteDraft(store(value)), { prompt: "", modeId: "", inserted: "" }, String(value));
});

const LIMIT = 100;
const EXCERPT = excerptQuestion({ text: "A norm is a length.", title: "Norms" }, LIMIT).prompt;
const SECOND = excerptQuestion({ text: "A unit vector has length one.", title: "Norms" }, LIMIT).prompt;

test("an excerpt names its lecture; one too long for the box ends at a word and says so", () => {
  assert.equal(EXCERPT, 'Explain this excerpt from my lecture “Norms” in context:\n\n"A norm is a length."');
  assert.equal(excerptQuestion({ text: "A norm.", title: "" }, LIMIT).prompt, 'Explain this excerpt from my lecture in context:\n\n"A norm."');
  for (let words = 1; words <= 12; words += 1) {
    const text = Array(words).fill("vectors").join(" ");
    const { prompt, shortened } = excerptQuestion({ text, title: "Norms" }, LIMIT);
    assert.ok(prompt.length <= LIMIT, `${words} words: ${prompt.length} characters`);
    assert.equal(shortened, !prompt.includes(`"${text}"`));
    assert.match(prompt, shortened ? /"(?:vectors ){2,}vectors…"$/ : /"(?:vectors ?)+"$/, `${words} words`);
  }
});

test("an insert goes below the learner's own text, whole or not at all", () => {
  assert.deepEqual(insertIntoLite({ prompt: "", inserted: "" }, EXCERPT, LIMIT), { prompt: EXCERPT, inserted: EXCERPT });
  assert.deepEqual(insertIntoLite({ prompt: "My words.\n", inserted: "" }, EXCERPT, LIMIT), { prompt: `My words.\n\n${EXCERPT}`, inserted: EXCERPT });
  const room = LIMIT - EXCERPT.length - 2;
  assert.equal(insertIntoLite({ prompt: "x".repeat(room), inserted: "" }, EXCERPT, LIMIT).prompt.length, LIMIT);
  assert.equal(insertIntoLite({ prompt: "x".repeat(room + 1), inserted: "" }, EXCERPT, LIMIT), null, "one character too many was cut or accepted");
  assert.deepEqual(insertIntoLite({ prompt: "x".repeat(LIMIT), inserted: "" }, "x".repeat(LIMIT), LIMIT), { prompt: "x".repeat(LIMIT), inserted: "" }, "the same text is no second one");
});

test("an insert nobody edited is replaced by the next one, an edited one is the learner's own", () => {
  assert.deepEqual(insertIntoLite({ prompt: EXCERPT, inserted: EXCERPT }, SECOND, LIMIT), { prompt: SECOND, inserted: SECOND });
  assert.deepEqual(insertIntoLite({ prompt: `Mine.\n\n${EXCERPT}`, inserted: EXCERPT }, "Next.", LIMIT), { prompt: "Mine.\n\nNext.", inserted: "Next." }, "the learner's words above an insert stay");
  for (const edited of [`${EXCERPT}\n\nWhy?`, `${EXCERPT} Why?`, `Compare ${EXCERPT}`, EXCERPT.replace("length", "size")]) {
    assert.deepEqual(insertIntoLite({ prompt: edited, inserted: EXCERPT }, "Next.", 200), { prompt: `${edited}\n\nNext.`, inserted: "Next." });
  }
  assert.equal(insertIntoLite({ prompt: `${EXCERPT}\n\nWhy?`, inserted: EXCERPT }, SECOND, LIMIT), null);
});

test("what was inserted is remembered with the draft, as long as nobody edited it", () => {
  const storage = store();
  rememberLiteDraft({ prompt: `Mine.\n\n${EXCERPT}`, modeId: "", inserted: EXCERPT }, storage);
  assert.deepEqual(insertIntoLite(readLiteDraft(storage), "Next.", LIMIT), { prompt: "Mine.\n\nNext.", inserted: "Next." });
  rememberLiteDraft({ prompt: `${EXCERPT}\n\nWhy?`, modeId: "", inserted: EXCERPT }, storage);
  assert.equal(readLiteDraft(storage).inserted, "");
  assert.deepEqual(insertIntoLite(readLiteDraft(storage), "Next.", 200), { prompt: `${EXCERPT}\n\nWhy?\n\nNext.`, inserted: "Next." });
  rememberLiteDraft({ prompt: "", modeId: "", inserted: EXCERPT }, storage);
  assert.deepEqual([...storage.items.values()], ['{"prompt":"","modeId":"","inserted":""}'], "a sent excerpt was kept");
});

test("a reload brings back the question that was searched, above what was typed since", () => {
  assert.deepEqual(questionAfterReload("What is a norm?", "And a unit vector?", LIMIT), { prompt: "What is a norm?\n\nAnd a unit vector?", drops: false });
  for (const box of ["", " \n"]) assert.deepEqual(questionAfterReload("What is a norm?", box, LIMIT), { prompt: "What is a norm?", drops: false }, "a deleted question");
  for (const box of ["What is a norm?", " What is a norm?\n", "What is a norm? And a unit vector?", "First: What is a norm?"]) {
    assert.deepEqual(questionAfterReload("What is a norm?", box, LIMIT), { prompt: box, drops: false }, "the box holds the question");
  }
  assert.deepEqual(questionAfterReload("norm", "normalization of data", LIMIT), { prompt: "norm\n\nnormalization of data", drops: false }, "part of a word is not the question");
});

test("without room for both, a reload brings back the question that was searched", () => {
  const typed = "x".repeat(LIMIT - 17);
  assert.deepEqual(questionAfterReload("What is a norm?", typed, LIMIT), { prompt: `What is a norm?\n\n${typed}`, drops: false });
  assert.deepEqual(questionAfterReload("What is a norm?", `${typed}x`, LIMIT), { prompt: "What is a norm?", drops: true });
});

test("a moved question arrives as it was, with its cursor", () => {
  const question = moved(" What is a norm? ");
  assert.deepEqual(questionForLite(question, { prompt: "", modeId: "" }), question);
  assert.deepEqual(questionForLite(question, { prompt: "What is a norm?", modeId: "explain" }), question, "the same question twice");
});

test("a moved question goes below an unsent one, and its cursor moves with it", () => {
  assert.deepEqual(questionForLite(moved("What is a norm?"), { prompt: "My own draft.\n", modeId: "explain" }), {
    prompt: "My own draft.\n\nWhat is a norm?", modeId: "quiz", focused: true, selectionStart: 18, selectionEnd: 20,
  });
  const joined = questionForLite(moved("What is a norm?", { selectionStart: undefined, selectionEnd: undefined }), { prompt: "My own draft.", modeId: "explain" });
  assert.deepEqual([joined.selectionStart, joined.selectionEnd], [undefined, undefined], "without a cursor there is none to move");
});

test("an empty box takes nothing from what On-device Lite keeps", () => {
  for (const blank of ["", " \n"]) {
    assert.deepEqual(questionForLite(moved(blank), { prompt: "My own draft.", modeId: "explain" }), { prompt: "My own draft.", modeId: "explain", focused: true });
  }
  assert.equal(questionForLite(moved(""), { prompt: EXCERPT, modeId: "", inserted: EXCERPT }).inserted, EXCERPT, "a kept insert became the learner's own");
  assert.deepEqual(questionForLite(moved("", { modeId: "quiz" }), { prompt: "", modeId: "" }).modeId, "quiz", "a first visit takes the mode along");
  assert.deepEqual(questionForLite(moved("", { modeId: "quiz" }), { prompt: "", modeId: "summarize" }).modeId, "summarize", "the mode last chosen on On-device Lite holds");
});

test("a moved insert replaces a kept one that nobody edited, as the next insert does", () => {
  const kept = { prompt: EXCERPT, modeId: "", inserted: EXCERPT };
  assert.equal(questionForLite(moved(SECOND, { inserted: SECOND }), kept).prompt, SECOND);
  assert.equal(questionForLite(moved(SECOND, { inserted: SECOND }), kept).inserted, SECOND);
  assert.equal(questionForLite(moved(SECOND, { inserted: SECOND }), { ...kept, prompt: `${EXCERPT} Why?` }).prompt, `${EXCERPT} Why?\n\n${SECOND}`);
  assert.equal(questionForLite(moved("My question?", { inserted: "" }), kept).prompt, `${EXCERPT}\n\nMy question?`, "the learner's own question replaced an excerpt");
  assert.equal(questionForLite(moved(`${SECOND} Why?`, { inserted: SECOND }), kept).prompt, `${EXCERPT}\n\n${SECOND} Why?`, "an edited insert is the learner's own");
});

test("the mode every visit starts with is nobody's choice", () => {
  assert.equal(questionForLite(moved("What is a norm?", { modeId: "explain" }), { prompt: "", modeId: "" }).modeId, "");
  assert.equal(questionForLite(moved("", { modeId: "explain" }), { prompt: "", modeId: "" }).modeId, "");
  assert.equal(questionForLite(moved("", { modeId: "quiz" }), { prompt: "", modeId: "explain" }).modeId, "explain", "Explain, chosen on On-device Lite, holds");
});
