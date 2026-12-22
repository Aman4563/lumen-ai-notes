import { storageErrorName } from "./storageFailure.js";

// #204: toasts and status lines printed `error.message` whatever had failed, so a learner could
// read "Failed to fetch dynamically imported module: https://…" or a TypeError's text.
//
// Every error Lumen writes for a learner carries a text code such as WRONG_PASSWORD. A browser's
// never does: a DOMException's `code` is a number and other errors have none. The code therefore
// says whose words `message` holds, across chunks and without a list of classes.
const OWN_CODE = /^[A-Z][A-Z0-9_]*$/;

// Names that say more than the failed action's own sentence can.
const TEXT_BY_NAME = new Map([
  ["QuotaExceededError", "This browser has no room left. Free up space on this device, then try again."],
  ["NotReadableError", "The browser could not read that file. Choose it again."],
]);

/** An error whose message is written for the learner; `cause` keeps what really failed. */
export const learnerError = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });

/** What to show for a failed action: Lumen's own words, or `fallback`. Never the browser's. */
export const learnerErrorText = (error, fallback = "") => {
  try {
    const { code, message } = error;
    if (typeof code === "string" && OWN_CODE.test(code) && typeof message === "string" && message.trim()) return message;
  } catch {
    // Nothing was thrown, or a getter threw: there are no words to show.
  }
  return TEXT_BY_NAME.get(storageErrorName(error)) || fallback;
};
