/**
 * Where a lecture sits, short enough for a phone's bar; its title is the
 * heading below. The number comes from that title, because the file's place in
 * its folder also counts tracks, an appendix and pages without a number.
 */
export const lectureLabel = ({ partNumber, partTitle, title }) => {
  if (!(partNumber > 0)) return partTitle;
  const [own] = title.match(/^(?:(?:Chapter|Track) \d+|Appendix)\b/) || [];
  return own ? `Part ${partNumber} · ${own}` : `Part ${partNumber}`;
};
