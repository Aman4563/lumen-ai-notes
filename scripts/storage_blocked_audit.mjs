import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import puppeteer from "puppeteer-core";

import { AI_REQUEST_CONTRACT_ID } from "../src/lib/aiContract.js";
import { createBackup } from "../src/lib/backup.js";
import { decryptBackupFile, encryptBackupJson } from "../src/lib/backupCrypto.js";
import { initialProfile, normalizeBoardDocument, normalizeProfile } from "../src/lib/db.js";
import { gradeReviewItem, recordReviewUsage } from "../src/lib/review.js";
import { pollValue, waitForTheme } from "./audit_waits.mjs";
import { installSpeechMock } from "./speech_mock.mjs";

// Issue #139: where a browser blocks site storage, reading localStorage
// itself throws, and a full store throws on write. Main crashed every route
// ("Lumen could not render this screen") because a default parameter read the
// accessor outside its try. This audit opens every route, and runs reading,
// narration, review, the whiteboard and both tutor engines, under two failure
// shapes at a phone and a desktop size:
// - a throwing accessor: reading window.localStorage or sessionStorage
//   throws a SecurityError, as blocked storage does;
// - a refusing store: getItem and removeItem throw a SecurityError and
//   setItem a QuotaExceededError.
// Settings must then say, once and politely, that preferences are not being
// saved; with working storage it must not. A third shape is Chrome's own
// cookie blocking, set in the profile: Web Storage and IndexedDB both fail,
// so nothing is saved, and Settings must say so rather than that study data
// is saved. Short cases follow: IndexedDB failing after Settings opened (no
// status region may keep a sentence the notice dropped), IndexedDB working
// again (the notice and Save status recover with the next save), and a
// nearly full store that refuses only large values (no notice, sync on, and
// a vault it would not store says it lasts this visit only, on the card too).
// Issue #147: Storage health, under that cookie blocking and with Cache
// Storage failures injected, must show plain copy instead of the browser's
// error text, announce it once, and keep every measurement it could make; the
// device-evidence report keeps the failure's name and never its text.
// The last cases have real stored work: the database fails at the start, in
// the middle of a visit, and together with the reserve store. Ids and texts of
// notes, cards, bookmarks and board objects are compared before and after. At
// 1440 px also: a line undone while its save hangs, a board left meanwhile, the
// board of a note that is not stored yet, a deletion neither store took, two
// texts of one note, and a drawing neither store took: in the files made over its
// board and after leaving it, with a restore, a reset and a sync import. What is
// said when the notes are stored before such a drawing, and after it.
const axeSource = await readFile(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const baseUrl = (process.env.LUMEN_URL || "http://127.0.0.1:4173/").replace(/\/$/, "");
const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profileDirectory = await mkdtemp(join(tmpdir(), "lumen-storage-blocked-"));

const LECTURE = "notes/part-01-foundations/01-ai-ml-mental-model.md";
const BOARD_DOCUMENT = "notes/00-roadmap.md";
const NOTICE = "This browser is not saving preferences on this device";
const STUDY_DATA_SENTENCE = "Notes, progress and reviews are saved separately";
const STUDY_DATA_LOST = "Notes, progress and reviews are not being saved either";
const SYNC_WARNING = "Sync is off because this browser would not keep this device's vault membership";
// A vault the browser would not store lasts this visit only, and says so.
const VAULT_FOR_VISIT = "Sync vault created for this visit only";
const MEMBERSHIP_NOT_SAVED = "This browser did not save the vault membership";
// ...and the sync card keeps saying so after the toast has gone.
const SYNC_VISIT_NOTE = "This browser is not keeping this vault membership";
const SYNC_PASSPHRASE = "blocked storage vault passphrase";
const PEER_VAULT = "storage-blocked-audit-peer-vault-0001";
const CRASH = "could not render this screen";
// The error boundary's screens: the app-wide one and the in-shell route one.
// (Text alone would match the device-evidence checklist, which quotes it.)
const CRASH_SELECTOR = ".fatal-error, .route-error";
const THEMES = [["paper", "Paper"], ["dark", "Night"], ["contrast", "Contrast"]];
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];

const MODES = [
  {
    name: "throwing accessor",
    install: () => {
      const blocked = () => { throw new DOMException("The operation is insecure.", "SecurityError"); };
      for (const name of ["localStorage", "sessionStorage"]) Object.defineProperty(window, name, { configurable: true, get: blocked });
    },
  },
  {
    name: "refusing store",
    install: () => {
      const refuse = (name, message) => function refused() { throw new DOMException(message, name); };
      Storage.prototype.getItem = refuse("SecurityError", "The operation is insecure.");
      Storage.prototype.removeItem = refuse("SecurityError", "The operation is insecure.");
      Storage.prototype.setItem = refuse("QuotaExceededError", "The quota has been exceeded.");
    },
  },
];
const VIEWPORTS = [
  ["phone", { width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true }],
  ["desktop", { width: 1280, height: 800, deviceScaleFactor: 1 }],
];

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const clickByText = async (page, selector, text) => {
  const clicked = await page.$$eval(selector, (nodes, expected) => {
    const node = nodes.find((item) => item.textContent.replace(/\s+/g, " ").trim().includes(expected));
    node?.click();
    return Boolean(node);
  }, text);
  assert.ok(clicked, `could not find ${selector} containing “${text}”`);
};

// A ready Mac tutor: the server configuration and one grounded answer.
const aiConfig = {
  ok: true,
  enabled: true,
  requestContract: AI_REQUEST_CONTRACT_ID,
  provider: "ollama-local",
  model: "audit-local-model",
  unavailableReason: null,
  endpoint: "/api/ai/respond",
  streamEndpoint: "/api/ai/respond/stream",
  streamProtocol: "lumen.ai.ndjson.v1",
  service: { configured: true, reachable: true, modelInstalled: true, modelIdentityRequired: true, modelIdentityVerified: true, completionCapable: true, toolCallingCapable: true, thinkingCapable: true, checkedAt: new Date().toISOString() },
  webSearch: { configured: false, reachable: false, available: false, macToolAvailable: false, requiresPerRequestOptIn: true, tool: "search_web", endpoint: "/api/local-search", maxResults: 5, maxRounds: 2 },
  supportedTasks: ["tutor", "explain", "socratic", "quiz", "flashcards", "interview", "summarize", "study_plan", "answer_feedback", "code_review"],
  structuredTasks: ["quiz", "flashcards", "study_plan", "answer_feedback"],
  responseProfiles: {
    default: "balanced",
    allowed: ["fast", "balanced", "deep"],
    outputTokens: { fast: 1_200, balanced: 3_000, deep: 4_096 },
    maxRequestUtf8Bytes: { fast: 10_000, balanced: 8_740, deep: 7_000 },
    deepUsesPrivateModelThinkingWhenSupported: true,
    providerThinkingReturned: false,
  },
  limits: { maxInputChars: 24_000, maxRequestUtf8Bytes: 8_740, maxOutputTokens: 4_096, requestTimeoutMs: 55_000, clientTimeoutMs: 70_000 },
  privacy: {
    localInference: true,
    paidRemoteApisUsed: false,
    apiKeyRequired: false,
    responseStorage: false,
    applicationServerStorage: false,
    apiKeyExposedToBrowser: false,
    browserCanSelectProviderOrModel: false,
    builtInRemoteToolsEnabled: false,
    webSearchDisabledByDefaultPerRequest: true,
    serviceEndpointsExposedToBrowser: false,
    dataSentWhenRequested: ["learner prompt", "selected curriculum context", "document title", "difficulty level", "bounded conversation history"],
  },
  usage: { tokenCountsReturnedAfterRequest: true, costEstimateReturned: false },
};
const jsonReply = (payload) => ({ status: 200, contentType: "application/json; charset=utf-8", headers: { "Cache-Control": "no-store" }, body: JSON.stringify(payload) });
const installAiMocks = async (page) => {
  const calls = { respond: 0, evidence: [] };
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/ai/config") {
      request.respond(jsonReply(aiConfig)).catch(() => {});
      return;
    }
    if (url.pathname === "/api/ai/respond" || url.pathname === "/api/ai/respond/stream") {
      calls.respond += 1;
      let body = {};
      try { body = JSON.parse(request.postData() || "{}"); } catch { body = {}; }
      const label = String(body.context || "").match(/^\[(S\d+)\]/)?.[1] || "S1";
      const approach = { summary: "Answer from the library passages.", steps: ["Find the relevant passage.", "Answer with its citation."] };
      const response = {
        ok: true,
        requestId: "storage-blocked-audit",
        outputText: `A final holdout stays unbiased only while no development choice adapts to it. [${label}]`,
        data: null,
        status: "completed",
        model: "audit-local-model",
        usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 },
        webSearch: { requested: false, used: false, rounds: 0 },
        sources: [],
        approach,
      };
      if (!url.pathname.endsWith("/stream")) {
        request.respond(jsonReply(response)).catch(() => {});
        return;
      }
      const events = [
        { type: "start", protocol: "lumen.ai.ndjson.v1", requestId: response.requestId, model: response.model, responseFormat: "markdown", responseProfile: body.responseProfile, startedAt: new Date().toISOString() },
        { type: "approach", requestId: response.requestId, approach },
        { type: "delta", requestId: response.requestId, sequence: 0, text: response.outputText },
        { type: "complete", requestId: response.requestId, response },
      ];
      request.respond({ status: 200, contentType: "application/x-ndjson", headers: { "Cache-Control": "no-store", "X-Lumen-Stream-Protocol": "lumen.ai.ndjson.v1" }, body: `${events.map((event) => JSON.stringify(event)).join("\n")}\n` }).catch(() => {});
      return;
    }
    // Device evidence is posted to the real server; keep what the page sent.
    if (request.method() === "POST" && url.pathname === "/api/evidence") {
      try { calls.evidence.push(JSON.parse(request.postData() || "null")); } catch { /* not JSON: nothing to record */ }
    }
    request.continue().catch(() => {});
  });
  return calls;
};

const readStored = (page, key) => page.evaluate((storageKey) => new Promise((resolve, reject) => {
  const request = indexedDB.open("lumen-ai-notes", 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const get = request.result.transaction("study-data", "readonly").objectStore("study-data").get(storageKey);
    get.onsuccess = () => resolve(get.result);
    get.onerror = () => reject(get.error);
  };
}), key);

// Saves are debounced, so poll until IndexedDB holds the expected value.
const waitForStored = async (page, key, predicate, message, timeout = 10_000) => {
  const deadline = Date.now() + timeout;
  do {
    if (predicate(await readStored(page, key).catch(() => null))) return;
    await delay(150);
  } while (Date.now() < deadline);
  assert.fail(message);
};

const settle = (page) => page.evaluate(async () => {
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const finite = document.getAnimations().filter((animation) => animation.playState === "running" && Number.isFinite(animation.effect?.getComputedTiming().endTime));
  await Promise.race([Promise.all(finite.map((animation) => animation.finished.catch(() => {}))), new Promise((resolve) => setTimeout(resolve, 2_000))]);
});

const axeViolations = async (page, selector) => {
  if (!await page.evaluate(() => typeof window.axe !== "undefined")) await page.evaluate(axeSource);
  return page.evaluate(async (context, tags) => {
    const result = await window.axe.run(document.querySelector(context), { runOnly: { type: "tag", values: tags }, resultTypes: ["violations"] });
    return result.violations.flatMap((violation) => violation.nodes.map((node) => `${violation.id} on ${node.target.join(" ")}`));
  }, selector, AXE_TAGS);
};

const failures = [];
const stats = { cases: 0, routes: 0, loads: 0, axeRuns: 0 };
let browser;

