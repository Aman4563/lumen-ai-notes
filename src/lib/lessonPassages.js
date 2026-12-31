/**
 * What a question shows of the lessons when no model is loaded: the passages
 * the library search found, chosen and trimmed for reading. Pure functions; the
 * search itself and its ranking are in libraryRetrieval.js.
 */

import { learnerErrorText } from "./learnerError.js";
import { withoutBlankEdges } from "./passageText.js";
import { isWarmToolUnavailable } from "./warmTools.js";

const MIN_PASSAGE_CHARS = 40;

const withoutLeadingHeadings = (text) => withoutBlankEdges(String(text ?? "").replace(/^(?:(?:[^\S\n]*\n)* {0,3}#{1,6}\s[^\n]*\n?)+/, ""));

const words = (text) => String(text ?? "").toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// The share of the search words in the passage's own heading, the last part of
// its section, as whole words.
const headingMatch = (section, terms) => {
  const heading = ` ${words(String(section ?? "").split("›").at(-1))} `;
  return terms.filter((term) => heading.includes(` ${words(term)} `)).length / Math.max(1, terms.length);
};

/**
 * The passages to show, best first. For several lessons the first passage is
 * only the title, so passages without text of their own are left out. A passage
 * whose heading names the topic comes before one that only mentions it;
 * otherwise the search's order holds. One lesson never fills the list.
 */
export const passagesToShow = (passages, terms = [], { limit = 4, perLesson = 2 } = {}) => {
  const shownOf = new Map();
  return (Array.isArray(passages) ? passages : [])
    .map(({ id, documentId, title, section, anchor, text }, order) => ({
      passage: { id, documentId, title, section, anchor, markdown: withoutLeadingHeadings(text) },
      match: headingMatch(section, terms),
      order,
    }))
    .filter(({ passage }) => passage.markdown.length >= MIN_PASSAGE_CHARS)
    .sort((a, b) => b.match - a.match || a.order - b.order)
    .map(({ passage }) => passage)
    .filter(({ documentId }) => {
      shownOf.set(documentId, (shownOf.get(documentId) || 0) + 1);
      return shownOf.get(documentId) <= perLesson;
    })
    .slice(0, limit);
};

/**
 * Whether a search that found nothing could not look everywhere: the search
 * index or a lesson was not on this device and could not be loaded. The search
 * itself resolves normally then, and "nothing matches" would be untrue.
 */
export const searchFailed = ({ passages, trace } = {}) => !passages?.length
  && (trace?.corpus?.searchIndex === "unavailable" || Boolean(trace?.selection?.failedDocuments?.length));

/**
 * What to say about a search that showed nothing because something went wrong,
 * or null when nothing did. A browser keeps a failed download for the life of
 * the page, so what could not be loaded comes back only with a reload.
 */
export const searchProblem = ({ error, passages, trace, online }) => {
  if (error ? isWarmToolUnavailable(error) : searchFailed({ passages, trace })) {
    return {
      message: online ? "Your lessons couldn't be loaded. Reload to try again." : "Your lessons aren't all saved on this device yet. Reconnect, then reload.",
      reload: true,
    };
  }
  return error ? { message: learnerErrorText(error, "The search stopped because of a problem in Lumen. Try again."), reload: false } : null;
};

/** What a reload costs besides the page, or "" when it costs nothing. */
export const reloadCost = ({ downloading, conversation, dropsText }) => {
  const ends = [downloading && "stops the download", conversation && "clears this conversation"].filter(Boolean);
  return [
    ends.length && `Reloading ${ends.join(" and ")}.`,
    dropsText && "The box has no room for both questions: a reload keeps the one you searched for, not the one in it now.",
  ].filter(Boolean).join(" ");
};
