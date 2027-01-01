import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";
import { pollValue, settleAnimations, waitForTheme } from "./audit_waits.mjs";
import { recallFit } from "./recall_fit.mjs";
import { installSpeechMock, stepToSpokenBlock } from "./speech_mock.mjs";

// axe-core is a pinned dev dependency. The app CSP blocks injected <script>
// tags, so its source is evaluated through CDP instead.
const axeSource = await readFile(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const baseUrl = (process.env.LUMEN_URL || "http://127.0.0.1:4173/").replace(/\/$/, "");
const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profileDirectory = await mkdtemp(join(tmpdir(), "lumen-a11y-"));

const ROUTES = [
  { name: "home", hash: "#/home", ready: ".welcome-block", nav: "Home" },
  { name: "library", hash: "#/library", ready: ".library-page", nav: "Library" },
  { name: "reader", hash: `#/read/${encodeURIComponent("notes/part-05-supervised-learning/01-linear-regression.md")}`, ready: ".reader-view .markdown-body h1", nav: "Read" },
  { name: "ai", hash: "#/ai", ready: ".ai-learning-studio", nav: "AI Tutor" },
  { name: "review", hash: "#/review", ready: ".review-center-page", nav: "Review" },
  { name: "notebook", hash: "#/notebook", ready: ".notebook-page", nav: "Notebook" },
  { name: "board", hash: `#/board/${encodeURIComponent("notes/00-roadmap.md")}`, ready: ".board-canvas", nav: "Board" },
  { name: "device-evidence", hash: "#/device-evidence", ready: ".device-evidence-page", nav: null },
];
const THEMES = [["paper", "Paper"], ["dark", "Night"], ["contrast", "Contrast"]];

// Screen states the routes never show, scanned after the routes in every
// theme and viewport: `setup` opens the state from `route`, `ready` names an
// element it shows, and `close` returns the route to rest. An open dialog
// must hold focus. A state with its own `viewport` is scanned once per theme,
// in that viewport, during the phone pass. An optional `verify(page, label)`
// records structural findings once axe has run. A state that needs cards the
// routes' empty profile lacks (extra-practice, #148; review-retry, #149;
// review-recall, #151; review-hint, #153) stores them in `setup` and removes them in `close`, so
// the route scans keep their empty deck.
// Issue #98 adds its dialog states to this list.
const clickText = (page, selector, text) => page.$$eval(selector, (nodes, expected) => {
  const node = nodes.find((item) => item.textContent.replace(/\s+/g, " ").trim().includes(expected));
  node?.click();
  return Boolean(node);
}, text);
// Narration (issue #97) runs on a mocked speech engine, swapped in at
// runtime so the routes above keep the browser's own.
const startNarration = async (page) => {
  await page.evaluate(installSpeechMock, {});
  await page.$eval('button[aria-label="Listen"]', (button) => button.click());
  await page.waitForSelector(".speech-popover");
  await clickText(page, ".speech-scope-grid button", "Full");
  await clickText(page, ".speech-controls button", "Read full lecture");
  await page.waitForSelector(".audio-bar");
};
const stopNarration = (page) => page.evaluate(() => document.querySelector('button[aria-label="Stop narration"]')?.click());
// Extra practice (#148) and the retry state (#149) need cards in the deck. The
// stored profile also holds the theme the route scans chose, so cards go in (or
// out) by a read-modify-write of the review cards alone, never a fixture that
// replaces the record: `ids` are removed, then `cards` added. Taking them out is
// by id, so a repeated close finds nothing to do. Mistakes linked to those cards
// (review-hint, #153) go in and out with them.
const PRACTICE_CARD_ID = "a11y-practice";
const storeAuditCards = (page, ids, cards, mistakes = []) => page.evaluate((removed, added, addedMistakes) => new Promise((resolve, reject) => {
  const request = indexedDB.open("lumen-ai-notes", 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const db = request.result;
    const transaction = db.transaction("study-data", "readwrite");
    const store = transaction.objectStore("study-data");
    const get = store.get("profile");
    get.onerror = () => reject(get.error);
    get.onsuccess = () => {
      const profile = get.result;
      if (!profile || typeof profile !== "object") {
        reject(new Error("there is no stored profile to put the audit cards into"));
        return;
      }
      profile.reviewItems = [...(profile.reviewItems || []).filter((item) => !removed.includes(item.id)), ...added];
      profile.mistakes = [...(profile.mistakes || []).filter((mistake) => !removed.includes(mistake.reviewItemId)), ...addedMistakes];
      store.put(profile, "profile");
    };
    transaction.oncomplete = () => { db.close(); resolve(); };
    transaction.onerror = () => { db.close(); reject(transaction.error); };
  };
}), ids, cards, mistakes);
const storePracticeCard = (page, card) => storeAuditCards(page, [PRACTICE_CARD_ID], card ? [card] : []);
// A card in review, last reviewed a day ago and due in nine: Extra practice
// reaches it early, which is when its notice promises an unchanged interval.
const practiceCard = () => {
  const stamp = (days) => new Date(Date.now() + days * 86_400_000).toISOString();
  return {
    id: PRACTICE_CARD_ID, type: "basic", front: "Which split tunes hyperparameters?", back: "The validation split.", tags: [],
    documentId: "notes/part-05-supervised-learning/01-linear-regression.md",
    suspended: false, archived: false, buriedOnDay: "", intervalDays: 10, ease: 2.5, repetitions: 4, reviewCount: 4, lapses: 0,
    lastReviewedAt: stamp(-1), dueAt: stamp(9), createdAt: stamp(-60), updatedAt: stamp(-1),
  };
};
// The retry state (#149): a session offers to retry when its queue is empty and
// a learning step comes due within 20 minutes. Burying the due card empties the
// queue and, unlike failing it, leaves no attempt, usage row or mistake behind;
// the step beside it is the 10-minute step Again sets. The times are relative
// to the run, so the cards are built at setup.
const RETRY_DUE_ID = "a11y-retry-due";
const RETRY_STEP_ID = "a11y-retry-step";
const RETRY_CARD_IDS = [RETRY_DUE_ID, RETRY_STEP_ID];
const RETRY_DUE_FRONT = "Why hold out a validation split?";
const retryCards = () => {
  const inMinutes = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
  const card = (id, front, back, schedule) => ({
    id, type: "basic", front, back, tags: [],
    documentId: "notes/part-05-supervised-learning/01-linear-regression.md",
    suspended: false, archived: false, buriedOnDay: "", ease: 2.5, createdAt: inMinutes(-60 * 1_440), ...schedule,
  });
  return [
    // Reviewed three days ago, due an hour ago: Start review opens with it.
    card(RETRY_DUE_ID, RETRY_DUE_FRONT, "To tune choices without touching the test split.", {
      intervalDays: 3, repetitions: 2, reviewCount: 2, lapses: 0,
      lastReviewedAt: inMinutes(-3 * 1_440), dueAt: inMinutes(-60), updatedAt: inMinutes(-3 * 1_440),
    }),
    // Failed a minute ago and back in nine: the step the panel waits for.
    card(RETRY_STEP_ID, "Which split reports the final error?", "The test split.", {
      intervalDays: 10 / 1_440, repetitions: 0, reviewCount: 3, lapses: 1,
      lastReviewedAt: inMinutes(-1), dueAt: inMinutes(9), updatedAt: inMinutes(-1),
    }),
  ];
};
// The corrective review (#153): a due card linked to an open mistake with two hints. The state shows
// the first and ends the session ungraded, so nothing is saved after the card is taken out.
const HINT_CARD_ID = "a11y-hint";
const hintCard = () => {
  const stamp = (days) => new Date(Date.now() + days * 86_400_000).toISOString();
  return {
    id: HINT_CARD_ID, type: "basic", front: "Differentiate the log softmax.", back: "One minus the softmax on the diagonal.", tags: ["mistake"], documentId: "",
    suspended: false, archived: false, buriedOnDay: "", intervalDays: 3, ease: 2.5, repetitions: 2, reviewCount: 2, lapses: 0,
    lastReviewedAt: stamp(-3), dueAt: stamp(-1 / 24), createdAt: stamp(-60), updatedAt: stamp(-3),
  };
};
const hintMistake = () => {
  const seenAt = new Date(Date.now() - 86_400_000).toISOString();
  return {
    id: "a11y-hint-mistake", prompt: "Differentiate the log softmax.", expected: "One minus the softmax on the diagonal.", response: "", category: "formula", correction: "",
    hints: ["chain rule first", "watch the indices"], documentId: "", reviewItemId: HINT_CARD_ID, tags: [], occurrences: 1,
    firstSeenAt: seenAt, lastSeenAt: seenAt, correctedAt: "", updatedAt: seenAt,
  };
};
// The app saves a change on a debounce, and a save that lands after a card was
// taken out merges an edited card back in (the profile merge lets an edit win
// over a deletion). Burying a card edits it, so the state that buries one waits
// here for the day it is buried for to be saved before it takes the cards out.
const storedBuriedDay = (page, id) => page.evaluate((cardId) => new Promise((resolve, reject) => {
  const request = indexedDB.open("lumen-ai-notes", 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const db = request.result;
    const get = db.transaction("study-data", "readonly").objectStore("study-data").get("profile");
    get.onsuccess = () => { db.close(); resolve(get.result?.reviewItems?.find((item) => item.id === cardId)?.buriedOnDay || ""); };
    get.onerror = () => { db.close(); reject(get.error); };
  };
}), id);
// The recall tiles (#151) need two cards in review, a scheduled review of each and Adaptive
// scheduling, which adds the target to the 30-day tile. A read-modify-write that keeps the rest
// of the stored profile, the theme the route scans chose included: on, it adds the cards and
// their reviews, yesterday, one Good and one Again, and turns Adaptive on; off, it takes the
// cards and reviews out by id and returns to Classic, so a repeated close finds nothing to do.
const RECALL_CARD_IDS = ["a11y-recall-1", "a11y-recall-2"];
const RECALL_ATTEMPT_IDS = ["a11y-recall-attempt-1", "a11y-recall-attempt-2"];
const storeRecallAudit = (page, on) => page.evaluate((cardIds, attemptIds, enable) => new Promise((resolve, reject) => {
  const request = indexedDB.open("lumen-ai-notes", 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const db = request.result;
    const transaction = db.transaction("study-data", "readwrite");
    const store = transaction.objectStore("study-data");
    const get = store.get("profile");
    get.onerror = () => reject(get.error);
    get.onsuccess = () => {
      const profile = get.result;
      if (!profile || typeof profile !== "object") {
        reject(new Error("there is no stored profile to put the recall audit data into"));
        return;
      }
      const base = Date.now();
      const stamp = (days) => new Date(base + days * 86_400_000).toISOString();
      const cards = enable ? cardIds.map((id, index) => ({
        id, type: "basic", front: `Recall audit ${index + 1}: which split tunes hyperparameters?`, back: "The validation split.", tags: [],
        documentId: "notes/part-05-supervised-learning/01-linear-regression.md",
        suspended: false, archived: false, buriedOnDay: "", intervalDays: 3, ease: 2.5, repetitions: 2, reviewCount: 3, lapses: 0,
        lastReviewedAt: stamp(-1), dueAt: stamp(2), createdAt: stamp(-60), updatedAt: stamp(-1),
      })) : [];
      // The Good review schedules 3 days on; the Again review, the 10-minute step.
      const attempts = enable ? cardIds.map((id, index) => {
        const nextIntervalDays = index ? 10 / 1_440 : 3;
        return {
          id: attemptIds[index], reviewItemId: id, rating: index ? "again" : "good", elapsedMs: 4_000, confidence: 3, reviewedAt: stamp(-1),
          previousDueAt: stamp(-1), nextDueAt: stamp(-1 + nextIntervalDays), previousIntervalDays: 3, nextIntervalDays,
          sessionKind: "review", sessionKey: "", crunch: false, scheduleRule: 3,
        };
      }) : [];
      profile.reviewItems = [...(profile.reviewItems || []).filter((item) => !cardIds.includes(item.id)), ...cards];
      profile.reviewAttempts = [...(profile.reviewAttempts || []).filter((attempt) => !attemptIds.includes(attempt.id)), ...attempts];
      profile.reviewSettings = { ...profile.reviewSettings, scheduler: enable ? "fsrs" : "sm2" };
      store.put(profile, "profile");
    };
    transaction.oncomplete = () => { db.close(); resolve(); };
    transaction.onerror = () => { db.close(); reject(transaction.error); };
  };
}), RECALL_CARD_IDS, RECALL_ATTEMPT_IDS, on);
// A reload brings the theme back from the stored profile: wait until the page
// wears it again, so axe never reads the previous theme's colours (#138).
const reloadInTheme = async (page, ready) => {
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector(ready, { timeout: 20_000 });
  const themed = await waitForTheme(page, theme);
  assert.ok(themed.ok, `the reload did not bring back the ${theme} theme: ${themed.reason}`);
};
const STATES = [
  // The spoken block's tint behind body text (the lecture opens with its
  // title, which as large text needs only 3:1).
  {
    name: "narration-speaking",
    route: ROUTES[2],
    setup: async (page) => {
      await startNarration(page);
      await stepToSpokenBlock(page, ".markdown-body :is(p, li).narration-active");
    },
    ready: ".markdown-body :is(p, li).narration-active",
    close: stopNarration,
  },
  // A failed sentence: the player's message and Retry.
  {
    name: "narration-error",
    route: ROUTES[2],
    setup: async (page) => {
      await startNarration(page);
      await page.evaluate(() => window.speechSynthesis.current.onerror({ error: "synthesis-failed" }));
    },
    ready: '.audio-bar button[aria-label="Retry narration"]',
    close: stopNarration,
  },
  // The same in phone landscape, where the bottom navigation still shows
  // and the player must sit above it (axe target-size).
  {
    name: "narration-error-landscape",
    route: ROUTES[2],
    viewport: { width: 852, height: 393, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
    setup: async (page) => {
      await startNarration(page);
      await page.evaluate(() => window.speechSynthesis.current.onerror({ error: "synthesis-failed" }));
    },
    ready: '.audio-bar button[aria-label="Retry narration"]',
    close: stopNarration,
  },
  // The sleep timer's toast after it ends narration.
  {
    name: "narration-sleep-toast",
    route: ROUTES[2],
    setup: async (page) => {
      await page.evaluate(installSpeechMock, {});
      await page.$eval('button[aria-label="Listen"]', (button) => button.click());
      await page.waitForSelector(".speech-popover");
      await clickText(page, ".speech-sleep-row button", "10 min");
      await clickText(page, ".speech-scope-grid button", "Full");
      await clickText(page, ".speech-controls button", "Read full lecture");
      await page.waitForSelector(".audio-bar");
      await page.evaluate(() => {
        window.__lumenClockOffset += 11 * 60_000;
        window.speechSynthesis.current.onend();
      });
    },
    ready: ".toast",
    close: async (page) => {
      await page.$eval('.toast button[aria-label="Dismiss notification"]', (button) => button.click());
      await page.waitForSelector(".toast", { hidden: true });
    },
  },
  // The Listen panel over an interrupted player: its message, its
  // transport, and the Selection target's warning (no text is selected).
  {
    name: "listen-panel",
    route: ROUTES[2],
    setup: async (page) => {
      await startNarration(page);
      await page.evaluate(() => window.speechSynthesis.current.onerror({ error: "interrupted" }));
      await page.waitForSelector('.audio-bar button[aria-label="Resume narration"]');
      await page.$eval('button[aria-label="Listen"]', (button) => button.click());
      await page.waitForSelector(".speech-popover .inline-warning");
      // As a tap does, the choice takes focus: Read then disables.
      await page.$$eval(".speech-scope-grid button", (buttons) => {
        const selection = buttons.find((button) => button.textContent.includes("Selection"));
        selection.focus();
        selection.click();
      });
    },
    ready: ".speech-popover .speech-target-status.warning",
    close: async (page) => {
      await clickText(page, ".speech-scope-grid button", "Full");
      await page.$eval('button[aria-label="Close narration"]', (button) => button.click());
      await stopNarration(page);
    },
  },
  {
    name: "teaching-mode",
    route: ROUTES[2],
    setup: (page) => clickText(page, ".document-tools button", "Teach"),
    ready: ".teach-mode",
    close: async (page) => {
      await page.keyboard.press("Escape");
      await page.waitForSelector(".teach-mode", { hidden: true });
    },
  },
  // Teaching Mode after a failed sentence: Retry and the footer's message.
  {
    name: "teaching-mode-error",
    route: ROUTES[2],
    setup: async (page) => {
      await page.evaluate(installSpeechMock, {});
      await clickText(page, ".document-tools button", "Teach");
      await page.waitForSelector(".teach-mode [data-teach-narrate]");
      await page.$eval(".teach-mode [data-teach-narrate]", (button) => button.click());
      await page.waitForFunction(() => Boolean(window.speechSynthesis.current));
      await page.evaluate(() => window.speechSynthesis.current.onerror({ error: "synthesis-failed" }));
    },
    ready: ".teach-footer .teach-narration-message",
    close: async (page) => {
      await page.evaluate(() => document.querySelector('.teach-mode button[aria-label="Stop narration"]')?.click());
      await page.keyboard.press("Escape");
      await page.waitForSelector(".teach-mode", { hidden: true });
    },
  },
  // An Extra practice session (#148), never scanned before: the notice above
  // the card with the header and card around it, in every theme, and a check
  // that the notice wraps inside the viewport. The practice card is stored for
  // this state only.
  {
    name: "extra-practice",
    route: ROUTES[4],
    setup: async (page) => {
      await storePracticeCard(page, practiceCard());
      await reloadInTheme(page, `.review-deck-card[data-card-id="${PRACTICE_CARD_ID}"]`);
      // Axe cannot measure text over the page's radial-gradient background: it
      // files that text as "incomplete", which this audit does not collect, so
      // no contrast failure would ever show. Scan it on the theme's paper colour.
      await page.evaluate(() => { document.body.style.backgroundImage = "none"; });
      assert.ok(await clickText(page, ".review-hero-actions button", "Extra practice"), "the review center offers no Extra practice button");
    },
    ready: ".review-crunch-notice",
    verify: async (page, label) => {
      // Against the layout viewport: on the phone viewport (mobile emulation)
      // innerWidth grows to fit overflowing content, so it is never smaller
      // than the page and a comparison with it cannot fail.
      const fit = await page.$eval(".review-crunch-notice", (notice) => ({
        right: notice.getBoundingClientRect().right,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      check(fit.right <= fit.clientWidth && fit.scrollWidth <= fit.clientWidth, `${label}: the Extra practice notice overflows (${JSON.stringify(fit)})`);
    },
    close: async (page) => {
      assert.ok(await clickText(page, ".review-session-header button", "End session"), "the Extra practice session offers no End session button");
      await storePracticeCard(page, null);
      await reloadInTheme(page, ".review-center-page");
      assert.equal(await page.$(`.review-deck-card[data-card-id="${PRACTICE_CARD_ID}"]`), null, "the practice card is still in the deck, so the next route scans would not see an empty one");
    },
  },
  // Teaching Mode after a link jump, with focus on the heading it went to.
  // Built-in lectures have no in-page links, so one is injected. It targets
  // the first section that holds tabbable content (a link, code, a table or
  // a diagram), so the jump lands on a later slide with tabbable content and
  // the focus-inside-dialog check means something. A long slide with no
  // tabbable content fails axe's scrollable-region-focusable on its scroller
  // with or without a jump; that is pre-existing and tracked in #98 (states
  // the audit never opens), not a link-jump defect. The state has its own
  // lecture because linear regression (ROUTES[2]) has no tabbable content in
  // any section.
  {
    name: "teaching-mode-link-jump",
    route: { name: "reader-trees", hash: `#/read/${encodeURIComponent("notes/part-05-supervised-learning/03-trees-and-ensembles.md")}`, ready: ".reader-view .markdown-body h1" },
    setup: async (page) => {
      // The route's ready selector is already met by the lecture shown before
      // (linear regression), so wait for the trees lecture's own title,
      // the h1 of 03-trees-and-ensembles.md, before reading anything.
      const title = "Chapter 3 — Trees, Bagging, Random Forests, and Boosting";
      await page.waitForFunction((expected) => document.querySelector(".reader-view article.markdown-body:not(.teaching-markdown) h1")?.textContent.replace(/\s+/g, " ").trim() === expected, { timeout: 20_000 }, title).catch((error) => {
        throw new Error(`the Reader did not show the trees lecture "${title}" (${error.message})`);
      });
      // The target is picked as the state runs: the first h2 whose section
      // (its following siblings, up to the next h2) holds tabbable content.
      // That relies on the trees lecture's first such section not being a
      // table. A table slide hits Teaching Mode's table-header contrast gap,
      // which is pre-existing, shows without any jump, and is tracked for
      // #98; a lecture edit that puts a table first turns this state red
      // until #98 is fixed.
      const id = await page.waitForFunction(() => {
        const tabbable = "a[href], pre[tabindex], .table-scroll, .diagram-shell";
        const holdsTabbable = (heading) => {
          for (let node = heading.nextElementSibling; node && node.tagName !== "H2"; node = node.nextElementSibling) {
            if (node.matches(tabbable) || node.querySelector(tabbable)) return true;
          }
          return false;
        };
        return [...document.querySelectorAll(".reader-view article.markdown-body:not(.teaching-markdown) h2")].find(holdsTabbable)?.id || false;
      }, { timeout: 10_000 }).then((handle) => handle.jsonValue(), (error) => {
        throw new Error(`no h2 section of the lecture holds a link, code, a table or a diagram to jump to (${error.message})`);
      });
      await clickText(page, ".document-tools button", "Teach");
      await page.waitForSelector(".teach-mode .teaching-markdown");
      await page.$eval(".teach-mode .teaching-markdown", (article, target) => {
        const link = document.createElement("a");
        link.setAttribute("href", `#${target}`);
        link.textContent = "Jump to section";
        article.prepend(link);
        link.click();
      }, id);
      // Diagrams draw asynchronously, and axe must scan the drawn SVG, not
      // the source text shown while one is pending or the busy placeholder.
      // Mermaid renders the Reader's copy behind the dialog too, so the wait
      // covers the whole page. A diagram that never settles throws here, and
      // the audit reports the state as could not be scanned.
      await page.waitForFunction(() => !document.querySelector('.diagram-shell:is([data-diagram-status="pending"], [data-diagram-status="rendering"])'), { timeout: 20_000 });
    },
    ready: ".teach-mode .teaching-markdown h2:focus",
    close: async (page) => {
      await page.keyboard.press("Escape");
      await page.waitForSelector(".teach-mode", { hidden: true });
    },
  },
  // The retry state of a review session (#149), never scanned before: with the
  // queue empty and a learning step a few minutes out, a panel (title, body,
  // Retry now, End session) takes the card's place under the session header,
  // in every theme. verify: the panel fits the layout viewport in both passes;
  // on the phone pass its title holds focus and every session button is a
  // 44 px target. The due card is buried and both cards are stored for this
  // state only.
  {
    name: "review-retry",
    route: ROUTES[4],
    setup: async (page) => {
      await storeAuditCards(page, RETRY_CARD_IDS, retryCards());
      await reloadInTheme(page, `.review-deck-card[data-card-id="${RETRY_DUE_ID}"]`);
      // Axe cannot measure the session header's text over the page's gradient
      // (see extra-practice): scan it on the theme's paper colour.
      await page.evaluate(() => { document.body.style.backgroundImage = "none"; });
      assert.ok(await clickText(page, ".review-hero-actions button", "Start review"), "the review center offers no Start review button");
      await page.waitForFunction((front) => document.querySelector(".review-question")?.textContent.trim() === front, { timeout: 10_000 }, RETRY_DUE_FRONT);
      assert.ok(await clickText(page, ".review-session-actions button", "Skip until tomorrow"), "the review session offers no Skip until tomorrow button");
    },
    ready: ".review-retry",
    verify: async (page, label) => {
      // Against the layout viewport, as in extra-practice.
      const panel = await page.evaluate(() => ({
        right: document.querySelector(".review-retry").getBoundingClientRect().right,
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        focused: document.activeElement?.id || document.activeElement?.tagName,
        buttons: [...document.querySelectorAll(".review-session-page button")].filter((button) => button.getClientRects().length).map((button) => {
          const box = button.getBoundingClientRect();
          return { text: button.textContent.trim(), width: box.width, height: box.height };
        }),
      }));
      check(panel.right <= panel.clientWidth && panel.scrollWidth <= panel.clientWidth, `${label}: the retry panel overflows (${JSON.stringify({ right: panel.right, scrollWidth: panel.scrollWidth, clientWidth: panel.clientWidth })})`);
      // The phone's rules: the header buttons grow to 44 px at (max-width: 740px).
      if (page.viewport().width <= 740) {
        check(panel.focused === "review-retry-title", `${label}: the retry title does not hold focus (it is on ${panel.focused})`);
        const undersized = panel.buttons.filter((button) => button.width < 44 || button.height < 44).map((button) => `${button.text} ${Math.round(button.width)}×${Math.round(button.height)}`);
        check(panel.buttons.length > 0 && undersized.length === 0, `${label}: session buttons under 44×44 (${undersized.join(", ") || "none found"})`);
      }
    },
    close: async (page) => {
      assert.ok(await clickText(page, ".review-retry button", "End session"), "the retry panel offers no End session button");
      assert.ok(await pollValue(() => storedBuriedDay(page, RETRY_DUE_ID), Boolean), "the bury was never saved, so the cards cannot be taken out before its save lands");
      await storeAuditCards(page, RETRY_CARD_IDS, []);
      await reloadInTheme(page, ".review-center-page");
      for (const id of RETRY_CARD_IDS) {
        assert.equal(await page.$(`.review-deck-card[data-card-id="${id}"]`), null, `the ${id} card is still in the deck, so the next route scans would not see an empty one`);
      }
    },
  },
  // The recall tiles (#151), never scanned with a sample size or a target: the 30-day tile reading
  // its value, its name, how many scheduled reviews it counts and the Adaptive target, with the
  // 7-day tile and the 12-week trend beside it, in every theme. Two cards in review, a scheduled
  // review of each and Adaptive scheduling are stored for this state only. verify: the three
  // articles keep their contents inside their boxes and the page stays inside its layout viewport
  // (recallFit, the measurement the review audit makes at more sizes); and the 30-day tile's lines
  // sit where its layout puts them: above 900 px in one column beside the icon, so none lands under
  // it, and at 900 px and below centred, the icon too.
  {
    name: "review-recall",
    route: ROUTES[4],
    setup: async (page) => {
      await storeRecallAudit(page, true);
      await reloadInTheme(page, ".review-recall-target");
      // Axe cannot measure text over the page's radial-gradient background (see
      // extra-practice): scan it on the theme's paper colour.
      await page.evaluate(() => { document.body.style.backgroundImage = "none"; });
    },
    ready: ".review-recall-target",
    verify: async (page, label) => {
      // Against the layout viewport, as in extra-practice.
      const problems = await recallFit(page);
      check(problems.length === 0, `${label}: the recall tiles overflow (${problems.join("; ")})`);
      const tile = await page.$eval(".review-recall-tile", (article) => {
        const middle = (node) => { const box = node.getBoundingClientRect(); return (box.left + box.right) / 2; };
        return {
          iconRight: article.querySelector("svg").getBoundingClientRect().right,
          iconMiddle: middle(article.querySelector("svg")),
          tileMiddle: middle(article),
          lines: [...article.querySelectorAll("strong, span")].map((line) => ({ text: line.textContent, left: line.getBoundingClientRect().left, middle: middle(line) })),
        };
      });
      if (page.viewport().width > 900) {
        const stray = tile.lines.filter((line) => Math.abs(line.left - tile.lines[0].left) > 1 || line.left < tile.iconRight);
        check(stray.length === 0, `${label}: the 30-day tile's lines are not in one column beside its icon (${JSON.stringify({ iconRight: tile.iconRight, lines: tile.lines.map((line) => `${line.text} at ${Math.round(line.left)}`) })})`);
      } else {
        const off = [{ text: "icon", middle: tile.iconMiddle }, ...tile.lines].filter((line) => Math.abs(line.middle - tile.tileMiddle) > 1);
        check(off.length === 0, `${label}: the 30-day tile is not a centred stack (${off.map((line) => `${line.text} off by ${Math.round(line.middle - tile.tileMiddle)}`).join(", ")})`);
      }
    },
    close: async (page) => {
      await storeRecallAudit(page, false);
      await reloadInTheme(page, ".review-center-page");
      assert.equal(await page.$(".review-recall-target"), null, "the 30-day tile still shows a target, so the next route scans would not see Classic");
      assert.equal(await page.$(".review-deck-card"), null, "a recall audit card is still in the deck, so the next route scans would not see an empty one");
    },
  },
  // A corrective review with one of the learner's two hints shown and Show hint offering the other
  // (#153), in every theme. The card and its mistake are stored for this state only. verify: the hint
  // and the buttons fit the layout viewport in both passes, and both Show buttons are 44 px targets.
  {
    name: "review-hint",
    route: ROUTES[4],
    setup: async (page) => {
      await storeAuditCards(page, [HINT_CARD_ID], [hintCard()], [hintMistake()]);
      await reloadInTheme(page, ".mistake-hints");
      // Axe cannot measure text over the page's radial-gradient background (see
      // extra-practice): scan it on the theme's paper colour.
      await page.evaluate(() => { document.body.style.backgroundImage = "none"; });
      assert.ok(await clickText(page, ".review-hero-actions button", "Start review"), "the review center offers no Start review button");
      await page.waitForSelector(".review-session-actions");
      assert.ok(await clickText(page, ".review-session-actions button", "Show hint (1 of 2)"), "the review session offers no Show hint button");
    },
    ready: ".review-hints",
    verify: async (page, label) => {
      // Against the layout viewport, as in extra-practice.
      const view = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        boxes: [...document.querySelectorAll(".review-hints, .review-session-actions button")].map((node) => {
          const box = node.getBoundingClientRect();
          return { text: node.textContent.trim(), left: box.left, right: box.right, width: box.width, height: box.height };
        }),
      }));
      const outside = view.boxes.filter((box) => box.left < 0 || box.right > view.clientWidth).map((box) => box.text);
      check(view.scrollWidth <= view.clientWidth && outside.length === 0, `${label}: the hint or its buttons overflow (${JSON.stringify({ scrollWidth: view.scrollWidth, clientWidth: view.clientWidth, outside })})`);
      const show = view.boxes.filter((box) => box.text.startsWith("Show "));
      check(show.length === 2 && show.every((box) => box.width >= 44 && box.height >= 44), `${label}: Show hint and Show answer are not both 44×44 targets (${show.map((box) => `${box.text} ${Math.round(box.width)}×${Math.round(box.height)}`).join(", ")})`);
    },
    close: async (page) => {
      assert.ok(await clickText(page, ".review-session-header button", "End session"), "the review session offers no End session button");
      await storeAuditCards(page, [HINT_CARD_ID], []);
      await reloadInTheme(page, ".review-center-page");
      assert.equal(await page.$(`.review-deck-card[data-card-id="${HINT_CARD_ID}"], .mistake-card`), null, "the hint card or its mistake is still stored, so the next route scans would not see an empty deck");
    },
  },
];
const VIEWPORTS = [
  ["phone", { width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true }],
  ["small phone", { width: 320, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true }],
  ["desktop", { width: 1280, height: 800, deviceScaleFactor: 1 }],
];
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];
// Settings text that axe once measured mid theme switch (#138): Paper's
// --ink-soft on Night's --paper-3, then Night's on Contrast's. Axe runs only
// once these (and the page's own ink and paper) carry the new theme's tokens.
const SETTINGS_THEME_SAMPLES = [
  { selector: ".settings-drawer", property: "backgroundColor", token: "--paper-2" },
  { selector: ".pronunciation-editor", property: "color", token: "--ink-soft" },
  { selector: ".pronunciation-editor code", property: "color", token: "--ink-soft" },
  { selector: ".pronunciation-editor code", property: "backgroundColor", token: "--paper-3" },
];

// Known violations waiting on an owner fix. Each entry is one rule inside one
// component container; anything else fails the gate. Remove an entry as soon
// as its owner fixes it. Empty: the concept map (#52), whiteboard chrome (#55)
// and tutor connection notice (#56) entries were removed once fixed.
const ALLOWLIST = [];

const findings = [];
const runtimeErrors = [];
const stats = { axeRuns: 0, allowlisted: 0, checks: 0 };
const check = (condition, message) => {
  stats.checks += 1;
  if (!condition) findings.push(message);
};

// Axe and the structural checks measure settled colours and positions: every
// transition a change started, in all its waves, has finished (#138). A page
// that never settles is a finding, not a measurement taken mid-transition.
const settle = async (page, label = "page") => {
  const result = await settleAnimations(page);
  check(result.ok, `${label}: animations were still running after ${result.ms} ms (${result.running}: ${result.sample?.join(", ")})`);
};

// Nothing to read is under 12px, as the browser draws it. Left out by name:
// the scripts of a formula and the words in a drawing, which scale with the
// whole, and what is inert or hidden from a screen reader.
const SIZED_BY_THE_WHOLE = "math, .katex, .mermaid, .board-canvas";
// On-device Lite's own stylesheets are not held to it yet.
const NOT_YET = '[class*="phone-tutor"], [class*="phone-local-ai"]';
const smallText = (page) => page.evaluate((exempt) => {
  const small = new Map();
  const note = (node, text) => {
    if (!text.trim() || node.closest(`${exempt}, [inert], [aria-hidden="true"], script, style, noscript, template`) || !node.checkVisibility({ visibilityProperty: true })) return;
    const size = Number.parseFloat(getComputedStyle(node).fontSize);
    if (size < 12) small.set(`${node.tagName.toLowerCase()}${node.className && typeof node.className === "string" ? `.${node.className.trim().split(/\s+/).join(".")}` : ""} in ${node.parentElement?.className || node.parentElement?.tagName} ${size}px`, text.trim().slice(0, 24));
  };
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) note(texts.currentNode.parentElement, texts.currentNode.textContent);
  for (const field of document.querySelectorAll("input, textarea, select")) note(field, field.value || field.placeholder || "");
  return [...small].map(([where, text]) => `${where} “${text}”`);
}, `${SIZED_BY_THE_WHOLE}, ${NOT_YET}`);