// Runs one mode at one size in a fresh profile; failures are collected so one
// broken flow cannot hide the others.
const runCase = async (label, { install, viewport, browserInstance = browser }, run) => {
  const context = await browserInstance.createBrowserContext();
  const page = await context.newPage();
  const errors = [];
  stats.cases += 1;
  try {
    await page.setViewport(viewport);
    if (install) await page.evaluateOnNewDocument(install);
    await page.evaluateOnNewDocument(installSpeechMock, {});
    page.on("dialog", (dialog) => dialog.accept().catch(() => {}));
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error" && !message.text().includes("Failed to load resource")) errors.push(message.text());
    });
    const calls = await installAiMocks(page);
    const crashed = () => page.evaluate((selector) => Boolean(document.querySelector(selector)), CRASH_SELECTOR);
    const assertRendered = async (where) => assert.equal(await crashed(), false, `${where} showed “Lumen ${CRASH}” (${errors.slice(-2).join(" | ") || "no browser error"})`);
    // Each route is a real document load, so every route is also an entry
    // point. A goto that changes only the hash stays in the same document, so
    // the page leaves through about:blank, and a marker proves it did.
    // `arrived` runs in the new document before anything is expected of it.
    const open = async (hash, ready, arrived = async () => {}) => {
      stats.routes += 1;
      await page.evaluate(() => { window.__lumenAuditEarlierDocument = true; }).catch(() => {});
      await page.goto("about:blank", { timeout: 30_000 });
      await page.goto(`${baseUrl}/${hash}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      assert.equal(await page.evaluate(() => window.__lumenAuditEarlierDocument === true), false, `${hash} did not load as a new document`);
      stats.loads += 1;
      await arrived();
      await page.waitForFunction((selector, crash) => document.querySelector(selector) || document.querySelector(crash), { timeout: 20_000 }, ready, CRASH_SELECTOR)
        .catch(() => assert.fail(`${hash} never showed ${ready}`));
      await assertRendered(hash);
      assert.ok(await page.$(ready), `${hash} never showed ${ready}`);
    };
    await run({ page, context, open, assertRendered, calls });
    await assertRendered("the last screen");
    assert.deepEqual(errors, [], `browser errors: ${errors.join(" | ")}`);
  } catch (error) {
    failures.push(`${label}: ${error.message.split("\n")[0]}`);
  } finally {
    await context.close().catch(() => {});
  }
};

const openSettings = async (page) => {
  await page.$eval('button[aria-label="Open settings"]', (button) => button.click());
  await page.waitForSelector(".settings-drawer .theme-choices", { timeout: 10_000 });
};
const closeSettings = async (page) => {
  await page.$eval(".settings-close", (button) => button.click());
  await page.waitForSelector(".settings-drawer", { hidden: true });
};
// What a screen reader is offered: the visible notice, and the text of any
// status region in Settings that carries it.
const noticeState = (page) => page.evaluate((title) => {
  const notice = document.querySelector(".settings-drawer .settings-storage-notice");
  const announced = [...document.querySelectorAll(".settings-drawer [role='status']")].map((node) => node.textContent).filter((text) => text.includes(title));
  return {
    visible: Boolean(notice?.getClientRects().length),
    text: notice?.querySelector("strong")?.textContent || "",
    detail: notice?.querySelector("span")?.textContent || "",
    announced: announced.join(" | "),
    announcedRegions: announced.length,
  };
}, NOTICE);

// Samples every frame from before Settings opens: a polite region is announced
// when its text changes, so the region that carries the notice must have been
// on screen and empty in an earlier frame (not inserted already filled).
const watchAnnouncement = (page) => page.evaluate((title) => {
  const seenEmpty = new WeakSet();
  const result = { frames: 0, filled: false, filledAfterEmptyFrame: false, filledAt: 0 };
  window.__lumenAuditAnnouncement = result;
  const sample = () => {
    result.frames += 1;
    for (const region of document.querySelectorAll(".settings-drawer [role='status']")) {
      if (!region.textContent.trim()) seenEmpty.add(region);
      else if (region.textContent.includes(title) && !result.filled) {
        result.filled = true;
        result.filledAfterEmptyFrame = seenEmpty.has(region);
        result.filledAt = performance.now();
      }
    }
    if (!result.filled && result.frames < 1_800) requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
}, NOTICE);
const expectAnnouncement = async (page) => {
  await page.waitForFunction(() => window.__lumenAuditAnnouncement?.filled, { timeout: 8_000 })
    .catch(() => assert.fail("Settings did not announce that preferences are not being saved"));
  const announcement = await page.evaluate(() => window.__lumenAuditAnnouncement);
  assert.ok(announcement.filledAfterEmptyFrame, `the storage notice went into a status region that was never on screen empty, so it may not be announced: ${JSON.stringify(announcement)}`);
};
// The announcement leaves its region once read, so browse mode meets the
// notice once, and a later change can never leave stale text behind.
const expectAnnouncementCleared = (page) => page.waitForFunction((title) => ![...document.querySelectorAll(".settings-drawer [role='status']")].some((node) => node.textContent.includes(title)), { timeout: 10_000 }, NOTICE)
  .catch(() => assert.fail("the storage notice stayed in a status region after it was announced, so browse mode reads it twice"));

// With a passphrase entered, only failing storage keeps a vault from being
// created or joined, and the sync card says why.
const syncState = (page) => page.evaluate((warning) => {
  const card = document.querySelector(".settings-drawer .sync-card");
  const button = (label) => [...card.querySelectorAll("button")].find((node) => node.textContent.includes(label));
  return {
    warning: [...card.querySelectorAll(".inline-warning")].some((node) => node.textContent.includes(warning) && node.getClientRects().length),
    createDisabled: button("Create sync vault")?.disabled,
    joinDisabled: button("Join via a peer")?.disabled,
  };
}, SYNC_WARNING);
const typePassphrase = async (page) => {
  await page.$eval('.settings-drawer input[aria-label="Sync vault passphrase"]', (field, passphrase) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(field, passphrase);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, SYNC_PASSPHRASE);
};
// A peer's sync file for PEER_VAULT, written once below; joining through it
// adopts that vault.
let peerSyncFile = "";
const writePeerSyncFile = async () => {
  const backup = await createBackup({ profile: {} }, { exportedAt: new Date().toISOString(), secureContext: true });
  const encrypted = await encryptBackupJson(backup.json, SYNC_PASSPHRASE, { vaultId: PEER_VAULT, deviceId: "peer-device-0001", iterations: 100_000 });
  peerSyncFile = join(profileDirectory, "peer-device-0001.lumenc");
  await writeFile(peerSyncFile, Buffer.concat(encrypted.blobParts.map((part) => Buffer.from(part))));
};
const dismissToasts = (page) => page.$$eval('.toast button[aria-label="Dismiss notification"]', (buttons) => buttons.forEach((button) => button.click()));
const toastMatching = (page, text, message, timeout = 15_000) => page.waitForFunction((expected) => [...document.querySelectorAll(".toast")].some((node) => node.textContent.includes(expected)), { timeout }, text)
  .then(() => page.$$eval(".toast", (nodes, expected) => nodes.find((node) => node.textContent.includes(expected))?.textContent || "", text))
  .catch(async () => assert.fail(`${message} (toasts: ${JSON.stringify(await page.$$eval(".toast", (nodes) => nodes.map((node) => node.textContent)).catch(() => []))})`));
const createVault = async (page) => {
  await dismissToasts(page);
  await clickByText(page, ".settings-drawer .sync-card button", "Create sync vault");
  return toastMatching(page, "Sync vault created", "Create sync vault showed no result");
};
const joinPeerVault = async (page) => {
  await dismissToasts(page);
  await (await page.$('.settings-drawer .sync-card input[type="file"]')).uploadFile(peerSyncFile);
  return toastMatching(page, "Merged 1 peer file", "joining the peer's vault did not fold its file", 30_000);
};
// Whether the sync card itself says the vault lasts this visit only (with
// every toast dismissed, so only the card can say it).
const syncVisitNoteShown = async (page) => {
  await dismissToasts(page);
  await page.waitForFunction(() => !document.querySelector(".toast"), { timeout: 5_000 }).catch(() => {});
  return page.$$eval(".settings-drawer .sync-card .inline-warning", (nodes, note) => nodes.some((node) => node.textContent.includes(note) && node.getClientRects().length), SYNC_VISIT_NOTE);
};

// Draws one arrow on the open board.
const drawArrow = async (page, expected = "1 object", top = 0.3) => {
  const arrowPanel = await page.$eval('button[aria-label="Arrow"]', (node) => {
    const panel = node.closest("[data-board-panel]");
    return panel?.hidden ? panel.getAttribute("data-board-panel") : "";
  });
  if (arrowPanel) await page.click(`[data-board-toggle="${arrowPanel}"]`);
  await page.click('button[aria-label="Arrow"]');
  await page.waitForFunction(() => Number(document.querySelector(".board-canvas")?.dataset.pageWidth) > 0);
  const box = await page.$eval(".board-canvas", (canvas) => {
    const rect = canvas.getBoundingClientRect();
    return { left: rect.left + Number(canvas.dataset.pageLeft), top: rect.top + Number(canvas.dataset.pageTop), width: Number(canvas.dataset.pageWidth), height: Number(canvas.dataset.pageHeight) };
  });
  await page.mouse.move(box.left + box.width * 0.2, box.top + box.height * top);
  await page.mouse.down();
  await page.mouse.move(box.left + box.width * 0.7, box.top + box.height * (top + 0.3), { steps: 8 });
  await page.mouse.up();
  await page.waitForFunction((count) => document.querySelector(".board-hint")?.textContent.includes(count), { timeout: 5_000 }, expected)
    .catch(() => assert.fail("the arrow was not drawn"));
};

// Every route and the core flows, with storage failing in `mode`.
const blockedStorageFlows = (viewportName) => async ({ page, open, assertRendered, calls }) => {
  await open("#/home", ".welcome-block");

  // Library: a committed search shows as a recent search for this visit.
  await open("#/library", ".library-page");
  await page.type('input[aria-label="Search library"]', "gradient");
  await page.waitForFunction(() => [...document.querySelectorAll(".library-page .document-card")].some((card) => /gradient/i.test(card.textContent)), { timeout: 10_000 })
    .catch(() => assert.fail("the library search found nothing for “gradient”"));
  await page.keyboard.press("Enter");
  await page.$eval('button[aria-label="Clear search"]', (button) => button.click());
  await page.waitForSelector('button[aria-label="Repeat recent search gradient"]', { timeout: 5_000 })
    .catch(() => assert.fail("a committed library search was not kept for this visit"));

  // Reader and Listen: full-lecture narration plays and advances while every
  // position write is refused; a bookmark reports that it was not saved.
  await open(`#/read/${encodeURIComponent(LECTURE)}`, ".reader-view .markdown-body h1");
  await page.$eval('button[aria-label="Listen"]', (button) => button.click());
  await page.waitForSelector('.speech-popover[role="dialog"]', { timeout: 5_000 });
  await clickByText(page, ".speech-controls button", "Read full lecture");
  await page.waitForSelector('.audio-bar[aria-label="Narration controls"]', { timeout: 5_000 })
    .catch(() => assert.fail("full-lecture narration did not start"));
  for (let step = 2; step <= 4; step += 1) {
    await page.evaluate(() => window.speechSynthesis.current?.onend?.());
    await page.waitForFunction((expected) => Number(document.querySelector(".audio-label strong")?.textContent.match(/(\d+)\//)?.[1]) === expected, { timeout: 5_000 }, step)
      .catch(() => assert.fail(`narration did not advance to sentence ${step}`));
  }
  await page.$eval('button[aria-label="Bookmark this sentence"]', (button) => button.click());
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("could not save the bookmark"), { timeout: 5_000 })
    .catch(() => assert.fail("a bookmark that could not be stored was not reported"));
  await page.$eval('button[aria-label="Stop narration"]', (button) => button.click());
  await assertRendered("the Reader after narration");

  // Review: create a card, study it and grade it.
  await open("#/review", ".review-center-page");
  await clickByText(page, ".review-center-page button", "New card");
  await page.waitForSelector(".review-card-dialog");
  const fields = await page.$$(".review-card-dialog textarea");
  await fields[0].type("Why must the final holdout stay untouched?");
  await fields[1].type("Choices tuned on it leak evaluation information.");
  await clickByText(page, ".review-card-dialog button", "Add to review");
  await page.waitForSelector(".review-deck-card", { timeout: 5_000 });
  await clickByText(page, ".review-hero button", "Start review");
  await page.waitForSelector(".review-session-page", { timeout: 5_000 });
  await clickByText(page, ".review-session-page button", "Show answer");
  await page.waitForSelector(".review-answer", { timeout: 5_000 });
  await clickByText(page, ".review-rating", "Good");
  await page.waitForFunction(() => document.querySelector(".review-hero strong")?.textContent === "0", { timeout: 5_000 })
    .catch(() => assert.fail("grading the card did not clear today's queue"));

  await open("#/notebook", ".notebook-page");

  // Whiteboard: a drawn arrow is saved to IndexedDB while the cross-tab
  // storage signal is refused.
  await open(`#/board/${encodeURIComponent(BOARD_DOCUMENT)}`, ".board-canvas");
  await drawArrow(page);
  await waitForStored(page, `board:${BOARD_DOCUMENT}`, (board) => board?.pages?.[0]?.objects?.length === 1, "the drawn arrow was not saved to IndexedDB");

  // The Mac tutor: acknowledge the disclosure in the UI and get an answer.
  await open("#/ai", ".ai-learning-studio");
  await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 })
    .catch(() => assert.fail("the Mac tutor never became ready"));
  await page.$eval(".ai-tutor__composer textarea", (field) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(field, "Why must the final holdout stay untouched?");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.click(".ai-tutor__consent input");
  await page.waitForFunction(() => document.querySelector(".ai-tutor__send")?.disabled === false, { timeout: 5_000 })
    .catch(() => assert.fail("acknowledging the local-model disclosure did not enable Send"));
  await page.$eval(".ai-tutor__send", (button) => button.click());
  await page.waitForFunction(() => [...document.querySelectorAll(".ai-tutor__message--assistant:not(.ai-tutor__message--streaming)")].some((node) => node.textContent.includes("final holdout")), { timeout: 15_000 })
    .catch(async () => assert.fail(`the Mac tutor answer never arrived (${calls.respond} requests): ${await page.evaluate(() => (document.querySelector(".ai-tutor")?.innerText || "").replace(/\s+/g, " ").slice(-700))}`));

  // On-device Lite renders, and the engine choice (localStorage) and an
  // unsent Mac draft (sessionStorage) hold for this visit although neither
  // can be stored.
  const draft = "Which choices may the validation split drive?";
  await page.$eval(".ai-tutor__composer textarea", (field, text) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, draft);
  await page.$eval('[data-ai-engine-option="phone-local"]', (button) => button.click());
  await page.waitForSelector(".ai-learning-studio[data-ai-engine='phone-local'] .phone-tutor", { timeout: 15_000 })
    .catch(() => assert.fail("On-device Lite did not render"));
  await page.evaluate(() => { location.hash = "#/home"; });
  await page.waitForSelector(".welcome-block", { timeout: 10_000 });
  await page.evaluate(() => { location.hash = "#/ai"; });
  await page.waitForSelector(".ai-learning-studio", { timeout: 10_000 });
  assert.equal(await page.$eval(".ai-learning-studio", (node) => node.dataset.aiEngine), "phone-local", "the engine choice reset on a route change");
  await page.waitForSelector(".phone-tutor", { timeout: 15_000 });
  await assertRendered("On-device Lite");
  await page.$eval('[data-ai-engine-option="mac-local"]', (button) => button.click());
  await page.waitForSelector(".ai-tutor__composer textarea", { timeout: 10_000 });
  assert.equal(await page.$eval(".ai-tutor__composer textarea", (field) => field.value), draft, "the unsent Mac tutor draft was lost across an engine switch and a route change");

  await open("#/device-evidence", ".device-evidence-page");

  // Settings: the notice shows and is announced once; Settings still works.
  await open("#/home", ".welcome-block");
  await watchAnnouncement(page);
  await openSettings(page);
  await expectAnnouncement(page);
  const first = await noticeState(page);
  assert.ok(first.visible && first.text === NOTICE, `the storage notice was not shown: ${JSON.stringify(first)}`);
  assert.equal(first.announcedRegions, 1, "the notice was announced more than once");
  // IndexedDB works in this mode, and Settings says so once a write proved it.
  assert.ok(first.detail.includes(STUDY_DATA_SENTENCE) && first.announced.includes(STUDY_DATA_SENTENCE), `with IndexedDB working the notice did not say study data is saved: ${JSON.stringify(first)}`);
  assert.ok(!first.detail.includes(STUDY_DATA_LOST), `with IndexedDB working the notice said study data is not being saved: ${JSON.stringify(first)}`);
  assert.notEqual(await saveStatusText(page), "error", "with IndexedDB working, Save status read error");
  for (const [theme, label] of THEMES) {
    await clickByText(page, ".theme-choices button", label);
    await page.waitForFunction((expected) => document.documentElement.dataset.theme === expected, { timeout: 5_000 }, theme);
    await settle(page);
    const violations = await axeViolations(page, ".settings-drawer");
    stats.axeRuns += 1;
    assert.deepEqual(violations, [], `${label}: axe found violations in Settings with the storage notice`);
  }
  await expectAnnouncementCleared(page);
  assert.ok((await noticeState(page)).visible, "the visible storage notice left with its announcement");
  await clickByText(page, ".theme-choices button", "Paper");
  await closeSettings(page);
  await openSettings(page);
  await delay(600);
  const reopened = await noticeState(page);
  assert.ok(reopened.visible, "the storage notice disappeared on reopening Settings");
  assert.equal(reopened.announced, "", "reopening Settings announced the storage notice again");
  // A vault would be forgotten when Lumen is closed or reloaded, so sync says so and stays off.
  await typePassphrase(page);
  assert.deepEqual(await syncState(page), { warning: true, createDisabled: true, joinDisabled: true }, "with storage failing, the sync card let a vault be created or joined, or did not say why not");
  // The theme was saved to IndexedDB, which blocked Web Storage never touches.
  await waitForStored(page, "profile", (profile) => profile?.settings?.theme === "paper", "a Settings change was not saved while Web Storage failed");

  // The notice fits a 320 px phone at 200% text.
  if (viewportName === "phone") {
    await page.setViewport({ width: 320, height: 640, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    await page.evaluate(() => { document.documentElement.style.fontSize = "32px"; });
    await settle(page);
    const layout = await page.evaluate(() => {
      const notice = document.querySelector(".settings-storage-notice");
      const box = notice.getBoundingClientRect();
      const text = [...notice.querySelectorAll("strong, span")].map((node) => node.getBoundingClientRect().right);
      return { scrollWidth: notice.scrollWidth, clientWidth: notice.clientWidth, left: box.left, right: box.right, textRight: Math.max(...text), viewport: document.documentElement.clientWidth };
    });
    assert.ok(layout.scrollWidth <= layout.clientWidth + 1 && layout.left >= 0 && layout.right <= layout.viewport + 1 && layout.textRight <= layout.right + 1, `at 320 px and 200% text the storage notice does not fit: ${JSON.stringify(layout)}`);
  }
};

// Chrome's own cookie blocking, set in the profile (not an injected mock):
// localStorage throws and IndexedDB will not open, so nothing lasts.
const ROUTES = [
  ["#/home", ".welcome-block"],
  ["#/library", ".library-page"],
  [`#/read/${encodeURIComponent(LECTURE)}`, ".reader-view .markdown-body h1"],
  ["#/review", ".review-center-page"],
  ["#/notebook", ".notebook-page"],
  [`#/board/${encodeURIComponent(BOARD_DOCUMENT)}`, ".board-canvas"],
  ["#/ai", ".ai-learning-studio"],
  ["#/device-evidence", ".device-evidence-page"],
];
const waitForFiles = async (directory, pattern) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const found = (await readdir(directory)).filter((name) => pattern.test(name));
    if (found.length) return found;
    await delay(100);
  }
  return [];
};
const saveStatusLine = (page) => page.evaluate(() => [...document.querySelectorAll(".settings-drawer .microcopy")].map((node) => node.textContent).find((text) => text.includes("Save status:"))?.match(/Save status: [^·]+/)?.[0] || "");
const saveStatusText = async (page) => (await saveStatusLine(page)).match(/Save status: (\w+)/)?.[1] || "";
const siteDataBlockedFlows = (viewportName) => async ({ page, context, open }) => {
  await open("#/home", ".welcome-block");
  const blocked = await page.evaluate(async () => {
    let local = "saves";
    try { localStorage.getItem("lumen.audit"); } catch (error) { local = error.name; }
    const database = await new Promise((resolve) => {
      try {
        const request = indexedDB.open("lumen-storage-blocked-audit");
        request.onsuccess = () => { request.result.close(); resolve("saves"); };
        request.onerror = () => resolve(request.error?.name || "error");
      } catch (error) {
        resolve(error.name);
      }
    });
    return { local, database };
  });
  assert.ok(blocked.local !== "saves" && blocked.database !== "saves", `Chrome's cookie blocking did not block site storage, so this case proves nothing: ${JSON.stringify(blocked)}`);

  // First open, before anything tried to save: Save status still reads
  // "saved", so the notice must not lean on it to say study data is saved.
  await watchAnnouncement(page);
  await openSettings(page);
  await expectAnnouncement(page);
  const first = await noticeState(page);
  assert.ok(first.visible && first.text === NOTICE, `the storage notice was not shown: ${JSON.stringify(first)}`);
  assert.ok(!first.detail.includes(STUDY_DATA_SENTENCE) && !first.announced.includes(STUDY_DATA_SENTENCE), `with IndexedDB blocked as well, Settings said study data is saved: ${JSON.stringify(first)}`);
  // Settings' IndexedDB check failed, so it says so and advises a backup
  // before anything tried to save, and Save status does not read "saved". It
  // promises no new try either: nothing is waiting for one.
  assert.ok(first.detail.includes(STUDY_DATA_LOST) && first.announced.includes(STUDY_DATA_LOST), `with IndexedDB blocked as well, Settings did not say study data is not being saved: ${JSON.stringify(first)}`);
  assert.equal(await saveStatusText(page), "error", "with IndexedDB blocked, Save status read as saved before the first save");
  assert.ok(!(await saveStatusLine(page)).includes("tries again"), "Save status promised a new try although nothing had changed");
  await typePassphrase(page);
  assert.deepEqual(await syncState(page), { warning: true, createDisabled: true, joinDisabled: true }, "with site data blocked, the sync card let a vault be created or joined, or did not say why not");
  await closeSettings(page);

  // Every route still renders as an entry point.
  if (viewportName === "phone") {
    for (const [hash, ready] of ROUTES.slice(1)) await open(hash, ready);
    // A board change cannot be saved either; the whiteboard says it stays
    // until storage access recovers (blocked, not full).
    await open(`#/board/${encodeURIComponent(BOARD_DOCUMENT)}`, ".board-canvas");
    await drawArrow(page);
    const boardError = await toastMatching(page, "This board change remains visible only in the current tab", "a board change that could not be saved was not reported");
    assert.ok(boardError.includes("until storage access recovers") && !boardError.includes("reduce local data"), `blocked storage was reported to the whiteboard as full: “${boardError}”`);
  }

  // Export works: the backup downloads, although its export date cannot be
  // recorded, and the toast says so instead of "Backup failed".
  const downloads = await mkdtemp(join(profileDirectory, "downloads-"));
  const session = await page.createCDPSession();
  await session.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads, browserContextId: context.id });
  await open("#/home", ".welcome-block");
  await openSettings(page);
  await clickByText(page, ".settings-drawer button", "Export backup");
  await page.waitForFunction(() => /Backup/.test(document.querySelector(".toast")?.textContent || ""), { timeout: 15_000 })
    .catch(() => assert.fail("Export backup showed no result"));
  const exported = await page.$eval(".toast", (node) => node.textContent);
  assert.ok(!exported.includes("Backup failed") && exported.includes("downloaded"), `a backup that downloaded was reported as “${exported}”`);
  assert.equal((await waitForFiles(downloads, /^lumen-notes-backup-.*\.json$/)).length, 1, "Export backup did not download its file");

  // A change cannot be saved: the toast points to a backup (storage is
  // blocked, not full), Save status turns to "error" and the notice still
  // makes no claim about study data.
  await clickByText(page, ".theme-choices button", "Night");
  await page.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("before closing or reloading"), { timeout: 15_000 })
    .catch(() => assert.fail("a change that could not be saved was not reported"));
  const unsaved = await page.$eval(".toast", (node) => node.textContent);
  assert.ok(unsaved.includes("export a backup") && !unsaved.includes("reduce local data"), `blocked storage was reported as full: “${unsaved}”`);
  await page.waitForFunction(() => [...document.querySelectorAll(".settings-drawer .microcopy")].some((node) => node.textContent.includes("Save status: error")), { timeout: 10_000 })
    .catch(async () => assert.fail(`Save status did not turn to "error" (it reads "${await saveStatusText(page)}")`));
  const after = await noticeState(page);
  assert.ok(after.visible && !after.detail.includes(STUDY_DATA_SENTENCE), `after a failed save the notice said study data is saved: ${JSON.stringify(after)}`);
  assert.ok(after.detail.includes(STUDY_DATA_LOST), `after a failed save the notice did not say study data is not being saved: ${JSON.stringify(after)}`);
};

