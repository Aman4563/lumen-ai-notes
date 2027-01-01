/** "Chapter 12" or "Track 3" as the title gives it; empty for a page without a number. */
export const numberedName = (title) => String(title || "").match(/^(?:Chapter|Track) \d+\b/)?.[0] || "";

/**
 * Where a lecture sits, short enough for a phone's bar; its title is the
 * heading below. The number comes from that title, because the file's place in
 * its folder also counts tracks, an appendix and pages without a number.
 */
export const lectureLabel = ({ partNumber, partTitle, title }) => {
  if (!(partNumber > 0)) return partTitle;
  const own = numberedName(title) || title.match(/^Appendix\b/)?.[0];
  return own ? `Part ${partNumber} · ${own}` : `Part ${partNumber}`;
};
