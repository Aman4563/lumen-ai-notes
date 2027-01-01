/**
 * Which engine the AI tutor opens on. The learner's stored choice always wins.
 * Without one it is the Mac tutor, unless this copy of Lumen turned out to
 * have no AI server: then On-device Lite, the engine that works there.
 */
export const openingEngine = ({ stored, serverMissing }) => {
  if (stored === "mac-local" || stored === "phone-local") return stored;
  return serverMissing ? "phone-local" : "mac-local";
};