// Issue #139 review: IndexedDB works when Settings opens (so the notice says
// study data is saved, and announces it), then fails. The visible notice
// drops that sentence; a status region must never keep it. Only a failure
// inside the announcement's 5 s stay tests that, so a run that lands later
// is repeated on a new document.
const watchStaleAnnouncement = (page) => page.evaluate((sentence) => {
  const result = { frames: 0, stale: 0, droppedAt: 0 };
  window.__lumenAuditStale = result;
  const sample = () => {
    result.frames += 1;
    const visible = document.querySelector(".settings-drawer .settings-storage-notice span")?.textContent || "";
    if (!visible.includes(sentence)) {
      if (!result.droppedAt) result.droppedAt = performance.now();
      if ([...document.querySelectorAll(".settings-drawer [role='status']")].some((node) => node.textContent.includes(sentence))) result.stale += 1;
    }
    if (result.frames < 1_800) requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
}, STUDY_DATA_SENTENCE);
const studyDataFailsLaterFlows = async ({ page, open }) => {
  for (let attempt = 1; ; attempt += 1) {
    await open("#/home", ".welcome-block");
    await watchAnnouncement(page);
    await openSettings(page);
    await expectAnnouncement(page);
    const first = await noticeState(page);
    assert.ok(first.announced.includes(STUDY_DATA_SENTENCE), `with IndexedDB working the announcement did not say study data is saved: ${JSON.stringify(first)}`);
    await watchStaleAnnouncement(page);
    // IndexedDB now refuses every transaction, as a store that fails mid-visit does.
    await page.evaluate(() => {
      IDBDatabase.prototype.transaction = function transaction() { throw new DOMException("The database connection is closing.", "InvalidStateError"); };
    });
    await clickByText(page, ".theme-choices button", "Night");
    await page.waitForFunction(() => [...document.querySelectorAll(".settings-drawer .microcopy")].some((node) => node.textContent.includes("Save status: error")), { timeout: 10_000 })
      .catch(async () => assert.fail(`a save that IndexedDB refused did not turn Save status to "error" (it reads "${await saveStatusText(page)}")`));
    await delay(300);
    const { filledAt } = await page.evaluate(() => window.__lumenAuditAnnouncement);
    const stale = await page.evaluate(() => window.__lumenAuditStale);
    assert.ok(stale.droppedAt > 0, "the visible notice kept saying study data is saved after a save failed");
    const after = await noticeState(page);
    assert.ok(after.detail.includes(STUDY_DATA_LOST), `after IndexedDB failed the notice did not say study data is not being saved: ${JSON.stringify(after)}`);
    if (stale.droppedAt - filledAt < 4_500) {
      assert.equal(stale.stale, 0, `a status region kept saying study data is saved after the notice dropped it (${stale.stale} of ${stale.frames} frames)`);
      return;
    }
    assert.ok(attempt < 3, `three runs finished after the announcement had left its region (last ${Math.round(stale.droppedAt - filledAt)} ms after it), so nothing was tested`);
  }
};

// Issue #139 review: a nearly full store refuses large values and takes
// small ones. The budget-ledger mirror is refused on every save, which must
// not make Settings say preferences are not saved (they are) or lock sync.
// A vault the browser refuses to store lasts this visit only and says so,
// on creating and on joining.
const NEARLY_FULL_STORE = {
  name: "nearly full store",
  // Values over 64 characters (the ledger mirror, a vault membership) are
  // refused; the probe and small preferences land.
  install: () => {
    const store = Storage.prototype.setItem;
    Storage.prototype.setItem = function setItem(key, value) {
      if (String(value).length > 64) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
      return store.call(this, key, value);
    };
  },
};
const fullStoreFlows = async ({ page, open }) => {
  await open("#/home", ".welcome-block");
  await openSettings(page);
  await clickByText(page, ".theme-choices button", "Night");
  await waitForStored(page, "profile", (profile) => profile?.settings?.theme === "dark", "a Settings change was not saved with a nearly full Web Storage");
  await delay(600);
  assert.equal(await page.evaluate(() => localStorage.getItem("lumen-ai-notes-fallback")), null, "the budget-ledger mirror was stored, so this case proves nothing");
  assert.equal((await noticeState(page)).visible, false, "a refused large write made Settings say preferences are not being saved, although small ones are");
  await typePassphrase(page);
  assert.deepEqual(await syncState(page), { warning: false, createDisabled: false, joinDisabled: false }, "a refused large write locked sync, although small writes land");

  const created = await createVault(page);
  assert.ok(created.includes(VAULT_FOR_VISIT), `a vault the browser did not store was reported as lasting: “${created}”`);
  await page.waitForSelector(".settings-drawer .sync-status-line", { timeout: 5_000 });
  assert.ok(await syncVisitNoteShown(page), "once its toast had gone, nothing said the new vault lasts this visit only");
  await open("#/home", ".welcome-block");
  await openSettings(page);
  assert.equal(await page.$(".settings-drawer .sync-status-line"), null, "a vault the browser did not store came back after a reload");

  await typePassphrase(page);
  const joined = await joinPeerVault(page);
  assert.ok(joined.includes(MEMBERSHIP_NOT_SAVED), `joining a vault the browser did not store was reported as lasting: “${joined}”`);
  assert.ok(await syncVisitNoteShown(page), "once its toast had gone, nothing said the joined vault lasts this visit only");
};

// Issue #139 review: IndexedDB refuses while Settings opens, then works
// again. The probe runs again whenever Save status changes, so the next save
// that lands must bring back "saved separately" and Save status "saved".
const studyDataRecoversFlows = async ({ page, open }) => {
  await open("#/home", ".welcome-block");
  await page.evaluate(() => {
    window.__lumenAuditTransaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function transaction() { throw new DOMException("The database connection is closing.", "InvalidStateError"); };
  });
  await openSettings(page);
  await page.waitForFunction((lost) => document.querySelector(".settings-drawer .settings-storage-notice span")?.textContent.includes(lost), { timeout: 10_000 }, STUDY_DATA_LOST)
    .catch(async () => assert.fail(`with IndexedDB refusing, the notice did not say study data is not being saved: ${JSON.stringify(await noticeState(page))}`));
  assert.equal(await saveStatusText(page), "error", "with IndexedDB refusing, Save status did not read error");
  await page.evaluate(() => { IDBDatabase.prototype.transaction = window.__lumenAuditTransaction; });
  await clickByText(page, ".theme-choices button", "Night");
  await waitForStored(page, "profile", (profile) => profile?.settings?.theme === "dark", "the theme was not saved once IndexedDB worked again");
  await page.waitForFunction((saved) => document.querySelector(".settings-drawer .settings-storage-notice span")?.textContent.includes(saved)
      && [...document.querySelectorAll(".settings-drawer .microcopy")].some((node) => node.textContent.includes("Save status: saved")), { timeout: 10_000 }, STUDY_DATA_SENTENCE)
    .catch(async () => assert.fail(`after IndexedDB recovered and a save landed, Settings still said study data is not being saved (Save status "${await saveStatusText(page)}"): ${JSON.stringify(await noticeState(page))}`));
};

// Issue #147: Storage health with failing Cache Storage. Chrome's cookie
// blocking rejects every Cache Storage call with a SecurityError whose text
// the panel used to show; the other kinds are injected into a working
// browser. The copy is pinned in src/lib/storageFailure.test.mjs.
const OFFLINE_FILES_BLOCKED = "This browser is not saving offline files on this device";
const OFFLINE_FILES_FULL = "This browser has no room for more offline files";
const STORAGE_DETAILS_UNAVAILABLE = "Storage details are unavailable right now";
const HEALTH_TITLES = [OFFLINE_FILES_BLOCKED, OFFLINE_FILES_FULL, STORAGE_DETAILS_UNAVAILABLE];
// The cleanup's fixed sentence for a failure that is not one of Lumen's own checks.
const CLEANUP_FAILED = "Optional cache cleanup failed. Offline files were kept.";
// Words only a browser's own error text uses; the injected errors carry the marker.
const RAW_STORAGE_ERROR = /Failed to execute|CacheStorage|StorageManager|security policy|DOMException|SecurityError|NotAllowedError|QuotaExceededError|UnknownError|TypeError/;
const RAW_MARKER = "lumen-raw-147";
const REFRESH_HEALTH = ".settings-drawer .storage-health button[aria-label='Refresh storage estimate']";
// The message wears the #139 notice's tokens in every theme.
const HEALTH_TOKEN_SAMPLES = [
  { selector: ".settings-drawer .storage-health-message", property: "backgroundColor", token: "--gold-soft" },
  { selector: ".settings-drawer .storage-health-message strong", property: "color", token: "--ai-warn" },
  { selector: ".settings-drawer .storage-health-message span", property: "color", token: "--ink" },
];
const storageHealthReady = (page) => page.waitForFunction((selector) => {
  const refresh = document.querySelector(selector);
  return Boolean(refresh) && !refresh.disabled;
}, { timeout: 15_000 }, REFRESH_HEALTH).catch(() => assert.fail("Storage health never finished measuring"));
const storageHealthState = (page) => page.$eval(".settings-drawer .storage-health", (panel) => {
  const message = panel.querySelector(".storage-health-message");
  const row = (label) => [...panel.querySelectorAll(".storage-breakdown > div")].find((item) => item.querySelector("dt")?.textContent === label)?.querySelector("dd")?.textContent || "";
  return {
    text: panel.innerText,
    title: message?.querySelector("strong")?.textContent || "",
    detail: message?.querySelector("span")?.textContent || "",
    visible: Boolean(message?.getClientRects().length),
    quotaLine: panel.querySelector(".storage-health-heading small")?.textContent || "",
    workspace: panel.querySelector(".storage-budget-line strong")?.textContent || "",
    workspaceMeter: Boolean(panel.querySelector(".storage-meter.workspace")),
    profile: row("Study profile"),
    boards: row("Whiteboards"),
    offlineAssets: row("Offline assets"),
    announced: [...panel.querySelectorAll("[role='status']")].map((node) => node.textContent).join(" | "),
  };
});
// Counts the times a status region in Storage health filled with `title`, and
// how many of those regions had been on screen empty first: a region inserted
// already filled may never be announced.
const watchHealthAnnouncements = (page, title) => page.evaluate((expected) => {
  const result = { fills: 0, filledAfterEmpty: 0 };
  window.__lumenAuditHealth = result;
  const seenEmpty = new WeakSet();
  const holding = new WeakSet();
  const scan = () => {
    for (const region of document.querySelectorAll(".storage-health [role='status']")) {
      if (!region.textContent.trim()) {
        seenEmpty.add(region);
        holding.delete(region);
      } else if (region.textContent.includes(expected) && !holding.has(region)) {
        holding.add(region);
        result.fills += 1;
        if (seenEmpty.has(region)) result.filledAfterEmpty += 1;
      }
    }
  };
  new MutationObserver(scan).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  scan();
}, title);
const healthAnnouncements = (page) => page.evaluate(() => window.__lumenAuditHealth);
// Changes what the browser answers with `install`, presses Refresh and waits
// until Storage health shows `title` ("" for no message).
const refreshHealth = async (page, title, install, ...args) => {
  await page.evaluate(install, ...args);
  await page.$eval(REFRESH_HEALTH, (button) => button.click());
  await page.waitForFunction((selector, expected) => {
    const refresh = document.querySelector(selector);
    const shown = document.querySelector(".settings-drawer .storage-health-message strong")?.textContent || "";
    return Boolean(refresh) && !refresh.disabled && shown === expected;
  }, { timeout: 15_000 }, REFRESH_HEALTH, title)
    .catch(async () => assert.fail(`after Refresh Storage health did not show ${title ? `“${title}”` : "no message"}: ${JSON.stringify(await storageHealthState(page))}`));
  return storageHealthState(page);
};
// Every Cache Storage listing fails with `name` and the marker as its text;
// "TypeError" stands for a failure that is no storage refusal at all.
const refuseCacheKeys = (marker, name) => {
  window.__lumenAuditKeys ||= CacheStorage.prototype.keys;
  CacheStorage.prototype.keys = function keys() {
    return Promise.reject(name === "TypeError" ? new TypeError(`${marker} TypeError`) : new DOMException(`${marker} ${name}`, name));
  };
};
// Cache Storage answers again; the quota estimate is refused instead.
const refuseEstimateOnly = (marker) => {
  CacheStorage.prototype.keys = window.__lumenAuditKeys;
  StorageManager.prototype.estimate = function estimate() {
    return Promise.reject(new DOMException(`${marker} NotAllowedError`, "NotAllowedError"));
  };
};
// How many of this build's offline files the service worker has stored, and,
// for a failure message, what state the worker is in.
const offlineFileCount = (page) => page.evaluate(async () => {
  let files = 0;
  for (const name of await caches.keys()) {
    if (name.startsWith("lumen-ai-notes-v")) files += (await (await caches.open(name)).keys()).length;
  }
  return files;
});
const serviceWorkerState = (page) => page.evaluate(async () => {
  const registration = await navigator.serviceWorker.getRegistration();
  return `controlled: ${Boolean(navigator.serviceWorker.controller)}, installing: ${registration?.installing?.state || "none"}, waiting: ${registration?.waiting?.state || "none"}, active: ${registration?.active?.state || "none"}`;
});
// The cleanup's server check fails the way a browser's own failed fetch does,
// with the marker in its text; every other request goes through unchanged.
const refuseHealthFetch = (marker) => {
  window.__lumenAuditFetch ||= window.fetch;
  window.fetch = (input, init) => (new URL(input instanceof Request ? input.url : String(input), location.href).pathname === "/api/health"
    ? Promise.reject(new TypeError(`${marker} Failed to fetch`))
    : window.__lumenAuditFetch(input, init));
};
// The auto-probe the device-evidence page posts the moment its checks exist:
// the same `auto` object its downloaded and copied reports carry.
const postedAutoProbe = async (calls) => {
  const report = await pollValue(() => calls.evidence.find((payload) => payload?.kind === "auto-probe") || null, Boolean, { timeout: 10_000 });
  assert.ok(report, "the device-evidence page posted no auto-probe");
  return report;
};
const evidenceRow = (page, label) => page.$$eval(".evidence-grid > div", (rows, term) => rows.find((row) => row.querySelector("dt")?.textContent === term)?.querySelector("dd")?.textContent || "", label);

// Chrome's cookie blocking: the message, never the browser's words, announced
// once, kept on Refresh and reopening, in the theme's tokens, axe-clean, and
// fitting a 320 px phone at 200% text and phone landscape. Device evidence then
// records Cache Storage's error name, never its text.
const storageHealthBlockedFlows = (viewportName) => async ({ page, open, calls }) => {
  await open("#/home", ".welcome-block");
  const refusal = await page.evaluate(() => caches.keys().then(() => null, (error) => ({ name: error.name, message: error.message })));
  assert.ok(refusal?.message, `Chrome's cookie blocking did not refuse Cache Storage, so this case proves nothing: ${JSON.stringify(refusal)}`);
  await watchHealthAnnouncements(page, OFFLINE_FILES_BLOCKED);
  await openSettings(page);
  await storageHealthReady(page);
  const first = await storageHealthState(page);
  assert.ok(!first.text.includes(refusal.message) && !RAW_STORAGE_ERROR.test(first.text), `Storage health showed the browser's own error text: ${JSON.stringify(first.text)}`);
  assert.ok(first.visible && first.title === OFFLINE_FILES_BLOCKED, `Storage health did not say offline files are not being saved: ${JSON.stringify(first)}`);
  assert.ok(first.detail.startsWith("Reading online works as usual during this visit") && first.detail.includes("lectures will not open offline"), `the message did not say what still works and what does not: “${first.detail}”`);
  assert.equal(first.offlineAssets, "Not measured", "a Cache Storage the browser refused was shown as a measured size");
  assert.match(first.quotaLine, / used by this origin$/, "the quota estimate, which Chrome still answers, was dropped with the refused Cache Storage");
  assert.doesNotMatch(first.workspace, /\/ 0 B$/, "the workspace limit read 0 B");
  // The blocked database cannot be read either, so the workspace was not measured.
  assert.equal(first.workspace, "Not measured", `a workspace budget the blocked database could not measure was shown as measured: “${first.workspace}”`);
  assert.equal(first.profile, "Not measured", `a study profile the blocked database could not measure was shown as measured: “${first.profile}”`);
  assert.equal(first.boards, "Not measured", `whiteboards the blocked database could not measure were shown as measured: “${first.boards}”`);
  assert.equal(first.workspaceMeter, false, "a workspace meter was drawn for a budget that could not be measured");
  await page.waitForFunction(() => window.__lumenAuditHealth.fills > 0, { timeout: 8_000 })
    .catch(() => assert.fail("Storage health did not announce its message"));
  assert.deepEqual(await healthAnnouncements(page), { fills: 1, filledAfterEmpty: 1 }, "the Storage health message went into a status region that was never on screen empty");
  for (const [theme, label] of THEMES) {
    await clickByText(page, ".theme-choices button", label);
    const applied = await waitForTheme(page, theme, { samples: HEALTH_TOKEN_SAMPLES });
    assert.ok(applied.ok, `${label}: the Storage health message did not wear the theme's tokens: ${applied.reason}`);
    const violations = await axeViolations(page, ".settings-drawer");
    stats.axeRuns += 1;
    assert.deepEqual(violations, [], `${label}: axe found violations in Settings with the Storage health message`);
  }
  await page.waitForFunction(() => ![...document.querySelectorAll(".storage-health [role='status']")].some((node) => node.textContent.trim()), { timeout: 10_000 })
    .catch(() => assert.fail("the Storage health message stayed in a status region after it was announced, so browse mode reads it twice"));
  await page.$eval(REFRESH_HEALTH, (button) => button.click());
  await storageHealthReady(page);
  // Closing Settings would cancel a re-armed announcement, so Refresh is checked first.
  await delay(600); // bounds a check that something must not happen: Refresh must not re-arm the announcement
  assert.equal((await healthAnnouncements(page)).fills, 1, "Refresh announced the Storage health message again");
  await closeSettings(page);
  await openSettings(page);
  await storageHealthReady(page);
  const reopened = await storageHealthState(page);
  assert.ok(reopened.visible && reopened.title === OFFLINE_FILES_BLOCKED && !reopened.text.includes(refusal.message) && !RAW_STORAGE_ERROR.test(reopened.text), `after Refresh and reopening Settings Storage health changed: ${JSON.stringify(reopened)}`);
  await delay(600); // bounds a check that something must not happen: the announcement waits 250 ms
  assert.equal((await healthAnnouncements(page)).fills, 1, "Refresh or reopening Settings announced the Storage health message again");
  if (viewportName === "phone") {
    for (const [label, viewport, fontSize] of [
      ["at 320 px and 200% text", { width: 320, height: 640, deviceScaleFactor: 1, isMobile: true, hasTouch: true }, "32px"],
      ["in phone landscape", { width: 852, height: 393, deviceScaleFactor: 1, isMobile: true, hasTouch: true }, ""],
    ]) {
      await page.setViewport(viewport);
      await page.evaluate((size) => { document.documentElement.style.fontSize = size; }, fontSize);
      await settle(page);
      const layout = await page.$eval(".settings-drawer .storage-health-message", (message) => {
        const box = message.getBoundingClientRect();
        const text = [...message.querySelectorAll("strong, span")].map((node) => node.getBoundingClientRect().right);
        return { scrollWidth: message.scrollWidth, clientWidth: message.clientWidth, left: box.left, right: box.right, textRight: Math.max(...text), viewport: document.documentElement.clientWidth };
      });
      assert.ok(layout.scrollWidth <= layout.clientWidth + 1 && layout.left >= 0 && layout.right <= layout.viewport + 1 && layout.textRight <= layout.right + 1, `${label} the Storage health message does not fit: ${JSON.stringify(layout)}`);
    }
  }
  await open("#/device-evidence", ".device-evidence-page");
  await page.waitForSelector(".evidence-grid", { timeout: 10_000 });
  const report = await postedAutoProbe(calls);
  assert.equal(report.auto.cacheStorageError, refusal.name, "the device-evidence report did not record Cache Storage's error name");
  assert.equal(report.auto.storageManagerError, "", "the device-evidence report recorded a StorageManager error Chrome never raised");
  assert.ok(!JSON.stringify(report).includes(refusal.message), "the device-evidence report carried the browser's error text, not only its name");
  assert.equal(await evidenceRow(page, "Offline caches"), `unavailable (${refusal.name})`, "the device-evidence page did not show Cache Storage's error name");
};

// Each other kind, injected into a working browser, gets its own plain
// message; a refused estimate alone keeps the plain quota line, and device
// evidence then records StorageManager's error name, never its text.
const injectedHealthFailureFlows = async ({ page, open, calls }) => {
  await open("#/home", ".welcome-block");
  await openSettings(page);
  await storageHealthReady(page);
  const healthy = await storageHealthState(page);
  assert.ok(!healthy.visible && healthy.offlineAssets !== "Not measured" && healthy.workspace !== "Not measured" && !healthy.announced.trim(), `with working storage Storage health reported a failure: ${JSON.stringify(healthy)}`);
  // A cleanup that fails on a browser error says so in a fixed sentence, never
  // in the browser's words. It is offered once this build's offline files are
  // stored, so the panel measures them again first.
  const offlineFiles = await pollValue(() => offlineFileCount(page), (files) => files > 0, { timeout: 30_000 });
  assert.ok(offlineFiles > 0, `the service worker never stored this build's offline files, so the cleanup could not be tried (${await serviceWorkerState(page)})`);
  await page.$eval(REFRESH_HEALTH, (button) => button.click());
  await page.waitForSelector(".settings-drawer .storage-cleanup:not([disabled])", { timeout: 15_000 })
    .catch(async () => assert.fail(`with offline files stored, Storage health did not offer the cleanup: ${JSON.stringify(await storageHealthState(page))}`));
  await page.evaluate(refuseHealthFetch, RAW_MARKER);
  await dismissToasts(page);
  await page.$eval(".settings-drawer .storage-cleanup", (button) => button.click());
  // An error toast closes after 10 s, so this waits 8 s: a wrong toast is still on screen for the failure to quote.
  const cleanupToast = await toastMatching(page, CLEANUP_FAILED, "a cleanup that failed on a browser error did not say that offline files were kept", 8_000);
  assert.ok(!cleanupToast.includes(RAW_MARKER) && !cleanupToast.includes("Failed to fetch"), `a cleanup that failed on a browser error showed the browser's own text: “${cleanupToast}”`);
  await page.evaluate(() => { window.fetch = window.__lumenAuditFetch; });
  // The failed cleanup measures the panel again; wait until that has finished.
  await storageHealthReady(page);
  for (const [name, title] of [["NotAllowedError", OFFLINE_FILES_BLOCKED], ["QuotaExceededError", OFFLINE_FILES_FULL], ["TypeError", STORAGE_DETAILS_UNAVAILABLE]]) {
    const state = await refreshHealth(page, title, refuseCacheKeys, RAW_MARKER, name);
    assert.ok(!state.text.includes(RAW_MARKER) && !RAW_STORAGE_ERROR.test(state.text), `a Cache Storage ${name} showed the browser's own text: ${JSON.stringify(state.text)}`);
    assert.equal(state.offlineAssets, "Not measured", `a Cache Storage ${name} was shown as a measured size`);
  }
  // The last message is announced; once it has gone, no status region keeps it.
  await page.waitForFunction((title) => [...document.querySelectorAll(".storage-health [role='status']")].some((node) => node.textContent.includes(title)), { timeout: 8_000 }, STORAGE_DETAILS_UNAVAILABLE)
    .catch(() => assert.fail("Storage health did not announce a Cache Storage failure"));
  const estimateOnly = await refreshHealth(page, "", refuseEstimateOnly, RAW_MARKER);
  assert.equal(estimateOnly.quotaLine, "Browser quota estimate unavailable", "a refused quota estimate did not say the estimate is unavailable");
  assert.ok(!estimateOnly.text.includes(RAW_MARKER) && !RAW_STORAGE_ERROR.test(estimateOnly.text), `a refused quota estimate showed the browser's own text: ${JSON.stringify(estimateOnly.text)}`);
  assert.notEqual(estimateOnly.offlineAssets, "Not measured", "with Cache Storage answering again, offline assets were not measured");
  assert.ok(!HEALTH_TITLES.some((title) => estimateOnly.announced.includes(title)), `a status region kept a message that had gone: “${estimateOnly.announced}”`);
  await closeSettings(page);
  await page.evaluate(() => { location.hash = "#/device-evidence"; });
  await page.waitForSelector(".device-evidence-page .evidence-grid", { timeout: 15_000 });
  const report = await postedAutoProbe(calls);
  assert.equal(report.auto.storageManagerError, "NotAllowedError", "the device-evidence report did not record StorageManager's error name");
  assert.equal(report.auto.cacheStorageError, "", "with Cache Storage answering, the device-evidence report recorded a Cache Storage error");
  assert.ok(!JSON.stringify(report).includes(RAW_MARKER), "the device-evidence report carried the browser's error text, not only its name");
  assert.equal(await evidenceRow(page, "Persistent storage"), "query failed (NotAllowedError)", "the device-evidence page did not show StorageManager's error name");
};

// --- Stored work and a database that fails for a while ---------------------

const UNREADABLE = "Your saved work could not be read. Nothing was changed.";
// Each of the two sentences has a line of its own, at every width.
const assertSentencesApart = async (page, where) => {
  const lines = await page.$eval(".read-failure :is(h1, h2)", (heading) => {
    const topOf = (text) => {
      const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const start = walker.currentNode.data.indexOf(text);
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(walker.currentNode, start);
        range.setEnd(walker.currentNode, start + text.length);
        return range.getBoundingClientRect().top;
      }
      return NaN;
    };
    return ["Your", "read.", "Nothing", "changed."].map((text) => Math.round(topOf(text)));
  });
  assert.ok(lines[0] === lines[1] && lines[1] < lines[2] && lines[2] === lines[3], `${where}: the message breaks inside a sentence (${JSON.stringify(lines)})`);
};
const STORED_NOTE = "The holdout stays closed until the end.";
const NOTE_FIELD = ".personal-note-panel textarea";
const WIDE = { width: 1440, height: 900, deviceScaleFactor: 1 };
const NARROW = { width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true };

