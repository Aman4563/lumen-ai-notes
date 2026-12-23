import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AiClientError } from "./aiClient.js";
import { BackupValidationError } from "./backup.js";
import { learnerError, learnerErrorText } from "./learnerError.js";
import { PhoneLocalAiError } from "./phoneLocalAi.js";
import { StorageBudgetError } from "./storageBudget.js";
import { WARM_TOOL_OFFLINE_MESSAGE, WarmToolUnavailableError, warmToolFailureMessage } from "./warmTools.js";

const FALLBACK = "The file could not be opened.";

test("an error Lumen wrote keeps its words, whichever module threw it (#204)", () => {
  const cause = new TypeError("Failed to fetch");
  const own = learnerError("DECK_FULL", "The review deck is full.", cause);
  assert.ok(own instanceof Error);
  assert.equal(own.cause, cause);
  for (const [error, text] of [
    [own, "The review deck is full."],
    [new AiClientError("AI_OFFLINE", "The tutor is offline."), "The tutor is offline."],
    [new BackupValidationError("WRONG_PASSWORD", "That password does not open this file."), "That password does not open this file."],
    [new PhoneLocalAiError("LOCAL_AI_LOAD_FAILED", "The model could not be loaded."), "The model could not be loaded."],
    [new StorageBudgetError("This change is too large."), "This change is too large."],
    [new WarmToolUnavailableError(cause), WARM_TOOL_OFFLINE_MESSAGE],
  ]) assert.equal(learnerErrorText(error, FALLBACK), text);
});

test("a browser's error text is never returned, only the sentence for what the learner did (#204)", () => {
  const quota = new DOMException("Encountered full disk while opening backing store", "QuotaExceededError");
  const unreadable = new DOMException("The requested file could not be read, typically due to permission problems", "NotReadableError");
  for (const error of [
    new TypeError("Failed to fetch dynamically imported module: https://example.test/assets/x.js"),
    new DOMException("The operation is insecure.", "SecurityError"), // its `code` is the number 18
    Object.assign(new Error("ENOENT: no such file"), { code: 44 }),
    Object.assign(new Error("lower-case codes are not Lumen's"), { code: "messaging/failed" }),
    Object.assign(new Error("  "), { code: "EMPTY_TEXT" }),
    "a thrown string", null, undefined,
    Object.defineProperty({}, "code", { get() { throw new Error("hostile getter"); } }),
  ]) assert.equal(learnerErrorText(error, FALLBACK), FALLBACK);
  assert.equal(learnerErrorText(new TypeError("x")), "", "no fallback, no text");
  // Two names say more than the action's own sentence can.
  assert.equal(learnerErrorText(quota, FALLBACK), "This browser has no room left. Free up space on this device, then try again.");
  assert.equal(learnerErrorText(unreadable, FALLBACK), "The browser could not read that file. Choose it again.");
});

test("a failed tool's toast says what Lumen knows, or a plain sentence (#204)", () => {
  const raw = new TypeError("Cannot read properties of undefined (reading 'map')");
  assert.equal(warmToolFailureMessage(raw, "Backup failed: "), "Backup failed: Something went wrong in Lumen. Try again; if it happens again, reload Lumen."); // main: the TypeError's text
  assert.equal(warmToolFailureMessage(raw, "Restore failed: ", "This browser could not store the backup."), "Restore failed: This browser could not store the backup.");
});

// Every use of a caught error's own text in the app. One that is not listed here fails: show
// learnerErrorText(error, "…") instead. The listed ones never reach the screen.
const NOT_SHOWN = {
  "lib/learnerError.js": ["{ code, message } = error"], // checks whose words they are
  "lib/storageFailure.js": ["error.message"], // OfflineCleanupError only, after instanceof
  "lib/chunkRecovery.js": ["error?.message"], // matched against known download failures
  "lib/mermaidDiagrams.js": ["error?.message"], // read for a line number
  "lib/backup.js": ["error.message"], // kept in the error's details
  "lib/storageBudget.js": ["error?.message"], // kept in the error's details
  "lib/libraryRetrieval.js": ["error?.message", "error?.message"], // the retrieval trace
};

test("no caught error's text can reach the screen (#204)", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = readdirSync(root, { recursive: true }).map((name) => join(root, name)).filter((name) => /\.jsx?$/.test(name));
  assert.ok(files.length > 60, `the scan must see the app's source, not ${files.length} files`);
  const found = {};
  for (const file of files) {
    const source = readFileSync(file, "utf8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "");
    const names = new Set(["error", "err", "cause"]);
    for (const match of source.matchAll(/catch\s*\(\s*\(?(\w+)\)?\s*(?:\)|=>)/g)) names.add(match[1]);
    for (const match of source.matchAll(/(\w+) = (?:error|err|cause);/g)) names.add(match[1]); // kept for later
    const any = [...names].join("|");
    // `body.error.message` is a server's reply and `state.error.message` a stored client error.
    const uses = [...source.matchAll(new RegExp(`(?<![\\w.])(?:${any})\\??\\.message\\b|\\bString\\((?:${any})\\)|\\$\\{(?:${any})\\}|\\{[^{}]*\\bmessage\\b[^{}]*\\}\\s*=\\s*(?:${any})\\b|catch\\s*\\(\\s*\\{`, "g"))].map((match) => match[0]);
    if (uses.length) found[relative(root, file)] = uses;
  }
  assert.deepEqual(found, NOT_SHOWN);
});
