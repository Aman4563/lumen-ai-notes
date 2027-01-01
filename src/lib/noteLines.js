import { Lexer } from "marked";

// Nested deeper than any page, a list or quotation stays text. Without an end
// a line of ten thousand markers would take seconds, and then the whole stack.
const MAX_NESTING = 50;
// The parser reads a quotation again when it goes on with one ">" less, so that
// each level of a mail thread doubles the reads: 20 levels need 800,000. After
// this many the rest stays text too. A lesson needs 200 at most.
const mostReads = (lines) => 300 + 5 * lines;

class BlockLexer extends Lexer {
  nesting = 0;

  constructor(reads) {
    super();
    this.reads = reads;
    // It skips a link it knows already without a token. So it may know none.
    this.tokens.links = new Proxy(Object.create(null), { set: () => true });
  }

  blockTokens(source, tokens = [], lastParagraphClipped = false) {
    this.reads -= 1;
    if (this.nesting >= MAX_NESTING || this.reads < 0) {
      tokens.push({ type: "text", raw: source, text: source });
      return tokens;
    }
    this.nesting += 1;
    const read = super.blockTokens(source, tokens, lastParagraphClipped);
    this.nesting -= 1;
    return read;
  }
}

const isClosed = (raw, marks) => new RegExp(`\\n {0,3}${marks}[~\`]*$`, "u").test(raw.trimEnd());

// The column where a list item's text begins, as the parser counts it.
const textColumn = (raw) => {
  const [, marker, rest] = raw.match(/^( {0,3}(?:[-*+]|\d{1,9}[.)]))([^\n]*)/u);
  let column = marker.length;
  for (const character of rest.match(/^[ \t]*/u)[0]) column += character === "\t" ? 4 - (column % 4) : 1;
  return rest.trim() && column - marker.length <= 4 ? column : marker.length + 1;
};

/**
 * The lines of a note as the page's own parser reads them. Each line has
 * - `levels`: its text in the note, then in each list item around it, where the
 *   item's marker and indentation are gone; a quotation keeps its "> ";
 * - `items`: these list items, outermost first, each with its first line;
 * - `leads`: for each level what a further line of the same place starts with;
 * - `block`: the code block it stands in, or null: its first line, the index of
 *   its last one, the `marks` of its fence ("" without one) and whether the note
 *   closes it;
 * - `link`: whether it defines a link, and isn't drawn.
 */
export const noteLines = (markdown) => {
  const lines = markdown.split("\n").map((text, index) => ({ index, levels: [text], items: [], leads: [""], block: null, link: false }));
  // `rows` are the lines of `source`. The parser moves on by the length of a
  // token's `raw`, also where that isn't the source: after a quotation with
  // lines that lack their ">".
  const walk = (tokens, source, rows, { items, leads, quote }) => {
    let position = 0;
    let at = 0;
    for (const token of tokens) {
      const raw = source.slice(position, position + token.raw.length);
      const texts = raw.split("\n");
      const inside = rows.slice(at, at + texts.length);
      if (raw.endsWith("\n")) inside.length = Math.min(inside.length, texts.length - 1);
      const present = inside.filter(Boolean);
      position += raw.length;
      at += texts.length - 1;
      if (!present.length) continue;
      if (token.type === "code") {
        const [, indent, marks] = token.codeBlockStyle === "indented" ? ["", "", ""] : token.raw.match(/^( {0,3})(`+|~+)/u);
        const block = { opening: present[0], last: present.at(-1).index, marks, indent, closed: Boolean(marks) && isClosed(raw, marks) };
        for (const line of present) line.block = block;
      } else if (token.type === "def") {
        for (const line of present) line.link = true;
      } else if (token.type === "list") {
        walk(token.items, raw, inside, { items, leads, quote });
      } else if (token.type === "list_item") {
        const indent = " ".repeat(textColumn(token.raw));
        const place = { items: [...items, { first: present[0].index }], leads: [...leads.map((lead) => lead + indent), quote], quote };
        token.text.split("\n").forEach((text, index) => {
          const line = inside[index];
          if (!line) return;
          line.items = place.items;
          line.leads = place.leads;
          line.levels = [...line.levels.slice(0, place.items.length), quote + text];
        });
        // The box of a task is a token, but no part of the item's text.
        const box = token.task ? "[ ] " : "";
        walk(token.tokens, box + token.text, inside, place);
      } else if (token.type === "blockquote") {
        const place = { items, leads: leads.map((lead) => `${lead}> `), quote: `${quote}> ` };
        for (const line of present) line.leads = place.leads;
        // It was read in parts, so its tokens lack empty lines or have more, and
        // the `raw` of a quotation in it can repeat lines: its text doesn't.
        const isEmpty = (text) => text !== undefined && !/[^\s>]/u.test(text);
        let next = 0;
        for (const part of token.tokens) {
          const content = part.type === "blockquote" ? part.text : part.raw;
          walk([part], content, content.split("\n").map((text) => {
            if (isEmpty(text)) return isEmpty(texts[next]) ? inside[next++] : undefined;
            while (isEmpty(texts[next])) next += 1;
            return inside[next++];
          }), place);
        }
      }
    }
  };
  walk(new BlockLexer(mostReads(lines.length)).blockTokens(markdown), markdown, lines, { items: [], leads: [""], quote: "" });
  return lines;
};