// `window.__lumenAudit.database` and `.reserve` say whether each store works. In
// a new document both do: `openWithoutDatabase` is the way to a page that starts
// with a failing one. A failing database refuses to open and aborts every
// transaction; one that "hangs" takes every write and never answers. `keeps`
// names a record whose deletion is undone, `refuses` one that is never stored,
// and with `reads` "hang" no read is answered. `slow` is how many milliseconds
// the next write takes, and `stored` holds each record as the last finished
// write left it: a read would wait for the writes before it. The audit itself
// reads and writes through the browser's own functions, whatever the page is
// told.
const installDatabaseFailure = () => {
  if (location.protocol === "about:") return; // the blank page between two routes has no storage
  const audit = { database: "works", reserve: "works", keeps: "", refuses: "", reads: "work", slow: 0, stored: {}, hung: 0, open: IDBFactory.prototype.open, transaction: IDBDatabase.prototype.transaction };
  window.__lumenAudit = audit;
  IDBFactory.prototype.open = function open(name, ...rest) {
    if (audit.database === "fails" && name === "lumen-ai-notes") throw new DOMException("Internal error opening backing store for indexedDB.open.", "UnknownError");
    return audit.open.call(this, name, ...rest);
  };
  IDBDatabase.prototype.transaction = function transaction(...parameters) {
    const writes = parameters[1] === "readwrite";
    if (this.name === "lumen-ai-notes" && (writes ? audit.database === "hangs" : audit.reads === "hang")) {
      audit.hung += 1;
      const silent = () => ({});
      return { objectStore: () => ({ get: silent, put: silent, delete: silent, clear: silent, getAll: silent, getAllKeys: silent }), abort() {} };
    }
    const opened = audit.transaction.apply(this, parameters);
    if (audit.database === "fails" && this.name === "lumen-ai-notes") queueMicrotask(() => { try { opened.abort(); } catch { /* already finished */ } });
    return opened;
  };
  const remove = IDBObjectStore.prototype.delete;
  IDBObjectStore.prototype.delete = function kept(key) {
    if (audit.keeps && audit.keeps === key) queueMicrotask(() => { try { this.transaction.abort(); } catch { /* already finished */ } });
    return remove.call(this, key);
  };
  const { put } = IDBObjectStore.prototype;
  IDBObjectStore.prototype.put = function refused(value, key) {
    if (audit.refuses && audit.refuses === key) queueMicrotask(() => { try { this.transaction.abort(); } catch { /* already finished */ } });
    if (this.transaction.db.name === "lumen-ai-notes") {
      this.transaction.addEventListener("complete", () => { audit.stored[key] = value; });
      // A transaction stays open as long as something is asked of it.
      const end = performance.now() + audit.slow;
      const ask = () => { if (performance.now() < end) this.count().onsuccess = ask; };
      if (audit.slow) ask();
      audit.slow = 0;
    }
    return put.call(this, value, key);
  };
  const { setItem } = Storage.prototype;
  Storage.prototype.setItem = function guarded(key, value) {
    if (audit.reserve === "fails" && key === "lumen-ai-notes-fallback") throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    return setItem.call(this, key, value);
  };
};
const databaseWorks = (page, works, reserveWorks = true) => page.evaluate((database, reserve) => {
  Object.assign(window.__lumenAudit, { database, reserve });
}, works ? "works" : "fails", reserveWorks ? "works" : "fails");
// The browser itself carries the failure to the new document: what a slow page
// writes to sessionStorage just before it is left can be lost.
const openWithoutDatabase = async (page, open, hash, ready) => {
  const { identifier } = await page.evaluateOnNewDocument(() => { if (window.__lumenAudit) window.__lumenAudit.database = "fails"; });
  try {
    await open(hash, ready, async () => {
      assert.equal(await page.evaluate(() => window.__lumenAudit?.database), "fails", "the test's database failure did not reach the new page");
    });
  } finally {
    await page.removeScriptToEvaluateOnNewDocument(identifier);
  }
};

