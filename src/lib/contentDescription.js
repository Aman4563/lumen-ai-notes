/**
 * The teaser under a document's title: whole sentences from its first
 * paragraph of prose. The index generator uses it for the built-in lectures
 * and the app for a learner's own notes, so it runs in Node and the browser,
 * and avoids lookbehind, which would stop older iPhones at startup.
 */

export const FALLBACK_DESCRIPTION = "Detailed AI/ML learning notes and practical exercises.";

// More sentences join while the text stays within the first length; one long
// first sentence may reach the second.
const COMFORTABLE_LENGTH = 160;
const LONGEST = 240;
// Enough of a paragraph for the longest description. A note can be one
// paragraph of any size, and matching marks across all of it would stall.
const PARAGRAPH_HEAD = 2_000;

const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
const UNDERLINE = /^ {0,3}(?:=+|-+)\s*$/;
const RULE = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const LIST = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
// Inside a paragraph only these start a list: "in\n2012. It was" does not.
const LIST_IN_PARAGRAPH = /^ {0,3}(?:[-*+]|1[.)])\s/;
const QUOTE_OR_TABLE = /^ {0,3}[>|]/;
const INDENTED = /^(?: {2}|\t)/;
const INDENTED_CODE = /^(?: {4}|\t)/;

/** What ends the block that `line` opens (code, display maths, a comment), or null. */
const blockEnd = (line) => {
  const fence = line.match(/^\s*(?:(`{3,})[^`]*|(~{3,}).*)$/);
  if (fence) return new RegExp(`^\\s*${(fence[1] || fence[2])[0]}{${(fence[1] || fence[2]).length},}\\s*$`);
  if (/^\s*\$\$(?!.*\$\$)/.test(line)) return /\$\$/;
  if (/^\s*\\\[(?!.*\\\])/.test(line)) return /\\\]/;
  if (/^\s*<!--(?!.*-->)/.test(line)) return /-->/;
  return null;
};

const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " " };

const TAG = /<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?\/?>/gi;

