/** Words of the top bar that depend on the learner's computer and cards. */
import { sendModifierLabel } from "./tutorKeyboard.js";

/** The keys that open the search: "⌘ K" on Apple systems, "Ctrl K" elsewhere. */
export const searchKeyHint = (platform) => `${sendModifierLabel(platform).replace("+", "")} K`;

/** On a phone the review waits behind the menu, so the menu's name says so. */
export const menuLabel = (due) => (due > 0 ? `Open menu, ${due} ${due === 1 ? "card" : "cards"} due` : "Open menu");

/** A count for the corner of a button. */
export const shortCount = (count) => (count > 99 ? "99+" : String(count));