// Reads every stored record, after writing `records` if there are any.
const storedRecords = (page, records = null) => page.evaluate((writes) => new Promise((resolve, reject) => {
  const request = window.__lumenAudit.open.call(indexedDB, "lumen-ai-notes", 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const connection = request.result;
    const transaction = window.__lumenAudit.transaction.call(connection, "study-data", writes ? "readwrite" : "readonly");
    const store = transaction.objectStore("study-data");
    if (writes) {
      store.clear();
      for (const [key, value] of Object.entries(writes)) store.put(value, key);
    }
    const keys = store.getAllKeys();
    const values = store.getAll();
    transaction.oncomplete = () => {
      connection.close();
      resolve(Object.fromEntries(keys.result.map((key, index) => [key, values.result[index]])));
    };
    transaction.onabort = () => reject(transaction.error);
  };
}), records);

// What must survive, by id and text.
const workIn = (records) => ({
  notes: records.profile.personalNotes,
  bookmarks: records.profile.bookmarks,
  cards: Object.fromEntries(records.profile.reviewItems.map((card) => [card.id, [card.front, card.back, card.dueAt, card.reviewCount]])),
  grades: records.profile.reviewAttempts.map((attempt) => attempt.id).sort(),
  documents: Object.fromEntries(records.profile.customDocuments.map((doc) => [doc.id, doc.raw])),
  board: Object.fromEntries((records[`board:${BOARD_DOCUMENT}`]?.pages || []).flatMap((boardPage) => boardPage.objects.map((object) => [object.id, [object.tool, object.text, object.points?.[0]?.x, object.points?.[0]?.y]]))),
});
const reserveKeys = (page) => page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem("lumen-ai-notes-fallback") || "{}")).filter((key) => !key.startsWith("__lumen")));

// Weeks of invented work, stored as the app stores it, and one ordinary save.
const storeWork = async (page, open) => {
  const day = (number) => new Date(Date.now() - (30 - number) * 86_400_000);
  const card = (id) => ({ id, type: "basic", front: `Question ${id}`, back: `Answer ${id}`, documentId: LECTURE, tags: [], dueAt: day(0).toISOString(), createdAt: day(0).toISOString(), updatedAt: day(0).toISOString() });
  let profile = normalizeProfile({
    ...initialProfile,
    personalNotes: { [LECTURE]: STORED_NOTE, [BOARD_DOCUMENT]: "Start with part one." },
    bookmarks: [LECTURE, BOARD_DOCUMENT],
    customDocuments: [{ id: "custom/mine.md", title: "My summary", raw: "# My summary", tags: [], createdAt: day(1).toISOString(), updatedAt: day(1).toISOString() }],
    reviewItems: ["c1", "c2", "c3"].map(card),
  });
  ["c1", "c2", "c1"].forEach((id, index) => {
    const now = day(index * 4 + 1);
    const usage = recordReviewUsage(profile.reviewSessions, profile.reviewItems.find((item) => item.id === id), now);
    const graded = gradeReviewItem(profile.reviewItems.find((item) => item.id === id), "good", now, 900, { confidence: 4, sessionKind: usage.kind, sessionKey: usage.sessionKey });
    profile = normalizeProfile({ ...profile, reviewSessions: usage.sessions, reviewItems: profile.reviewItems.map((item) => item.id === id ? graded.item : item), reviewAttempts: [...profile.reviewAttempts, { ...graded.attempt, id: `g${index}` }] });
  });
  const empty = normalizeBoardDocument(undefined);
  const board = normalizeBoardDocument({ ...empty, pages: [{ ...empty.pages[0], objects: ["b1", "b2"].map((id, index) => ({ id, tool: "text", text: `Label ${id}`, color: "#17283e", fill: "#fff1a8", width: 3, fontSize: 24, points: [{ x: 0.2 + index * 0.3, y: 0.3 }] })) }] });
  await open("#/home", ".app-shell");
  await storedRecords(page, { profile, [`board:${BOARD_DOCUMENT}`]: board });
  await open("#/home", ".app-shell");
  await openSettings(page);
  await clickByText(page, ".theme-choices button", "Night");
  await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem("lumen-ai-notes-fallback") || "{}").__lumenStorageBudgetLedger?.recordBytes || {}).length === 2, { timeout: 10_000 })
    .catch(() => assert.fail("the record list with the profile and the board never reached the reserve store"));
  const work = workIn(await storedRecords(page));
  assert.deepEqual([Object.keys(work.notes).length, Object.keys(work.cards), work.grades, Object.keys(work.board)], [2, ["c1", "c2", "c3"], ["g0", "g1", "g2"], ["b1", "b2"]], "the invented work was not stored as written");
  return work;
};
const openNote = async (page, open) => {
  await open(`#/read/${encodeURIComponent(LECTURE)}`, ".reader-view .markdown-body h1");
  await page.$eval('.reader-view button[aria-label="Personal notes"]', (button) => button.click());
  await page.waitForSelector(NOTE_FIELD, { timeout: 5_000 });
};
const noteText = (page) => page.$eval(NOTE_FIELD, (field) => field.value);
const typeAfterNote = async (page, text) => {
  await page.focus(NOTE_FIELD);
  await page.$eval(NOTE_FIELD, (field) => field.setSelectionRange(field.value.length, field.value.length));
  await page.keyboard.type(text);
};
const noteStatus = (page) => page.$eval(".personal-note-panel > span", (node) => node.textContent);
const waitForStoredWork = async (page, expected, message, timeout = 15_000) => {
  const work = await pollValue(async () => workIn(await storedRecords(page)), (current) => isDeepStrictEqual(current, expected), { timeout });
  assert.deepEqual(work, expected, message);
};
const tabTo = async (page, selector) => {
  for (let press = 0; press < 60; press += 1) {
    if (await page.evaluate((target) => document.activeElement?.matches(target), selector)) return;
    await page.keyboard.press("Tab");
  }
  assert.fail(`the Tab key never reached ${selector}`);
};
const assertFits = async (page, where) => {
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, screen: document.documentElement.clientWidth }));
  assert.ok(size.content <= size.screen, `${where} is wider than the screen: ${JSON.stringify(size)}`);
};
const assertAccessible = async (page, selector, where) => {
  const violations = await axeViolations(page, selector);
  stats.axeRuns += 1;
  assert.deepEqual(violations, [], `axe found violations on ${where}`);
};

// The database can't be read when Lumen opens: the screen says so, nothing is
// stored, and "Try again" shows everything without a reload.
const unreadableStartFlows = async ({ page, open }) => {
  const work = await storeWork(page, open);
  const before = await storedRecords(page);
  await databaseWorks(page, false);
  await openWithoutDatabase(page, open, `#/read/${encodeURIComponent(LECTURE)}`, ".read-failure");
  assert.equal(await page.$eval(".read-failure h1", (heading) => heading.textContent), UNREADABLE);
  assert.ok((await page.$eval(".read-failure", (node) => node.textContent)).includes("If this stays, close every Lumen tab and restart the browser."), "the screen did not say what to do if it stays");
  assert.equal(await page.$(".app-shell"), null, "an empty workspace stood behind the message");
  await assertSentencesApart(page, "the screen for unreadable work");
  await assertFits(page, "the screen for unreadable work");
  await assertAccessible(page, ".app-loading", "the screen for unreadable work");
  await tabTo(page, ".read-failure button");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".read-failure [role='status']").textContent === "Your saved work still could not be read.", { timeout: 5_000 })
    .catch(() => assert.fail("a second failed try was not reported"));
  assert.ok(await page.evaluate(() => document.activeElement.matches(".read-failure button")), "a failed try took the focus from the button");
  await delay(600); // bounds a check that something must not happen: a save waits 400 ms
  assert.deepEqual(await storedRecords(page), before, "something was stored while the work could not be read");
  assert.deepEqual(await reserveKeys(page), [], "something was put aside while the work could not be read");
  await page.evaluate(() => { window.__lumenAuditSameDocument = true; });
  await databaseWorks(page, true);
  await page.keyboard.press("Enter");
  await page.waitForSelector(".reader-view .markdown-body h1", { timeout: 15_000 })
    .catch(() => assert.fail("“Try again” with a working database did not open Lumen"));
  assert.equal(await page.evaluate(() => window.__lumenAuditSameDocument === true), true, "“Try again” reloaded the page");
  await page.$eval('.reader-view button[aria-label="Personal notes"]', (button) => button.click());
  await page.waitForSelector(NOTE_FIELD, { timeout: 5_000 });
  assert.equal(await noteText(page), STORED_NOTE);
  await openNote(page, open);
  assert.equal(await noteText(page), STORED_NOTE);
  await waitForStoredWork(page, work, "after the failed start something stored had changed");
};