const runAxe = async (page, label) => {
  const small = await smallText(page);
  check(small.length === 0, `${label}: text under 12px: ${small.length} kinds: ${small.slice(0, 12).join("; ")}`);
  if (!await page.evaluate(() => typeof window.axe !== "undefined")) await page.evaluate(axeSource);
  const violations = await page.evaluate(async (tags, allowlist) => {
    const result = await window.axe.run(document, { runOnly: { type: "tag", values: tags }, resultTypes: ["violations"] });
    return result.violations.flatMap((violation) => violation.nodes.map((node) => {
      const element = node.target.length === 1 ? document.querySelector(node.target[0]) : null;
      const allowed = allowlist.find((entry) => entry.rule === violation.id && element?.closest(entry.within));
      return { rule: violation.id, target: node.target.join(" "), summary: (node.failureSummary || "").replace(/\s+/g, " ").slice(0, 220), allowedBy: allowed?.owner || null };
    }));
  }, AXE_TAGS, ALLOWLIST);
  stats.axeRuns += 1;
  for (const violation of violations) {
    if (violation.allowedBy) stats.allowlisted += 1;
    else findings.push(`${label}: axe ${violation.rule} on ${violation.target} — ${violation.summary}`);
  }
};

// The drawer's content can load lazily behind a placeholder (#95), so wait
// for the Settings page itself, not just the drawer frame.
const openSettings = async (page) => {
  await page.$eval('button[aria-label="Open settings"]', (button) => button.click());
  await page.waitForSelector(".settings-drawer .settings-page .theme-choices", { timeout: 20_000 });
};
const closeSettings = async (page) => {
  await page.$eval(".settings-close", (button) => button.click());
  await page.waitForSelector(".settings-drawer", { hidden: true });
  await settle(page);
};
const navigate = async (page, route) => {
  await page.evaluate((hash) => { location.hash = hash; }, route.hash);
  await page.waitForSelector(route.ready, { timeout: 20_000 });
  const loaded = await page.waitForFunction(() => !document.querySelector(".view-loading"), { timeout: 20_000 }).then(() => true, () => false);
  check(loaded, `${route.name}: the screen was still loading after 20 s, so axe would audit its placeholder`);
  await settle(page, route.name);
};
const sidebarState = (page) => page.$eval(".app-sidebar", (node) => ({ inert: node.inert, hidden: node.getAttribute("aria-hidden") }));

