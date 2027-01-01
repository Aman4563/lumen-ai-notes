/**
 * A passage without the blank lines around it. Its first line keeps its own
 * spaces: in code they carry meaning.
 */
export const withoutBlankEdges = (text) => String(text ?? "")
  .replace(/\r\n?/g, "\n")
  .replace(/^(?:[^\S\n]*\n)+/u, "")
  .trimEnd();