// The database fails in the middle of a visit: what is typed is kept, an
// unread board is not shown as an empty one, an incomplete backup is refused,
// and afterwards the database has all of it.
const failingVisitFlows = async ({ page, context, open }) => {
  const work = await storeWork(page, open);
  await openNote(page, open);
  await databaseWorks(page, false);
  await typeAfterNote(page, " Typed while it failed.");
  const typed = `${STORED_NOTE} Typed while it failed.`;
  await page.waitForFunction((text) => JSON.parse(localStorage.getItem("lumen-ai-notes-fallback") || "{}").profile?.value?.personalNotes && Object.values(JSON.parse(localStorage.getItem("lumen-ai-notes-fallback")).profile.value.personalNotes).includes(text), { timeout: 10_000 }, typed)
    .catch(() => assert.fail("a note typed while the database failed was not put aside"));
  assert.deepEqual(workIn(await storedRecords(page)), work, "the failing database took a change");
  assert.equal(await noteText(page), typed);

  await openSettings(page);
  await dismissToasts(page);
  await clickByText(page, ".settings-drawer button", "Export backup");
  const refused = await toastMatching(page, "Backup", "Export backup showed no result");
  assert.ok(refused.includes(UNREADABLE), `a backup without the board this tab never read was reported as “${refused}”`);
  await closeSettings(page);

  await page.evaluate((id) => { location.hash = `#/board/${encodeURIComponent(id)}`; }, BOARD_DOCUMENT);
  await page.waitForSelector(".board-unreadable", { timeout: 10_000 })
    .catch(() => assert.fail("a board that could not be read opened as if it were empty"));
  assert.equal(await page.$eval(".board-unreadable h2", (heading) => heading.textContent), UNREADABLE);
  assert.ok(await page.$eval(".board-toolbar", (toolbar) => toolbar.inert), "the drawing tools worked on a board that was not read");
  assert.equal(await page.$(".board-hint"), null, "a board that was not read said “Saved”");
  await assertSentencesApart(page, "the board that could not be read");
  const dimmed = await page.$$eval(".board-header-actions, .board-pagebar, .board-toolbar", (groups) => groups.map((group) => [group.inert, Number(getComputedStyle(group).opacity) <= 0.5]));
  assert.deepEqual(dimmed, [[true, true], [true, true], [true, true]], "the tools of a board that was not read look as if they worked");
  await assertFits(page, "the board that could not be read");
  await assertAccessible(page, ".board-canvas-wrap", "the board that could not be read");
  await tabTo(page, ".board-unreadable button");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".board-unreadable [role='status']").textContent === "Your saved work still could not be read.", { timeout: 5_000 })
    .catch(() => assert.fail("a second failed try was not reported on the board"));
  await databaseWorks(page, true);
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("2 objects"), { timeout: 10_000 })
    .catch(() => assert.fail("“Try again” with a working database did not show the two stored objects"));
  assert.ok(await page.evaluate(() => document.activeElement.matches(".board-canvas")), "after “Try again” the keyboard was not in the drawing");
  await drawArrow(page, "3 objects");
  const drawn = await pollValue(async () => workIn(await storedRecords(page)), (current) => Object.keys(current.board).length === 3, { timeout: 10_000 });
  const added = Object.keys(drawn.board).find((id) => !work.board[id]);
  const expected = { ...work, notes: { ...work.notes, [LECTURE]: typed }, board: { ...work.board, [added]: drawn.board[added] } };
  assert.equal(expected.board[added]?.[0], "arrow");

  // The database again fails; everything was read by now, so the backup is complete.
  await databaseWorks(page, false);
  const downloads = await mkdtemp(join(profileDirectory, "downloads-"));
  await (await page.createCDPSession()).send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads, browserContextId: context.id });
  await openSettings(page);
  await dismissToasts(page);
  await clickByText(page, ".settings-drawer button", "Export backup");
  await toastMatching(page, "Backup verified", "a complete backup was refused while the database failed");
  const [file] = await waitForFiles(downloads, /^lumen-notes-backup-.*\.json$/);
  assert.deepEqual(workIn(JSON.parse(await readFile(join(downloads, file), "utf8")).data), expected, "the backup made during the failure lacks something");

  await databaseWorks(page, true);
  await openNote(page, open);
  assert.equal(await noteText(page), typed);
  await waitForStoredWork(page, expected, "after the failure the database lacks something");
  assert.deepEqual(await reserveKeys(page), [], "work still waits although the database has it");
};

// Neither store takes a change: it stays on the screen, the status says so,
// and it is stored without more typing once both work again.
const nothingTakesChangesFlows = async ({ page, open }) => {
  const work = await storeWork(page, open);
  await openNote(page, open);
  await databaseWorks(page, false, false);
  await typeAfterNote(page, " Kept on the screen.");
  const typed = `${STORED_NOTE} Kept on the screen.`;
  await toastMatching(page, "Lumen tries again by itself", "a change neither store took was not reported");
  await page.waitForFunction(() => document.querySelector(".personal-note-panel > span")?.textContent.startsWith("Not saved yet."), { timeout: 5_000 })
    .catch(async () => assert.fail(`the status under the note read “${await noteStatus(page)}”`));
  assert.equal(await noteText(page), typed);
  assert.deepEqual(workIn(await storedRecords(page)), work);
  await databaseWorks(page, true);
  await waitForStoredWork(page, { ...work, notes: { ...work.notes, [LECTURE]: typed } }, "the note was not stored within 30 seconds after both stores worked again", 32_000);
  await page.waitForFunction(() => document.querySelector(".personal-note-panel > span")?.textContent === "Saved on this device.", { timeout: 5_000 })
    .catch(async () => assert.fail(`after the note was stored its status read “${await noteStatus(page)}”`));

  await page.evaluate((id) => { location.hash = `#/board/${encodeURIComponent(id)}`; }, BOARD_DOCUMENT);
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("2 objects"), { timeout: 10_000 });
  await databaseWorks(page, false, false);
  await dismissToasts(page);
  await drawArrow(page, "3 objects");
  await toastMatching(page, "Lumen tries again by itself", "a drawing neither store took was not reported");
  assert.ok((await page.$eval(".board-hint", (node) => node.textContent)).includes("Not saved yet."), "the board said “Saved” about a drawing neither store took");
  assert.deepEqual(Object.keys(workIn(await storedRecords(page)).board), ["b1", "b2"]);
  await databaseWorks(page, true);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const drawn = await pollValue(async () => workIn(await storedRecords(page)), (current) => Object.keys(current.board).length === 3, { timeout: 3_000 });
  assert.equal(Object.keys(drawn.board).length, 3, "when the network returned the drawing was not saved at once");
  await openNote(page, open);
  assert.equal(await noteText(page), typed);
  await waitForStoredWork(page, { ...drawn, notes: { ...work.notes, [LECTURE]: typed }, cards: work.cards, grades: work.grades, bookmarks: work.bookmarks, documents: work.documents }, "after both stores worked again something was missing");
};

const goTo = (page, hash) => page.evaluate((target) => { location.hash = target; }, hash);
const boardRoute = (id) => `#/board/${encodeURIComponent(id)}`;
const boardShows = (page, objects, message) => page.waitForFunction((count) => document.querySelector(".board-hint")?.textContent.includes(count), { timeout: 15_000 }, objects)
  .catch(async () => assert.fail(`${message} (the board says “${await page.$eval(".board-hint", (node) => node.textContent).catch(() => "nothing")}”)`));
const boardIn = async (page, id) => ((await storedRecords(page))[`board:${id}`]?.pages || []).flatMap((boardPage) => boardPage.objects.map((object) => object.id));

// A save that gets no answer for 8 seconds, and a learner who draws on or
// leaves meanwhile: what was undone stays undone, on the board that was left too.
const hangingSaveFlows = async ({ page, open }) => {
  const work = await storeWork(page, open);
  await open(boardRoute(BOARD_DOCUMENT), ".board-canvas");
  await boardShows(page, "2 objects", "the stored board did not open");
  const drawWhileHanging = async (expected, top, stored) => {
    const hung = await page.evaluate(() => { window.__lumenAudit.database = "hangs"; return window.__lumenAudit.hung; });
    await drawArrow(page, expected, top);
    await page.waitForFunction((earlier) => window.__lumenAudit.hung > earlier, { timeout: 5_000 }, hung);
    assert.deepEqual(await boardIn(page, BOARD_DOCUMENT), stored, "the save of the board did not hang, so this case proves nothing");
    await page.$eval('button[aria-label="Undo"]', (button) => button.click());
  };
  await drawWhileHanging("3 objects", 0.3, ["b1", "b2"]);
  await boardShows(page, "2 objects", "the arrow was not undone");
  await databaseWorks(page, true);
  await drawArrow(page, "3 objects", 0.6);
  const settled = await pollValue(() => boardIn(page, BOARD_DOCUMENT), (ids) => ids.length > 2, { timeout: 20_000 });
  assert.deepEqual([settled.length, settled.slice(0, 2)], [3, ["b1", "b2"]], "an arrow that was undone while its save hung came back");
  await boardShows(page, "3 objects", "the arrow drawn last was not on the screen");
  assert.ok(!(await page.evaluate(() => document.querySelector(".toast")?.textContent || "")).includes("Concurrent"), "one tab was told about concurrent work");

  const revision = async () => (await storedRecords(page))[`board:${BOARD_DOCUMENT}`].syncMeta.revision;
  const before = await revision();
  await drawWhileHanging("4 objects", 0.1, settled);
  await boardShows(page, "3 objects", "the second arrow was not undone");
  await delay(600);
  assert.equal(await page.$eval(".board-hint [role='status']", (node) => node.textContent), "Saving…", "the board said it is saved while a save of it was under way");
  await goTo(page, boardRoute(LECTURE));
  await databaseWorks(page, true);
  await boardShows(page, "0 objects", "the second board did not open");
  await drawArrow(page, "1 object", 0.6);
  await pollValue(revision, (current) => current > before, { timeout: 20_000 });
  await open(boardRoute(BOARD_DOCUMENT), ".board-canvas");
  await boardShows(page, "3 objects", "the board that was left did not keep its own last drawing");
  assert.deepEqual(await boardIn(page, BOARD_DOCUMENT), settled, "the board that was left did not keep its own last drawing");
  const second = await boardIn(page, LECTURE);
  assert.ok(second.length === 1 && !settled.includes(second[0]), `the second board holds ${JSON.stringify(second)}`);
  assert.deepEqual(workIn(await storedRecords(page)).notes, work.notes);
};

// Neither store took a new note, and its board is drawn on. Once both work the
// drawing is stored without another stroke.
const boardOfUnsavedNoteFlows = async ({ page, open }) => {
  await storeWork(page, open);
  await open("#/notebook", ".notebook-page .notebook-actions .primary");
  await databaseWorks(page, false, false);
  await page.click(".notebook-page .notebook-actions .primary");
  await page.waitForSelector(".create-note-dialog input[required]", { timeout: 5_000 });
  await page.type(".create-note-dialog input[required]", "Drawn on before it was stored");
  await page.$eval('.create-note-dialog button[type="submit"]', (button) => button.click());
  const id = await (await page.waitForFunction(() => decodeURIComponent(location.hash).match(/custom\/[^?]+/)?.[0], { timeout: 5_000 })).jsonValue();
  await toastMatching(page, "Lumen tries again by itself", "a note neither store took was not reported");
  await goTo(page, boardRoute(id));
  await boardShows(page, "0 objects", "the board of the new note did not open");
  await dismissToasts(page);
  await drawArrow(page);
  await toastMatching(page, "Your drawing could not be saved", "a drawing on the board of a note that is not stored was not reported");
  await boardShows(page, "Not saved yet.", "the board did not say that the drawing is not saved");
  await databaseWorks(page, true);
  const storedNote = await pollValue(async () => (await storedRecords(page)).profile.customDocuments.find((doc) => doc.id === id)?.title, Boolean, { timeout: 32_000 });
  assert.equal(storedNote, "Drawn on before it was stored", "the note was not stored after both stores worked again");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const drawn = await pollValue(() => boardIn(page, id), (ids) => ids.length === 1, { timeout: 32_000 });
  assert.equal(drawn.length, 1, "the drawing was not stored after its note was, without another stroke");
  await boardShows(page, "Saved", "the board did not say that the drawing is saved");
  await open(boardRoute(id), ".board-canvas");
  await boardShows(page, "1 object", "a fresh start did not show the drawing");
  assert.deepEqual(await boardIn(page, id), drawn);
};

// A document is deleted, but neither store takes the deletion of its board:
// the status says so, and Lumen deletes it by itself later.
const boardDeletionFlows = async ({ page, open }) => {
  const work = await storeWork(page, open);
  await open(boardRoute("custom/mine.md"), ".board-canvas");
  await drawArrow(page);
  assert.equal((await pollValue(() => boardIn(page, "custom/mine.md"), (ids) => ids.length === 1)).length, 1, "the board of the document was not stored");
  await open("#/notebook", 'button[aria-label="Delete My summary"]');
  await page.evaluate(() => Object.assign(window.__lumenAudit, { reserve: "fails", keeps: "board:custom/mine.md" }));
  await page.$eval('button[aria-label="Delete My summary"]', (button) => button.click());
  await toastMatching(page, "Lumen tries again by itself", "a deletion neither store took was not reported");
  await openSettings(page);
  assert.equal(await saveStatusLine(page), "Save status: error, not saved yet; Lumen tries again by itself ");
  assert.equal((await boardIn(page, "custom/mine.md")).length, 1, "the board was deleted although the database undid it, so this case proves nothing");
  await page.evaluate(() => Object.assign(window.__lumenAudit, { reserve: "works", keeps: "" }));
  const left = await pollValue(async () => Object.keys(await storedRecords(page)).filter((key) => key.startsWith("board:")), (keys) => keys.length === 1, { timeout: 32_000 });
  assert.deepEqual(left, [`board:${BOARD_DOCUMENT}`], "the board of a deleted document was not deleted later");
  assert.equal(await pollValue(() => saveStatusText(page), (status) => status === "saved"), "saved");
  await open("#/home", ".app-shell");
  await waitForStoredWork(page, { ...work, documents: {} }, "deleting a document changed something else");
};