const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: true,
  userDataDir: profileDirectory,
  args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check"],
});

try {
  for (const [viewportName, viewport] of VIEWPORTS) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    page.on("pageerror", (error) => runtimeErrors.push(`${viewportName}: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error" && !message.text().includes("Failed to load resource")) runtimeErrors.push(`${viewportName}: ${message.text()}`);
    });
    page.on("dialog", (dialog) => dialog.dismiss());
    await page.setViewport(viewport);
    await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
    await page.goto(`${baseUrl}/#/home`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".welcome-block");

    // Skip link: the first Tab stop, visible when focused, moves focus to the
    // main landmark without touching the hash route.
    await settle(page);
    await page.evaluate(() => { document.activeElement?.blur(); window.scrollTo(0, 0); });
    await page.keyboard.press("Tab");
    await settle(page);
    const skip = await page.evaluate(() => {
      const active = document.activeElement;
      const box = active?.getBoundingClientRect();
      return { isSkip: active?.classList.contains("skip-link"), text: active?.textContent, top: box?.top, bottom: box?.bottom, visible: Boolean(box && box.top >= 0 && box.bottom <= innerHeight && box.width > 0) };
    });
    check(skip.isSkip && skip.visible, `${viewportName}: the first Tab stop is not a visible skip link (${JSON.stringify(skip)})`);
    await page.keyboard.press("Enter");
    const afterSkip = await page.evaluate(() => ({ id: document.activeElement?.id, hash: location.hash }));
    check(afterSkip.id === "main-content" && afterSkip.hash === "#/home", `${viewportName}: the skip link did not focus #main-content without changing the route (${JSON.stringify(afterSkip)})`);
    await page.keyboard.press("Tab");
    const firstStop = await page.evaluate(() => {
      const active = document.activeElement;
      const style = getComputedStyle(active);
      return { inMain: Boolean(active?.closest("#main-content")), outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}` };
    });
    check(firstStop.inMain && /^solid (2|3)px rgb\(/.test(firstStop.outline), `${viewportName}: Tab after the skip link did not reach page content with an opaque focus ring (${JSON.stringify(firstStop)})`);

    for (const [theme, themeLabel] of THEMES) {
      await navigate(page, ROUTES[0]);
      await openSettings(page);
      await page.$$eval(".theme-choices button", (buttons, label) => buttons.find((button) => button.textContent.includes(label))?.click(), themeLabel);
      const themed = await waitForTheme(page, theme, { samples: SETTINGS_THEME_SAMPLES });
      check(themed.ok, `${viewportName}/${theme}/settings: the theme had not settled before axe ran: ${themed.reason}`);
      if (theme === "paper") {
        const radios = await page.$$eval(".theme-choices [role=radio]", (nodes) => nodes.map((node) => ({ checked: node.getAttribute("aria-checked"), tabIndex: node.tabIndex })));
        check(radios.length === 4 && radios.filter((radio) => radio.checked === "true").length === 1 && radios.filter((radio) => radio.tabIndex === 0).length === 1, `${viewportName}: theme choices are not a single-selection radio group (${JSON.stringify(radios)})`);
      }
      await runAxe(page, `${viewportName}/${theme}/settings`);
      const header = await page.$eval(".settings-drawer", (drawer) => {
        drawer.scrollTop = drawer.scrollHeight;
        const close = drawer.querySelector(".settings-close").getBoundingClientRect();
        return { headings: drawer.querySelectorAll("h2").length, closeVisible: close.top >= 0 && close.bottom <= innerHeight && document.elementFromPoint(close.left + close.width / 2, close.top + close.height / 2)?.closest(".settings-close") !== null };
      });
      check(header.closeVisible, `${viewportName}/${theme}: Close settings scrolled out of reach`);
      check(header.headings >= 8, `${viewportName}/${theme}: Settings sections are not exposed as headings (${header.headings})`);
      await closeSettings(page);
      if (viewport.isMobile) {
        // A11Y-SWEEP-1: closing any modal must leave the closed drawer hidden.
        const sidebar = await sidebarState(page);
        check(sidebar.inert && sidebar.hidden === "true", `${viewportName}/${theme}: the closed mobile drawer became reachable after Settings closed (${JSON.stringify(sidebar)})`);
      }

      const titles = new Map();
      for (const route of ROUTES) {
        await navigate(page, route);
        const label = `${viewportName}/${theme}/${route.name}`;
        const structure = await page.evaluate(() => ({
          mains: document.querySelectorAll("main, [role='main']").length,
          mainId: document.querySelector("main")?.id,
          title: document.title,
          current: [...document.querySelectorAll(".sidebar-primary [aria-current='page'], .bottom-nav [aria-current='page']")]
            .filter((node) => node.getClientRects().length && !node.closest("[inert]")).map((node) => node.textContent.trim()),
        }));
        check(structure.mains === 1 && structure.mainId === "main-content", `${label}: expected exactly one main landmark (#main-content), found ${structure.mains}`);
        titles.set(route.name, structure.title);
        if (route.nav && (viewportName === "desktop" || ["Home", "Library", "Read", "AI Tutor", "Notebook"].includes(route.nav))) {
          check(structure.current.length === 1 && structure.current[0].startsWith(route.nav), `${label}: aria-current="page" is not on the ${route.nav} navigation item (${JSON.stringify(structure.current)})`);
        }
        await runAxe(page, label);
      }
      // On-device Lite (#94): its first open with the docked question box, its
      // Options sheet, the engine card's details, and what a question finds
      // without a model: passages, then nothing. The engine choice is
      // remembered, so the Mac tutor is chosen again afterwards.
      await navigate(page, ROUTES.find((route) => route.name === "ai"));
      await page.$eval('[data-ai-engine-option="phone-local"]', (button) => button.click());
      await page.waitForSelector(".phone-tutor__composer", { timeout: 20_000 });
      await page.waitForFunction(() => !/Checking/.test(document.querySelector(".phone-local-ai-badge")?.textContent || "Checking"), { timeout: 15_000 });
      await settle(page);
      await runAxe(page, `${viewportName}/${theme}/ai-on-device`);
      await page.$eval(".phone-tutor__options", (button) => button.click());
      await page.waitForSelector(".tutor-sheet");
      await settle(page);
      await runAxe(page, `${viewportName}/${theme}/ai-on-device-options`);
      await page.$eval(".tutor-sheet__done", (button) => button.click());
      await page.waitForSelector(".tutor-sheet", { hidden: true });
      // With the download offer, or why this browser can't run the model.
      await page.$$eval(".phone-local-ai details:not([open]) > summary", (nodes) => nodes.forEach((node) => node.click()));
      await settle(page);
      await runAxe(page, `${viewportName}/${theme}/ai-on-device-details`);
      const askLite = async (question, shown) => {
        await page.$eval(".phone-tutor__composer textarea", (field, value) => {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, value);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        }, question);
        await page.$eval(".phone-tutor__send", (button) => button.click());
        await page.waitForSelector(shown, { timeout: 15_000 });
        await settle(page);
      };
      await askLite("What is backpropagation?", ".phone-tutor__message.is-passages");
      await page.$$eval(".phone-tutor__message.is-passages details:not([open]) summary", (nodes) => nodes.forEach((node) => node.click()));
      await settle(page);
      await runAxe(page, `${viewportName}/${theme}/ai-on-device-passages`);
      await askLite("zzqxv", ".phone-tutor__request-state");
      await runAxe(page, `${viewportName}/${theme}/ai-on-device-nothing-found`);
      await page.$eval(".phone-tutor__header .phone-tutor__icon-button", (button) => button.click());
      await page.waitForSelector(".tutor-dialog");
      await page.$$eval(".tutor-dialog button", (buttons) => buttons.find((button) => button.textContent.includes("Clear session")).click());
      await page.waitForSelector(".phone-tutor__welcome");
      await page.$eval('[data-ai-engine-option="mac-local"]', (button) => button.click());
      await page.waitForSelector(".ai-tutor", { timeout: 20_000 });
      check(new Set(titles.values()).size === ROUTES.length, `${viewportName}/${theme}: document titles are not unique per route (${JSON.stringify([...titles])})`);
      check(titles.get("home") === "Lumen AI Notes" && titles.get("library") === "Library · Lumen", `${viewportName}/${theme}: unexpected page titles (${JSON.stringify([...titles])})`);

      for (const state of STATES) {
        if (state.viewport && viewportName !== "phone") continue;
        const label = `${viewportName}/${theme}/${state.name}`;
        try {
          if (state.viewport) await page.setViewport(state.viewport);
          await navigate(page, state.route);
          await state.setup(page);
          await page.waitForSelector(state.ready, { timeout: 10_000 });
          await settle(page);
          const focus = await page.evaluate(() => {
            const dialogs = [...document.querySelectorAll("[role='dialog']")].filter((node) => node.getClientRects().length && !node.closest("[inert]"));
            return { dialogs: dialogs.length, inside: dialogs.some((node) => node.contains(document.activeElement)), active: document.activeElement?.getAttribute("aria-label") || document.activeElement?.tagName };
          });
          check(!focus.dialogs || focus.inside, `${label}: focus is outside the open dialog (${JSON.stringify(focus)})`);
          await runAxe(page, label);
          if (state.verify) await state.verify(page, label);
          await state.close(page);
        } catch (error) {
          check(false, `${label}: the state could not be scanned (${String(error.message).split("\n")[0]})`);
          await page.keyboard.press("Escape").catch(() => {});
          await page.evaluate(() => ['button[aria-label="Close narration"]', 'button[aria-label="Stop narration"]'].forEach((selector) => document.querySelector(selector)?.click())).catch(() => {});
        }
        if (state.viewport) await page.setViewport(viewport);
      }

      if (viewport.isMobile) {
        await navigate(page, ROUTES[0]);
        await page.$eval('[aria-label="Open menu"]', (button) => button.click());
        await page.waitForFunction(() => document.querySelector(".app-sidebar.open") && !document.querySelector(".app-sidebar").inert);
        await settle(page);
        const drawer = await page.$eval(".app-sidebar", (node) => {
          // Inert content is skipped by hit testing, so lift the background's
          // inert flag for one synchronous probe to test real paint order.
          const main = document.querySelector(".app-main");
          const settings = node.querySelector(".sidebar-settings").getBoundingClientRect();
          main.inert = false;
          const onTop = Boolean(document.elementFromPoint(settings.left + settings.width / 2, settings.top + settings.height / 2)?.closest(".sidebar-settings"));
          main.inert = true;
          return { role: node.getAttribute("role"), modal: node.getAttribute("aria-modal"), name: node.getAttribute("aria-label"), settingsOnTop: onTop };
        });
        check(drawer.role === "dialog" && drawer.modal === "true" && drawer.name && drawer.settingsOnTop, `${viewportName}/${theme}: the open drawer is not an exposed modal dialog with a reachable Settings row (${JSON.stringify(drawer)})`);
        await runAxe(page, `${viewportName}/${theme}/drawer`);
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => document.querySelector(".app-sidebar")?.inert);
      }
    }

    // The curriculum list's bottom fade never dims the keyboard-focused Part.
    if (viewportName === "desktop") {
      await navigate(page, ROUTES[0]);
      await page.$eval(".sidebar-section-title button", (button) => button.focus());
      const faded = [];
      for (let step = 0; step < 12; step += 1) {
        await page.keyboard.press("Tab");
        await settle(page);
        const row = await page.evaluate(() => {
          const list = document.querySelector(".sidebar-parts");
          const active = document.activeElement;
          const style = getComputedStyle(list);
          if (!list.contains(active) || (style.maskImage || style.webkitMaskImage || "none") === "none") return null;
          const gap = list.getBoundingClientRect().bottom - active.getBoundingClientRect().bottom;
          return gap < 42 ? `${active.textContent.slice(0, 2)} ${Math.round(gap)}px` : null;
        });
        if (row) faded.push(row);
      }
      check(faded.length === 0, `${viewportName}: keyboard-focused curriculum Parts sit inside the list's fade (${faded.join(", ")})`);
    }

    // A user-initiated route change moves focus to the new page heading.
    await navigate(page, ROUTES[0]);
    const navButton = viewport.isMobile ? ".bottom-nav button" : ".sidebar-primary button";
    await page.$$eval(navButton, (buttons) => buttons.find((button) => button.textContent.includes("Library")).click());
    await page.waitForSelector(".library-page");
    const routeFocus = await page.evaluate(() => ({ tag: document.activeElement?.tagName, text: document.activeElement?.textContent?.trim() }));
    check(routeFocus.tag === "H1" && routeFocus.text === "Your library", `${viewportName}: navigation did not move focus to the new page heading (${JSON.stringify(routeFocus)})`);

    if (viewport.isMobile) {
      // Navigating from the drawer lands on the new heading, not the menu button.
      await page.$eval('[aria-label="Open menu"]', (button) => button.click());
      await page.waitForFunction(() => document.querySelector(".app-sidebar.open") && !document.querySelector(".app-sidebar").inert);
      await page.$$eval(".sidebar-primary button", (buttons) => buttons.find((button) => button.textContent.includes("Notebook")).click());
      await page.waitForSelector(".notebook-page");
      await settle(page);
      const drawerFocus = await page.evaluate(() => ({ tag: document.activeElement?.tagName, text: document.activeElement?.textContent?.trim() }));
      check(drawerFocus.tag === "H1", `${viewportName}: navigating from the drawer did not move focus to the new page heading (${JSON.stringify(drawerFocus)})`);

      // A component dialog (reader actions) must not re-expose the closed drawer.
      await navigate(page, ROUTES[2]);
      await page.$eval('[aria-label="Open lecture actions"]', (button) => button.click());
      await page.waitForSelector(".reader-action-menu");
      await page.keyboard.press("Escape");
      await page.waitForSelector(".reader-action-menu", { hidden: true });
      await settle(page);
      const sidebar = await sidebarState(page);
      check(sidebar.inert && sidebar.hidden === "true", `${viewportName}: the closed mobile drawer became reachable after the reader actions menu closed (${JSON.stringify(sidebar)})`);
    }

    // Clicking lecture text must not park focus on <main>: the reader scrolls
    // its own container, so PageDown only works while focus stays on the body.
    if (viewportName === "desktop") {
      await navigate(page, ROUTES[2]);
      const paragraph = await page.evaluate(() => {
        const node = [...document.querySelectorAll(".markdown-body p")].find((item) => { const box = item.getBoundingClientRect(); return box.top > 150 && box.bottom < innerHeight - 150; });
        const box = node?.getBoundingClientRect();
        return box && { x: box.left + 20, y: box.top + box.height / 2 };
      });
      await page.mouse.click(paragraph.x, paragraph.y);
      const clicked = await page.evaluate(() => ({ active: document.activeElement?.tagName, top: document.querySelector(".reader-scroll").scrollTop }));
      await page.keyboard.press("PageDown");
      const scrolled = await page.waitForFunction((top) => document.querySelector(".reader-scroll").scrollTop > top + 100, { timeout: 5_000 }, clicked.top).then(() => true).catch(() => false);
      check(clicked.active === "BODY" && scrolled, `${viewportName}: clicking lecture text moved focus to ${clicked.active} or stopped PageDown from scrolling the reader`);
    }

    // Toasts announce through persistent live regions, pick the icon by kind,
    // and dismiss on schedule even while the app keeps re-rendering (HL-22).
    await navigate(page, ROUTES[0]);
    const regions = await page.evaluate(() => ({ polite: document.querySelectorAll(".toast-live[role=status][aria-live=polite]").length, assertive: document.querySelectorAll(".toast-live[role=alert]").length, empty: [...document.querySelectorAll(".toast-live")].every((node) => !node.textContent) }));
    check(regions.polite === 1 && regions.assertive === 1 && regions.empty, `${viewportName}: persistent toast live regions are missing or pre-filled (${JSON.stringify(regions)})`);
    await openSettings(page);
    await page.$$eval(".settings-drawer button", (buttons) => buttons.find((button) => button.textContent.includes("Restore reading defaults")).click());
    await closeSettings(page);
    const announced = await page.waitForFunction(() => document.querySelector(".toast-live--polite")?.textContent.includes("Reading defaults restored"), { timeout: 5_000 }).then(() => true).catch(() => false);
    check(announced, `${viewportName}: the toast message never reached the persistent status region`);
    check(await page.$eval(".toast svg", (icon) => icon.classList.contains("lucide-circle-check")).catch(() => false), `${viewportName}: success toast does not use the success icon`);
    // Toggling connectivity re-renders the whole shell every 250 ms.
    const churn = setInterval(() => { page.evaluate(() => { window.__lumenFlip = !window.__lumenFlip; window.dispatchEvent(new Event(window.__lumenFlip ? "offline" : "online")); }).catch(() => {}); }, 250);
    const dismissed = await page.waitForSelector(".toast", { hidden: true, timeout: 7_000 }).then(() => true).catch(() => false);
    clearInterval(churn);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    check(dismissed, `${viewportName}: a success toast stayed on screen while the app re-rendered`);

    // Offline: a status pill under the top bar and a text alternative on the sidebar dot.
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await page.waitForFunction(() => document.querySelector(".offline-status[role=status]")?.textContent.includes("Offline"), { timeout: 5_000 }).catch(() => {});
    const offline = await page.evaluate(() => {
      const pill = document.querySelector(".offline-status")?.getBoundingClientRect() || { width: 0 };
      return { pillVisible: pill.width > 0 && pill.top >= 0 && pill.bottom <= innerHeight, settingsName: document.querySelector(".sidebar-settings").textContent.replace(/\s+/g, " ").trim() };
    });
    check(offline.pillVisible && /offline/i.test(offline.settingsName), `${viewportName}: offline state is not visible or has no text alternative (${JSON.stringify(offline)})`);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.waitForFunction(() => !document.querySelector(".offline-status")?.textContent, { timeout: 5_000 }).catch(() => {});

    // ⌘K with a dialog open must not change the route underneath it.
    await openSettings(page);
    await page.keyboard.down("Control");
    await page.keyboard.press("k");
    await page.keyboard.up("Control");
    await settle(page);
    check(await page.evaluate(() => location.hash === "#/home" && Boolean(document.querySelector(".settings-drawer"))), `${viewportName}: Ctrl+K changed the route behind the Settings dialog`);
    await closeSettings(page);
    await page.keyboard.down("Control");
    await page.keyboard.press("k");
    await page.keyboard.up("Control");
    await page.waitForSelector(".library-page");
    check(await page.evaluate(() => document.activeElement?.matches(".library-search input")), `${viewportName}: Ctrl+K did not focus the library search`);

    // Forced colors: the current navigation item keeps a visible marker.
    // Puppeteer's media-feature allowlist lacks forced-colors; use CDP directly.
    const cdp = await page.createCDPSession();
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
    await settle(page);
    const forced = await page.evaluate((selector) => {
      const items = [...document.querySelectorAll(selector)].filter((node) => node.getClientRects().length);
      const active = items.find((node) => node.getAttribute("aria-current") === "page");
      const other = items.find((node) => node !== active);
      const edge = (node) => { const style = getComputedStyle(node); return `${style.borderTopWidth} ${style.borderTopStyle}`; };
      return { forced: matchMedia("(forced-colors: active)").matches, active: active && edge(active), other: other && edge(other) };
    }, viewport.isMobile ? ".bottom-nav button" : ".sidebar-primary button");
    check(forced.active && forced.active !== forced.other, `${viewportName}: the current navigation item is indistinguishable in forced colors (${JSON.stringify(forced)})`);
    await cdp.detach();

    await context.close();
  }

  assert.equal(runtimeErrors.length, 0, `browser errors: ${runtimeErrors.join(" | ")}`);
  assert.equal(findings.length, 0, `accessibility failures:\n${findings.map((finding) => `- ${finding}`).join("\n")}`);
  console.log(`Accessibility audit passed: ${stats.axeRuns} axe runs (WCAG 2.2 A/AA + best practice) across ${ROUTES.length} routes, On-device Lite with its Options sheet and engine details, ${STATES.length} screen states (${STATES.map((state) => state.name).join(", ")}), Settings, and the drawer in Paper, Night, and Contrast at phone and desktop widths; ${stats.checks} structural checks (one main landmark, skip link, per-route titles, aria-current, heading focus on navigation, drawer inert after dialogs, live-region toasts, offline status, Ctrl+K guard, forced colors); ${stats.allowlisted} allowlisted nodes owned by later component waves.`);
} finally {
  await browser.close();
  await rm(profileDirectory, { recursive: true, force: true });
}
