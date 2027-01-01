/** What Home says about the curriculum and about the learner's own work. */
import { numberedName } from "./lectureLabel.js";

const COMPLETED = 0.96;
const isChapter = (document) => document.source === "builtin" && document.partNumber > 0 && !document.isIndex;
// Profiles from older versions can lack a list.
const listOf = (value) => (Array.isArray(value) ? value : []);

/** The built-in chapters, without guides and the Parts' own index pages. */
export const curriculumSummary = (documents) => {
  const chapters = documents.filter(isChapter);
  return {
    parts: new Set(chapters.map((document) => document.partNumber)).size,
    chapters: chapters.length,
    minutes: chapters.reduce((sum, document) => sum + document.minutes, 0),
  };
};

/** `any` is false until there is something to count: a card of zeros is no pulse. */
export const studyPulse = (profile, documents) => {
  const chapters = documents.filter(isChapter);
  const completed = chapters.filter((document) => profile?.progress?.[document.id] >= COMPLETED).length;
  const notes = Object.values(profile?.personalNotes || {}).filter((note) => String(note || "").trim()).length;
  const archived = new Set(documents.filter((document) => document.archived).map((document) => document.id));
  const bookmarks = listOf(profile?.bookmarks).filter((id) => !archived.has(id)).length;
  return {
    completed,
    percent: chapters.length ? Math.round((completed / chapters.length) * 100) : 0,
    notes,
    bookmarks,
    any: completed + notes + bookmarks > 0,
  };
};

/** Any card or mistake ever, so the tiles stay once reviewing has begun. */
export const hasReviewWork = (profile) => listOf(profile?.reviewItems).length + listOf(profile?.mistakes).length > 0;

/**
 * What Home's three reading buttons say. One rule for all: only a learner who
 * has read nothing starts, and the button on the chapter's card names it.
 */
export const startLabels = ({ resume, completed }) => {
  const library = "Browse the library";
  if (!resume) return { hero: library, card: "Start lecture", tile: library };
  if (resume.action === "continue") return { hero: "Continue learning", card: "Resume lecture", tile: "Continue" };
  return { hero: completed > 0 ? "Continue learning" : "Start learning", card: `Open ${numberedName(resume.document.title) || "chapter"}`, tile: library };
};