// A note was typed on during a failure while another tab stored its own text:
// the learner is told that both are kept.
const twoTextsFlows = async ({ page, open }) => {
  const work = await storeWork(page, open);
  await openNote(page, open);
  await databaseWorks(page, false);
  await typeAfterNote(page, " Typed while it failed.");
  assert.deepEqual(await pollValue(() => reserveKeys(page), (keys) => keys.length === 1), ["profile"]);
  const { profile, ...others } = await storedRecords(page);
  await storedRecords(page, { ...others, profile: { ...profile, personalNotes: { ...profile.personalNotes, [LECTURE]: "Written in another tab." }, syncMeta: { ...profile.syncMeta, revision: profile.syncMeta.revision + 1, writerId: "another-tab" } } });
  await databaseWorks(page, true);
  await open("#/home", ".app-shell");
  assert.equal(await toastMatching(page, "changed in two places", "the learner was not told that a note has two versions"), "Warning: The same text was changed in two places. One version is in its place, the other was kept as a recovered note.");
  const after = workIn(await storedRecords(page));
  const texts = [after.notes[LECTURE], ...Object.values(after.documents)].join("\n");
  assert.ok(texts.includes("Written in another tab.") && texts.includes(`${STORED_NOTE} Typed while it failed.`), "one of the two texts is gone");
  assert.deepEqual([after.cards, after.grades, after.bookmarks, after.board], [work.cards, work.grades, work.bookmarks, work.board]);
};

// Every message from now on, in order, and those said so far.
const recordToasts = (page) => page.evaluate(() => {
  const told = [];
  window.__lumenAudit.told = told;
  new MutationObserver(() => {
    const text = document.querySelector(".toast")?.textContent.replace("Dismiss", "") || "";
    if (text && told.at(-1) !== text) told.push(text);
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
});
const toastsWith = async (page, text) => (await page.evaluate(() => window.__lumenAudit.told)).filter((message) => message.includes(text));
const noteFromAnotherTab = async (page) => {
  const { profile, ...others } = await storedRecords(page);
  await storedRecords(page, { ...others, profile: { ...profile, personalNotes: { ...profile.personalNotes, [LECTURE]: "Written in another tab." }, syncMeta: { ...profile.syncMeta, revision: profile.syncMeta.revision + 1, writerId: "another-tab" } } });
};

// The two texts are joined in a save that is then refused: nothing is told, for
// nothing was kept. It is told once, after the save that kept both.
const twoTextsRefusedFlows = async ({ page, open }) => {
  await storeWork(page, open);
  await openNote(page, open);
  await databaseWorks(page, false);
  await typeAfterNote(page, " Typed while it failed.");
  assert.deepEqual(await pollValue(() => reserveKeys(page), (keys) => keys.length === 1), ["profile"]);
  await noteFromAnotherTab(page);
  await dismissToasts(page);
  await recordToasts(page);
  await page.evaluate(() => { Object.assign(window.__lumenAudit, { database: "works", refuses: "profile", reserve: "fails" }); });
  await typeAfterNote(page, " And more.");
  await toastMatching(page, "Your changes could not be saved", "a refused save was not reported");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await delay(1_000);
  assert.deepEqual(await toastsWith(page, "two places"), [], "the learner was told about two texts although no save had kept them");
  await page.evaluate(() => {
    Object.assign(window.__lumenAudit, { refuses: "", reserve: "works" });
    window.dispatchEvent(new Event("online"));
  });
  await toastMatching(page, "changed in two places", "the learner was not told that a note has two versions");
  const { documents, notes } = workIn(await storedRecords(page));
  const texts = [notes[LECTURE], ...Object.values(documents)].join("\n");
  assert.ok(texts.includes("Written in another tab.") && texts.includes(`${STORED_NOTE} Typed while it failed. And more.`), "the learner was told that both texts are kept, but one is gone");
  await delay(1_000);
  assert.deepEqual(await toastsWith(page, "two places"), ["Warning: Your changes are saved now. The same text was changed in two places. One version is in its place, the other was kept as a recovered note."]);
};

// What a file made by Settings holds, as `workIn` names it.
const fileMadeBy = async ({ page, context }, button, pattern, read = JSON.parse) => {
  const downloads = await mkdtemp(join(profileDirectory, "downloads-"));
  await (await page.createCDPSession()).send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads, browserContextId: context.id });
  await dismissToasts(page);
  await clickByText(page, button[0], button[1]);
  const [file] = await waitForFiles(downloads, pattern);
  assert.ok(file, `“${button[1]}” made no file (toasts: ${JSON.stringify(await page.$$eval(".toast", (nodes) => nodes.map((node) => node.textContent)))})`);
  const content = await readFile(join(downloads, file));
  return { path: join(downloads, file), work: workIn((await read(content)).data) };
};
const backupFile = (tab) => fileMadeBy(tab, [".settings-drawer button", "Export backup"], /^lumen-notes-backup-.*\.json$/);
const NOT_SAVED = "Save status: error, not saved yet; Lumen tries again by itself ";
const LEFT_BOARD = "Your drawing on the whiteboard you left is not saved";

// Neither store takes a drawing. It is in the backup made over the board, in the
// one made after the board was left, on the board when the learner comes back,
// and in the stores once they work, without another stroke.
const drawingNeitherTookFlows = async (tab) => {
  const { page, open } = tab;
  const work = await storeWork(page, open);
  await open(boardRoute(BOARD_DOCUMENT), ".board-canvas");
  await boardShows(page, "2 objects", "the stored board did not open");
  await databaseWorks(page, false, false);
  await drawArrow(page, "3 objects");
  await toastMatching(page, "Your drawing could not be saved", "a drawing neither store took was not reported");
  await openSettings(page);
  const { work: over } = await backupFile(tab);
  assert.deepEqual([Object.keys(over.board).slice(0, 2), Object.keys(over.board).length], [["b1", "b2"], 3], "the backup made over the board lacks the drawing");
  const [added] = Object.keys(over.board).filter((id) => !work.board[id]);
  assert.equal(over.board[added][0], "arrow");
  assert.deepEqual(over, { ...work, board: { ...work.board, [added]: over.board[added] } }, "the backup changed something else");
  assert.equal(await saveStatusLine(page), NOT_SAVED, "Settings called a drawing saved that neither store took");
  await closeSettings(page);

  await dismissToasts(page);
  await goTo(page, "#/library");
  await toastMatching(page, LEFT_BOARD, "the learner was not told about the drawing on the board that was left");
  await openSettings(page);
  assert.equal(await saveStatusLine(page), NOT_SAVED, "after the board was left, Settings called its drawing saved");
  assert.deepEqual((await backupFile(tab)).work, over, "the backup made after the board was left lacks the drawing");
  await closeSettings(page);
  assert.deepEqual(workIn(await storedRecords(page)), work, "a backup stored something");

  // Another board opens slowly: the failure of this one isn't told on it. What
  // each board says is recorded, for a wrong word may stand only for a moment.
  await page.evaluate(() => {
    const said = [];
    window.__lumenAudit.said = said;
    new MutationObserver(() => {
      const now = [document.querySelector(".board-header h1")?.textContent, document.querySelector(".board-hint")?.lastElementChild.textContent];
      if (now[1] && String(said.at(-1)) !== String(now)) said.push(now);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await goTo(page, boardRoute(BOARD_DOCUMENT));
  await boardShows(page, "3 objects", "the drawing was gone when its board was opened again");
  await boardShows(page, "Not saved yet.", "the board that was opened again called its drawing saved");
  const said = () => page.evaluate(() => window.__lumenAudit.said);
  assert.deepEqual((await said()).filter(([, hint]) => hint.endsWith("Saved")), [], "the board that was opened again called its drawing saved for a moment");
  const title = await page.$eval(".board-header h1", (node) => node.textContent);
  await page.evaluate(() => { Object.assign(window.__lumenAudit, { database: "works", reads: "hang" }); });
  await goTo(page, boardRoute(LECTURE));
  await page.waitForSelector(".board-loading", { timeout: 5_000 });
  assert.ok(!(await page.$eval(".board-hint", (node) => node.textContent)).includes("Not saved yet."), "a board that was loading showed the failure of the board before");
  assert.deepEqual((await said()).filter(([board, hint]) => board !== title && hint.includes("Not saved yet.")), [], "a board that was loading showed the failure of the board before for a moment");
  await page.evaluate(() => { window.__lumenAudit.reads = "work"; });
  await databaseWorks(page, true);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await waitForStoredWork(page, over, "the drawing on the board that was left was not stored after both stores worked again", 32_000);
  await openSettings(page);
  assert.equal(await pollValue(() => saveStatusText(page), (status) => status === "saved"), "saved", "everything is stored, but Settings said otherwise");
  await open(boardRoute(BOARD_DOCUMENT), ".board-canvas");
  await boardShows(page, "3 objects", "a fresh start did not show the drawing");
  await waitForStoredWork(page, over, "a fresh start changed something");
};

// Only the board is refused, so everything else goes on: the sync file and the
// recovery file before a restore hold the drawing, and what the restore brings
// is not mixed with it.
const drawingAndRestoreFlows = async (tab) => {
  const { page, open } = tab;
  const work = await storeWork(page, open);
  await openSettings(page);
  const older = await backupFile(tab);
  assert.deepEqual(older.work, work);
  await typePassphrase(page);
  await createVault(page);
  await open(boardRoute(BOARD_DOCUMENT), ".board-canvas");
  await boardShows(page, "2 objects", "the stored board did not open");
  await page.evaluate((key) => Object.assign(window.__lumenAudit, { refuses: key, reserve: "fails" }), `board:${BOARD_DOCUMENT}`);
  await drawArrow(page, "3 objects");
  await toastMatching(page, "Your drawing could not be saved", "a refused drawing was not reported");
  await goTo(page, "#/library");
  await openSettings(page);
  await typePassphrase(page);
  const unlock = async (content) => JSON.parse(await decryptBackupFile(new Uint8Array(content).buffer, SYNC_PASSPHRASE));
  const { work: synced } = await fileMadeBy(tab, [".settings-drawer .sync-card button", "Export my sync file"], /\.lumenc$/, unlock);
  assert.deepEqual([Object.keys(synced.board).slice(0, 2), Object.keys(synced.board).length], [["b1", "b2"], 3], "the sync file lacks the drawing");
  assert.equal(await saveStatusLine(page), NOT_SAVED, "Settings called a refused drawing saved");

  await (await page.$('.settings-drawer input[accept="application/json,.json,.lumenc"]')).uploadFile(older.path);
  await page.waitForSelector(".backup-preflight-dialog", { timeout: 10_000 });
  await page.click(".backup-acknowledgement input");
  const recovery = await fileMadeBy(tab, [".backup-preflight-dialog button", "Create recovery file"], /^lumen-recovery-.*\.json$/);
  assert.deepEqual(recovery.work.board, synced.board, "the recovery file made before a restore lacks the drawing");
  await page.waitForFunction(() => document.querySelector(".backup-preflight-dialog h2")?.textContent === "Verify the recovery file", { timeout: 10_000 });
  await page.click(".backup-acknowledgement input");
  await Promise.all([
    page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 20_000 }),
    page.evaluate(() => {
      Object.assign(window.__lumenAudit, { refuses: "", reserve: "works" });
      [...document.querySelectorAll(".backup-preflight-dialog button")].find((button) => button.textContent.includes("Restore now")).click();
    }),
  ]);
  await open(boardRoute(BOARD_DOCUMENT), ".board-canvas");
  await boardShows(page, "2 objects", "a drawing made before the restore came back");
  await waitForStoredWork(page, work, "after the restore something differs from the backup");
};

// After a reset, a drawing that was not saved stays away like everything else.
const drawingAndResetFlows = async ({ page, open }) => {
  await storeWork(page, open);
  await open(boardRoute(BOARD_DOCUMENT), ".board-canvas");
  await boardShows(page, "2 objects", "the stored board did not open");
  await databaseWorks(page, false, false);
  await drawArrow(page, "3 objects");
  await toastMatching(page, "Your drawing could not be saved", "a drawing neither store took was not reported");
  await goTo(page, "#/library");
  await openSettings(page);
  await Promise.all([
    page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 20_000 }),
    page.evaluate(() => {
      Object.assign(window.__lumenAudit, { database: "works", reserve: "works" });
      [...document.querySelectorAll(".settings-drawer .danger-zone button")].at(-1).click();
    }),
  ]);
  await open(boardRoute(BOARD_DOCUMENT), ".board-canvas");
  await boardShows(page, "0 objects", "a drawing came back after a reset");
  await delay(1_000);
  assert.deepEqual(await boardIn(page, BOARD_DOCUMENT), [], "a drawing was stored again after a reset");
};

// A note that neither store took, and then the stored board on the screen.
const unsavedNoteOnBoard = async (page, open, text, fails = () => databaseWorks(page, false, false)) => {
  await open(boardRoute(BOARD_DOCUMENT), ".board-canvas");
  await boardShows(page, "2 objects", "the stored board did not open");
  await goTo(page, `#/read/${encodeURIComponent(LECTURE)}`);
  await page.waitForSelector('.reader-view button[aria-label="Personal notes"]', { timeout: 10_000 });
  await page.$eval('.reader-view button[aria-label="Personal notes"]', (button) => button.click());
  await page.waitForSelector(NOTE_FIELD, { timeout: 5_000 });
  await fails();
  await typeAfterNote(page, text);
  await toastMatching(page, "Lumen tries again by itself", "a change neither store took was not reported");
  await goTo(page, boardRoute(BOARD_DOCUMENT));
  await boardShows(page, "2 objects", "the stored board did not open");
};
const unsavedDrawing = async (page) => {
  await drawArrow(page, "3 objects");
  await toastMatching(page, "Your drawing could not be saved", "a drawing neither store took was not reported");
};

// Notes and boards are tried again on timers of their own, so either can be
// stored first. As long as a drawing is not stored, no message says that
// everything is.
const ALL_SAVED = "Your changes are saved now.";
const DRAWING_WAITS = "A drawing is not saved yet, so keep this tab open. Your other changes are saved now.";
const TWO_TEXTS = "The same text was changed in two places. One version is in its place, the other was kept as a recovered note.";
const tryAgain = (page, refuses) => page.evaluate((key) => {
  Object.assign(window.__lumenAudit, { database: "works", refuses: key });
  window.dispatchEvent(new Event("online"));
}, refuses);
const savedInTurnFlows = ({ first, leaves, twoTexts }) => async ({ page, open }) => {
  await storeWork(page, open);
  await unsavedNoteOnBoard(page, open, " Typed while it failed.");
  await unsavedDrawing(page);
  if (leaves) {
    await goTo(page, "#/library");
    await toastMatching(page, LEFT_BOARD, "the learner was not told about the drawing on the board that was left");
  }
  if (twoTexts) await noteFromAnotherTab(page);
  await dismissToasts(page);
  await recordToasts(page);
  const typed = `${STORED_NOTE} Typed while it failed.`;
  const storedNow = async () => {
    const { board, documents, notes } = workIn(await storedRecords(page));
    return [Object.keys(board).length, [notes[LECTURE], ...Object.values(documents)].join("\n").includes(typed)];
  };
  const waitFor = async (expected, message) => assert.deepEqual(await pollValue(storedNow, (now) => isDeepStrictEqual(now, expected), { timeout: 5_000 }), expected, message);

  await tryAgain(page, first === "notes" ? `board:${BOARD_DOCUMENT}` : "profile");
  await waitFor(first === "notes" ? [2, true] : [3, false], `the ${first} were not stored first`);
  await delay(600); // bounds a check that something must not be said: the message comes right after the save
  const early = await toastsWith(page, "saved now");
  assert.deepEqual(early.filter((message) => message.includes(ALL_SAVED)), [], "the learner was told that the changes are saved although one of them was not stored");
  const expected = first !== "notes" ? [] : twoTexts ? [`Warning: ${DRAWING_WAITS} ${TWO_TEXTS}`] : [`Warning: ${DRAWING_WAITS}`];
  assert.deepEqual(early.filter((message) => !twoTexts || message.includes(TWO_TEXTS)), expected, "the learner was not told what is saved and what is not");

  await tryAgain(page, "");
  await waitFor([3, true], "something was not stored after both stores worked again");
  if (first !== "notes") await toastMatching(page, ALL_SAVED, "the learner was not told that everything is saved");
  await delay(600);
  assert.deepEqual((await toastsWith(page, "saved now")).slice(early.length), first === "notes" ? [] : [ALL_SAVED]);
};