/** A paragraph's text without its marks. HTML is left out, or with `prose` makes it no text at all. */
const plainText = (paragraph, prose) => {
  // Code and escaped characters step aside, so no later rule reads their marks.
  const kept = [];
  const keep = (value) => `\0${kept.push(value) - 1}\0`;
  const marked = paragraph
    .slice(0, PARAGRAPH_HEAD)
    .replace(/<!--.*?-->/g, "")
    .replace(/(`+)([^`]|[^`].*?[^`])\1(?!`)/g, (_, ticks, code) => keep(code.trim()))
    // Maths keeps its signs; "$5 and $10" holds none.
    .replace(/(\${1,2})(?![\s$])([^$]*[^\s$])\1(?![\d$])/g, (_, dollars, maths) => keep(maths))
    .replace(/\\([!-/:-@[-`{-~])/g, (_, character) => keep(character));
  if (prose && marked.search(TAG) >= 0) return "";
  const text = marked
    .replace(TAG, " ")
    .replace(/!\[[^\]]*\](?:\((?:[^()]|\([^()]*\))*\)|\[[^\]]*\])/g, "")
    .replace(/\[\^[^\]]+\]/g, "")
    .replace(/\[([^\]]+)\](?:\((?:[^()]|\([^()]*\))*\)|\[[^\]]*\])/g, "$1")
    .replace(/<([a-z][a-z0-9+.-]*:[^\s>]+)>/gi, (_, address) => keep(address))
    .replace(/~~(\S(?:.*?\S)?)~~/g, "$1")
    // Twice, for emphasis inside emphasis.
    .replace(/(\*{1,3})(\S(?:.*?\S)?)\1/g, "$2")
    .replace(/(\*{1,3})(\S(?:.*?\S)?)\1/g, "$2")
    .replace(/(^|[^\p{L}\p{N}_])(_{1,3})(\S(?:.*?\S)?)\2(?![\p{L}\p{N}_])/gu, "$1$3")
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity])
    .replace(/\0(\d+)\0/g, (_, position) => kept[position])
    .replace(/\s+/g, " ")
    // A removed image can leave "See ." behind; ".NET" keeps its space.
    .replace(/ ([.,;:!?]+)(?=["'”’)\]]*(?: |$))/g, "$1")
    .trim();
  return (prose ? /\p{L}/u : /[\p{L}\p{N}]/u).test(text) ? text : "";
};

/** A paragraph's text, or "" when it is not prose. */
const proseText = (paragraph) => (/[$|]|\\[[(]/.test(paragraph) || /:[*_"'”’)\]]*$/.test(paragraph) ? "" : plainText(paragraph, true));

const ABBREVIATIONS = new Set(["al", "approx", "cf", "dr", "esp", "incl", "mr", "mrs", "ms", "prof", "resp", "st", "viz", "vs"]);
const NUMBERED = new Set(["ch", "eq", "eqs", "fig", "figs", "no", "p", "pp", "sec", "vol"]);

/** Whether the mark after `before` ends a sentence that `after` follows. */
const endsSentence = (before, mark, after) => {
  if (!after) return true;
  if (/^["'“‘([]*\p{Ll}/u.test(after)) return false;
  if (!mark.startsWith(".") || mark.startsWith("..")) return true;
  const word = before.match(/[^\s"'“‘([]*$/)[0];
  // U.S., e.g., Ph.D., and an initial such as J. Smith.
  if (/^(?:\p{L}{1,3}\.)+\p{L}{1,3}$|^\p{Lu}$/u.test(word)) return false;
  if (ABBREVIATIONS.has(word.toLowerCase())) return false;
  return !(NUMBERED.has(word.toLowerCase()) && /^\d/.test(after));
};

/** Whole sentences; words after the last one are left out. Without an end mark, all of it. */
const sentencesOf = (text) => {
  const sentences = [];
  let start = 0;
  for (const match of text.matchAll(/[.!?…]+["'”’)\]]*(?= |$)/g)) {
    const end = match.index + match[0].length;
    if (!endsSentence(text.slice(start, match.index), match[0], text.slice(end + 1))) continue;
    sentences.push(text.slice(start, end));
    start = end + 1;
  }
  return sentences.length ? sentences : [text];
};

const cutAtWord = (text) => {
  const head = text.slice(0, LONGEST - 1);
  const space = text[LONGEST - 1] === " " ? head.length : head.lastIndexOf(" ");
  // Without a space there is no word to end at; never split a character.
  return `${(space > 0 ? head.slice(0, space) : head.replace(/[\uD800-\uDBFF]$/, "")).replace(/[\s.,;:!?–—-]+$/, "")}…`;
};

const linesOf = (raw) => String(raw || "")
  .replace(/\0/g, "")
  .replace(/^\uFEFF?---\r?\n(?=[\w-]+:)[\s\S]*?\n---(?=\r?\n|$)/, "")
  .split(/\r?\n/);

/** The text of the document's first paragraph of prose, or "". */
const firstProse = (raw) => {
  let paragraph = [];
  let prose = "";
  let end = null; // inside code, display maths or a comment, until a line matches
  let list = false; // inside a list, its wrapped and indented lines included
  let gap = false; // a blank line came since the list's last line
  let skip = false; // inside a quote or table, until a blank line
  const endParagraph = () => {
    if (paragraph.length) prose = proseText(paragraph.join(" "));
    paragraph = [];
  };
  for (const line of linesOf(raw)) {
    if (prose) return prose;
    if (end) {
      if (end.test(line)) end = null;
      continue;
    }
    if (!line.trim()) {
      endParagraph();
      skip = false;
      gap = true;
      continue;
    }
    end = blockEnd(line);
    if (end) {
      endParagraph();
      continue;
    }
    const startsBlock = HEADING.test(line) || RULE.test(line) || QUOTE_OR_TABLE.test(line);
    if (list && (INDENTED.test(line) || (!gap && !startsBlock))) {
      gap = false;
      continue;
    }
    list = false;
    if (skip) continue;
    if (paragraph.length && UNDERLINE.test(line)) {
      paragraph = []; // it was a heading
    } else if (startsBlock) {
      endParagraph();
      skip = QUOTE_OR_TABLE.test(line);
    } else if ((paragraph.length ? LIST_IN_PARAGRAPH : LIST).test(line)) {
      endParagraph();
      list = true;
      gap = false;
    } else if (paragraph.length || !INDENTED_CODE.test(line)) {
      paragraph.push(line.trim().replace(/\\$/, ""));
    }
  }
  endParagraph();
  return prose;
};

// The marks in front of a list item, a quoted line or both.
const LEAD = /^\s*(?:>\s*|(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ x]\]\s+)?)+/i;

/** The first words of a note that holds no prose: list items, quotes, table cells, formulas. */
const firstWords = (raw) => {
  const words = [];
  let block = [];
  let paragraph = false; // the block carries no marks, so an underline makes it a heading
  let end = null;
  const endBlock = () => {
    const text = plainText(block.join(" "), false);
    if (text) words.push(...sentencesOf(text));
    block = [];
  };
  for (const line of linesOf(raw)) {
    if (end) {
      if (end.test(line)) end = null;
      continue;
    }
    end = blockEnd(line);
    if (paragraph && block.length && UNDERLINE.test(line)) block = [];
    const lead = line.match(LEAD)?.[0] || "";
    const text = line.slice(lead.length).trim();
    if (end || !text || HEADING.test(line) || RULE.test(line)) {
      endBlock();
    } else if (text.startsWith("|")) {
      endBlock();
      for (const cell of text.split("|")) {
        block = [cell];
        endBlock();
      }
    } else {
      if (/[^>\s]/.test(lead)) endBlock();
      if (!block.length) paragraph = !lead;
      block.push(text);
    }
  }
  endBlock();
  return words;
};

/** As many whole pieces as fit; list items, which have no end mark, get a dot between them. */
const joinPieces = ([first = "", ...rest]) => {
  if (first.length > LONGEST) return cutAtWord(first);
  let description = first;
  for (const piece of rest) {
    const longer = `${description}${/[.!?…,;:]["'”’)\]]*$/.test(description) ? " " : " · "}${piece}`;
    if (longer.length > COMFORTABLE_LENGTH) break;
    description = longer;
  }
  return description;
};

/** One to a few sentences that say what a Markdown document is about. */
export const describeMarkdown = (raw) => {
  const text = firstProse(raw);
  return text ? joinPieces(sentencesOf(text)) : FALLBACK_DESCRIPTION;
};

/**
 * The same for a learner's own note. One without prose shows its own first
 * words, and one without words nothing: the stock sentence is about lectures.
 */
export const describeNote = (raw) => {
  const text = firstProse(raw);
  return joinPieces(text ? sentencesOf(text) : firstWords(raw));
};
