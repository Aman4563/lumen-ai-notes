import assert from "node:assert/strict";
import test from "node:test";

import { questionForLite, readLiteDraft, rememberLiteDraft } from "./liteDraft.js";

const store = (value = null) => {
  const items = new Map(value === null ? [] : [["lumen.ai.lite-draft.v1", value]]);
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, text) => { items.set(key, text); } };
};
const moved = (prompt, more = {}) => ({ prompt, modeId: "quiz", focused: true, selectionStart: 3, selectionEnd: 5, ...more });

test("an unsent question comes back with its mode, and nothing else is kept", () => {
  const storage = store();
  rememberLiteDraft({ prompt: "  What is a norm?\n", modeId: "socratic", allowSearch: true }, storage);
  assert.deepEqual(readLiteDraft(storage), { prompt: "  What is a norm?\n", modeId: "socratic" });
  assert.deepEqual([...storage.items.keys()], ["lumen.ai.lite-draft.v1"]);
  assert.doesNotMatch(storage.items.get("lumen.ai.lite-draft.v1"), /allowSearch/, "the permission to search the web was kept");
});

test("a draft that can't be read is an empty box", () => {
  for (const value of [null, "", "{", "null", "[]", "7", '{"prompt":7,"modeId":{}}']) assert.deepEqual(readLiteDraft(store(value)), { prompt: "", modeId: "" }, String(value));
});

test("a moved question arrives as it was, with its cursor", () => {
  const question = moved(" What is a norm? ");
  assert.deepEqual(questionForLite(question, { prompt: "", modeId: "explain" }), question);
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
  assert.deepEqual(questionForLite(moved("", { modeId: "quiz" }), { prompt: "", modeId: "" }).modeId, "quiz", "a first visit takes the mode along");
  assert.deepEqual(questionForLite(moved("", { modeId: "quiz" }), { prompt: "", modeId: "summarize" }).modeId, "summarize", "the mode last chosen on On-device Lite holds");
});