// The board changes just before the notes are stored. Nothing of it has failed
// yet, but it is not stored either.
const savedWhileDrawingFlows = async ({ page, open }) => {
  await storeWork(page, open);
  await unsavedNoteOnBoard(page, open, " Typed while it failed.", () => page.evaluate(() => Object.assign(window.__lumenAudit, { refuses: "profile", reserve: "fails" })));
  await drawArrow(page, "3 objects");
  assert.equal((await pollValue(() => boardIn(page, BOARD_DOCUMENT), (ids) => ids.length === 3)).length, 3);
  await dismissToasts(page);
  await recordToasts(page);
  await page.evaluate(() => {
    window.__lumenAudit.refuses = "";
    window.dispatchEvent(new Event("online"));
    // The note is saved after 400 ms, this change 350 ms after it is made.
    setTimeout(() => document.querySelector('button[aria-label="Undo"]').click(), 150);
  });
  await toastMatching(page, "saved now", "the learner was not told that the note is saved");
  assert.deepEqual(await toastsWith(page, "saved now"), [`Warning: ${DRAWING_WAITS}`], "the learner was told that the changes are saved although one of them was not stored");
  assert.equal((await pollValue(() => boardIn(page, BOARD_DOCUMENT), (ids) => ids.length === 2)).length, 2);
};

// The stores work again, but slowly, and the learner types on while the note is
// being saved. When the learner is told that the changes are saved, the store
// has every word.
const typingDuringSaveFlows = async ({ page, open }) => {
  await storeWork(page, open);
  await openNote(page, open);
  await databaseWorks(page, false, false);
  await typeAfterNote(page, " Typed while it failed.");
  await toastMatching(page, "Your changes could not be saved", "a change neither store took was not reported");
  await dismissToasts(page);
  await page.evaluate((lecture, field) => {
    const audit = window.__lumenAudit;
    const observer = new MutationObserver(() => {
      const told = document.querySelector(".toast")?.textContent.replace("Dismiss", "") || "";
      if (!told.includes("saved now")) return;
      observer.disconnect();
      audit.whenTold = { told, typed: document.querySelector(field).value, stored: audit.stored.profile?.personalNotes[lecture] };
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    Object.assign(audit, { database: "works", reserve: "works", slow: 2_000 });
    window.dispatchEvent(new Event("online"));
  }, LECTURE, NOTE_FIELD);
  const firstNote = `${STORED_NOTE} Typed while it failed.`;
  await page.waitForFunction(() => window.__lumenAudit.slow === 0, { timeout: 5_000 });
  await typeAfterNote(page, " And typed on.");
  assert.notEqual(await page.evaluate((lecture) => window.__lumenAudit.stored.profile?.personalNotes[lecture], LECTURE), firstNote, "the note was saved before the learner had typed on");
  await page.waitForFunction(() => window.__lumenAudit.whenTold, { timeout: 15_000 })
    .catch(() => assert.fail("the learner was not told that the changes are saved"));
  const { told, typed, stored } = await page.evaluate(() => window.__lumenAudit.whenTold);
  assert.equal(typed, `${firstNote} And typed on.`);
  assert.equal(stored, typed, `the learner was told “${told}” although the newest words were not stored`);
  assert.equal(told, ALL_SAVED);
};

// A failure is told, the work is saved when the tab is hidden, and the next
// failure in the same visit is told again.
const secondFailureFlows = async ({ page, open }) => {
  await storeWork(page, open);
  await openNote(page, open);
  await databaseWorks(page, false, false);
  await typeAfterNote(page, " Once.");
  await toastMatching(page, "Your changes could not be saved", "a change neither store took was not reported");
  await dismissToasts(page);
  await page.evaluate(() => {
    Object.assign(window.__lumenAudit, { database: "works", reserve: "works" });
    window.dispatchEvent(new Event("pagehide"));
  });
  const stored = async () => workIn(await storedRecords(page)).notes[LECTURE];
  assert.equal(await pollValue(stored, (note) => note === `${STORED_NOTE} Once.`), `${STORED_NOTE} Once.`);
  await databaseWorks(page, false, false);
  await typeAfterNote(page, " Twice.");
  await toastMatching(page, "Your changes could not be saved", "the second failure in one visit was not reported");
};

// Both stores work again, and before the next try the learner imports a peer's
// sync file: the note and the drawing that were not saved yet are stored too.
const syncAfterFailureFlows = async ({ page, open }) => {
  const work = await storeWork(page, open);
  await unsavedNoteOnBoard(page, open, " Typed before the import.");
  await unsavedDrawing(page);
  await goTo(page, "#/library");
  await openSettings(page);
  await typePassphrase(page);
  // One more failed try: the next one by itself is 30 seconds away, so what the
  // store holds after the import is the import's own work.
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await delay(500);
  assert.deepEqual(workIn(await storedRecords(page)), work);
  await databaseWorks(page, true);
  await joinPeerVault(page);
  const typed = `${STORED_NOTE} Typed before the import.`;
  const after = workIn(await storedRecords(page));
  assert.equal(after.notes[LECTURE], typed, "a note that was not saved yet was lost when a sync file was imported");
  assert.equal(Object.keys(after.board).length, 3, "a drawing that was not saved yet was left out when a sync file was imported");
  const [added] = Object.keys(after.board).filter((id) => !work.board[id]);
  assert.deepEqual(after, { ...work, notes: { ...work.notes, [LECTURE]: typed }, board: { ...work.board, [added]: after.board[added] } }, "the import lost or doubled something");
  await open(boardRoute(BOARD_DOCUMENT), ".board-canvas");
  await boardShows(page, "3 objects", "a fresh start did not show the drawing");
  await waitForStoredWork(page, after, "a fresh start changed something");
};

try {
  await writePeerSyncFile();
  browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    userDataDir: profileDirectory,
    args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check"],
  });
  for (const mode of MODES) {
    for (const [viewportName, viewport] of VIEWPORTS) {
      await runCase(`${mode.name} at ${viewportName}`, { install: mode.install, viewport }, blockedStorageFlows(viewportName));
    }
  }
  // Control: with working storage there is no notice, sync works, and
  // preferences are really stored, so they survive a reload.
  await runCase("working storage", { viewport: VIEWPORTS[0][1] }, async ({ page, open }) => {
    await open("#/ai", ".ai-learning-studio");
    await page.$eval('[data-ai-engine-option="phone-local"]', (button) => button.click());
    await page.waitForSelector(".ai-learning-studio[data-ai-engine='phone-local']", { timeout: 10_000 });
    await page.evaluate(() => { window.__lumenAuditEarlierDocument = true; });
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForSelector(".ai-learning-studio", { timeout: 20_000 });
    assert.equal(await page.evaluate(() => window.__lumenAuditEarlierDocument === true), false, "the page did not reload");
    assert.equal(await page.evaluate(() => localStorage.getItem("lumen.ai.engine.v1")), "phone-local", "the engine choice never reached localStorage");
    assert.equal(await page.$eval(".ai-learning-studio", (node) => node.dataset.aiEngine), "phone-local", "the engine choice did not survive a reload");
    await openSettings(page);
    await delay(500);
    assert.equal((await noticeState(page)).visible, false, "Settings claimed storage was failing while it works");
    await typePassphrase(page);
    assert.deepEqual(await syncState(page), { warning: false, createDisabled: false, joinDisabled: false }, "with working storage the sync card still blocked Create and Join");
    assert.equal(await page.evaluate(() => localStorage.getItem("lumen.storage-probe.v1")), null, "the storage probe left its key behind");
    // A stored vault, created or joined, is reported as lasting.
    const created = await createVault(page);
    assert.ok(!created.includes(VAULT_FOR_VISIT), `with working storage a new vault was said to last this visit only: “${created}”`);
    assert.equal(await syncVisitNoteShown(page), false, "with working storage the sync card said a stored vault lasts this visit only");
    await clickByText(page, ".settings-drawer .sync-card button", "Leave vault");
    await page.waitForFunction(() => !document.querySelector(".settings-drawer .sync-status-line"), { timeout: 5_000 });
    const joined = await joinPeerVault(page);
    assert.ok(!joined.includes(MEMBERSHIP_NOT_SAVED), `with working storage a joined vault was said to last this visit only: “${joined}”`);
    assert.equal(await syncVisitNoteShown(page), false, "with working storage the sync card said a joined vault lasts this visit only");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("lumen-sync-vault-v1") || "null")?.vaultId), PEER_VAULT, "the joined vault never reached localStorage");
  });

  // IndexedDB failing after Settings opened, IndexedDB recovering, a nearly
  // full Web Storage, and Storage health with Cache Storage failures injected.
  await runCase("IndexedDB failing after Settings opens", { install: MODES[0].install, viewport: VIEWPORTS[0][1] }, studyDataFailsLaterFlows);
  await runCase("IndexedDB recovering after Settings opens", { install: MODES[0].install, viewport: VIEWPORTS[0][1] }, studyDataRecoversFlows);
  await runCase(NEARLY_FULL_STORE.name, { install: NEARLY_FULL_STORE.install, viewport: VIEWPORTS[0][1] }, fullStoreFlows);
  await runCase("Storage health with failing Cache Storage", { viewport: VIEWPORTS[0][1] }, injectedHealthFailureFlows);

  for (const [size, viewport] of [["390", NARROW], ["1440", WIDE]]) {
    await runCase(`stored work and a database that fails at the start, ${size} px`, { install: installDatabaseFailure, viewport }, unreadableStartFlows);
    await runCase(`stored work and a database that fails in the middle, ${size} px`, { install: installDatabaseFailure, viewport }, failingVisitFlows);
    await runCase(`stored work and neither store taking changes, ${size} px`, { install: installDatabaseFailure, viewport }, nothingTakesChangesFlows);
  }

  for (const [label, flows] of [
    ["a save that hangs while the learner draws on and leaves", hangingSaveFlows],
    ["the board of a note that neither store took", boardOfUnsavedNoteFlows],
    ["the deletion of a board that neither store took", boardDeletionFlows],
    ["one note changed in two tabs", twoTextsFlows],
    ["two texts joined in a save that is refused", twoTextsRefusedFlows],
    ["a drawing that neither store took", drawingNeitherTookFlows],
    ["a refused drawing, a sync file and a restore", drawingAndRestoreFlows],
    ["a refused drawing and a reset", drawingAndResetFlows],
    ["a sync file imported right after a failure", syncAfterFailureFlows],
    ...["notes", "drawings"].flatMap((first) => [false, true].map((leaves) => [`the ${first} stored first, the board ${leaves ? "left" : "open"}`, savedInTurnFlows({ first, leaves })])),
    ...[false, true].map((leaves) => [`the notes stored first with two texts, the board ${leaves ? "left" : "open"}`, savedInTurnFlows({ first: "notes", leaves, twoTexts: true })]),
    ["notes stored while the learner draws on", savedWhileDrawingFlows],
    ["a slow save while the learner types on", typingDuringSaveFlows],
    ["a second failure in one visit", secondFailureFlows],
  ]) await runCase(`stored work and ${label}`, { install: installDatabaseFailure, viewport: WIDE }, flows);

  // Chrome's cookie blocking comes from the profile, so it needs a browser
  // of its own; its contexts inherit the block.
  const blockedProfile = join(profileDirectory, "site-data-blocked");
  await mkdir(join(blockedProfile, "Default"), { recursive: true });
  await writeFile(join(blockedProfile, "Default", "Preferences"), JSON.stringify({ profile: { default_content_setting_values: { cookies: 2 } } }));
  const blockedBrowser = await puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    userDataDir: blockedProfile,
    args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check"],
  });
  try {
    for (const [viewportName, viewport] of VIEWPORTS) {
      await runCase(`blocked site data at ${viewportName}`, { viewport, browserInstance: blockedBrowser }, siteDataBlockedFlows(viewportName));
      await runCase(`Storage health with blocked site data at ${viewportName}`, { viewport, browserInstance: blockedBrowser }, storageHealthBlockedFlows(viewportName));
    }
  } finally {
    await blockedBrowser.close();
  }

  assert.deepEqual(failures, [], `blocked-storage failures:\n- ${failures.join("\n- ")}`);
  console.log(`Blocked-storage audit passed: ${stats.cases} cases (${MODES.map((mode) => mode.name).join(" and ")} and Chrome's own cookie blocking at 393x852 and 1280x800, IndexedDB failing and recovering after Settings opens, a nearly full store, plus working storage) loaded ${stats.loads} routes as new documents (Home, Library, Reader with Listen, Review, Notebook, Board, both AI engines, device evidence, Settings) without “Lumen ${CRASH}”; library search, narration and bookmarks, review grading, whiteboard saving and a Mac tutor answer worked, and the engine choice and an unsent draft held for the visit; Settings announced the notice once through a region that was empty first and cleared after (never keeping a sentence the notice dropped), kept it on reopening, said study data is saved only after IndexedDB took a write and that it is not being saved when IndexedDB refused (and recovered with the next save), kept sync off, fit 320 px at 200% text and passed ${stats.axeRuns} axe runs in Paper, Night and Contrast; with IndexedDB blocked too, Export backup downloaded and said so and the whiteboard advised waiting for storage access; a nearly full store kept the notice off and sync on, and a vault it would not store, created or joined, said it lasts this visit only, in a toast and on the sync card; with working storage the engine choice survived a real reload and a created or joined vault was stored; Storage health, under Chrome's cookie blocking and with refused, full and failing Cache Storage injected, showed plain copy and never the browser's own error text, read Not measured for what it could not measure while keeping the quota estimate, announced each message once through a region that was empty first and cleared after, kept it on Refresh and reopening, wore the theme's tokens and fit 320 px at 200% text and phone landscape; device evidence recorded the error's name only; with stored work and a database failing at the start, in the middle of a visit and together with the reserve store, at 390 and 1440 px, every note, card, bookmark and board object was still there by id and text, “Try again” worked by keyboard, an incomplete backup was refused, and a change neither store took was saved without more typing; at 1440 px a line undone while its save hung stayed undone, also on a board that was left, a drawing on the board of a note not stored yet and a deletion neither store took were tried again until they were stored, a drawing neither store took was in the backup, the sync file and the recovery file, on the screen and on a board that was left, and was gone after a reset or a restore, a sync import kept what was not saved yet, and the learner was told about two texts of one note once, after both were stored.`);
} finally {
  await browser?.close();
  await rm(profileDirectory, { recursive: true, force: true });
}
