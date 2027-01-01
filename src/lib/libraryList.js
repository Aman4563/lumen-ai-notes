/** What the library says about its list: the count, the Parts in a result, and which documents stand last. */
import { partLabel, partName } from "./partNames.js";
import { SEARCH_RESULT_LIMIT } from "./search.js";

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const isOwn = (doc) => doc.source === "custom";

const SCOPES = {
  guides: "the guides",
  bookmarks: "your bookmarks",
  progress: "your lectures in progress",
  recent: "your recent lectures",
  uploads: "My documents",
};

const scopeOf = (filter, parts) => {
  const part = parts.find(({ number }) => String(number) === filter);
  return part ? `Part ${part.number}: ${partName(part.title)}` : SCOPES[filter];
};

const kindsIn = (documents) => {
  const builtin = documents.filter((doc) => !isOwn(doc));
  const inParts = builtin.filter((doc) => doc.partNumber > 0);
  const overviews = inParts.filter((doc) => doc.isIndex).length;
  const kinds = [
    [inParts.length - overviews, "chapter"],
    [overviews, "part overview"],
    [builtin.length - inParts.length, "guide"],
  ].filter(([count]) => count > 0).map(([count, one]) => plural(count, one));
  if (documents.length > builtin.length) kinds.push(`${documents.length - builtin.length} in ${SCOPES.uploads}`);
  return [kinds.slice(0, -1).join(", "), kinds.at(-1)].filter(Boolean).join(" and ");
};

/**
 * How much the library shows, and what narrows it: the kinds of document in
 * the whole library, or the number that a search or a filter has left.
 */
export const libraryCount = ({ documents, filter, parts, searching }) => {
  if (!filter && !searching) return `${plural(documents.length, "document")}: ${kindsIn(documents)}`;
  const capped = searching && documents.length >= SEARCH_RESULT_LIMIT;
  const count = capped ? `Top ${SEARCH_RESULT_LIMIT} results` : plural(documents.length, searching ? "result" : "document");
  return filter ? `${count} in ${scopeOf(filter, parts)}` : count;
};

/**
 * How many results each filter would leave: the Parts in order, the learner's
 * own documents, archived ones included, and the guides last.
 */
export const libraryFacets = (documents, parts) => {
  const counts = new Map();
  for (const doc of documents) {
    const filter = isOwn(doc) ? "uploads" : doc.partNumber > 0 ? String(doc.partNumber) : "guides";
    counts.set(filter, (counts.get(filter) || 0) + 1);
  }
  return [
    ...parts.map(({ number, title }) => ({ filter: String(number), label: partLabel(number, title) })),
    { filter: "uploads", label: "My documents" },
    { filter: "guides", label: "Guides" },
  ].filter(({ filter }) => counts.has(filter)).map((facet) => ({ ...facet, count: counts.get(facet.filter) }));
};

// Reports on what the course covers, not lessons.
const AUDITS = new Set(["notes/01-advanced-curriculum-coverage-audit.md", "notes/02-general-engineering-coverage-audit.md"]);

/** The library's own order. Previous and next in the reader keep the index's. */
export const auditsLast = (documents) => [
  ...documents.filter((doc) => !AUDITS.has(doc.id)),
  ...documents.filter((doc) => AUDITS.has(doc.id)),
];
