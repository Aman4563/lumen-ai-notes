import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";

import { socraticTurnFraming } from "../server/ai/ollama.mjs";
import { createApplicationServer, silentLogger } from "../server/server.mjs";
import { AI_REQUEST_CONTRACT_ID } from "../src/lib/aiContract.js";
import { buildTrackRound, normalizeTrackBank } from "../src/lib/interviewTracks.js";
import { createMistake } from "../src/lib/mistakes.js";
import { mistakeTutorRequest } from "../src/lib/tutorBridge.js";
import { HINT_PROMPT, NEXT_QUESTION_PROMPT, SOCRATIC_START_PROMPT } from "../src/lib/tutorSession.js";
import { createReviewItem } from "../src/lib/review.js";
import contentIndex from "../src/generated/content-index.json" with { type: "json" };
import interviewBank from "../src/data/interviewTracks.v1.json" with { type: "json" };
import { measureSelects, selectContractProblems } from "./select_contract.mjs";
import { pollValue, settled, waitForTheme } from "./audit_waits.mjs";

const baseUrl = process.env.LUMEN_URL || "http://127.0.0.1:4173/";
const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profileDirectory = await mkdtemp(join(tmpdir(), "lumen-ai-ui-profile-"));
const runtimeErrors = [];
let browser;

const supportedTasks = [
  "tutor",
  "explain",
  "socratic",
  "quiz",
  "flashcards",
  "interview",
  "summarize",
  "study_plan",
  "answer_feedback",
  "code_review",
];

const secureConfig = Object.freeze({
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
  webSearch: {
    configured: true,
    reachable: true,
    available: true,
    macToolAvailable: true,
    requiresPerRequestOptIn: true,
    tool: "search_web",
    endpoint: "/api/local-search",
    maxResults: 5,
    maxRounds: 2,
  },
  supportedTasks,
  structuredTasks: ["quiz", "flashcards", "study_plan", "answer_feedback"],
  responseProfiles: {
    default: "balanced",
    allowed: ["fast", "balanced", "deep"],
    outputTokens: { fast: 1_200, balanced: 3_000, deep: 4_096 },
    maxRequestUtf8Bytes: { fast: 10_000, balanced: 8_740, deep: 7_000 },
    deepUsesPrivateModelThinkingWhenSupported: true,
    providerThinkingReturned: false,
  },
  limits: {
    maxInputChars: 24_000,
    maxRequestUtf8Bytes: 8_740,
    maxOutputTokens: 4_096,
    requestTimeoutMs: 55_000,
    clientTimeoutMs: 70_000,
  },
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
    dataSentWhenRequested: [
      "learner prompt",
      "selected curriculum context",
      "document title",
      "difficulty level",
      "bounded conversation history",
    ],
  },
  usage: {
    tokenCountsReturnedAfterRequest: true,
    costEstimateReturned: false,
  },
});

const quizData = Object.freeze({
  title: "Leakage and evaluation",
  instructions: "Choose the answer that preserves an unbiased final estimate.",
  questions: [{
    id: "leakage-1",
    prompt: "When should the test split influence model selection? [S1]",
    options: [
      "During every hyperparameter trial",
      "Only after model and threshold choices are frozen",
      "Whenever validation performance falls",
    ],
    correctIndex: 1,
    explanation: "The test split is a final untouched estimate of $\\hat{R}(f)$; using it for choices leaks evaluation information into development. [S1]",
    difficulty: "interview",
  }],
});

const flashcardData = Object.freeze({
  cards: [
    { front: "Why must the test split stay untouched? [S1]", back: "Using it for choices leaks evaluation information. [S1]", hint: "Think about selection bias", tags: ["evaluation"] },
    { front: "What does a final holdout estimate?", back: "Generalization after every choice is frozen.", hint: null, tags: [] },
  ],
});

const jsonResponse = (payload, status = 200) => ({
  status,
  contentType: "application/json; charset=utf-8",
  headers: { "Cache-Control": "no-store", "X-Request-Id": "ai-ui-audit" },
  body: JSON.stringify(payload),
});

// Issue #81: whether model text rendered inside `nodes` (the one containing
// `needle`, narrowed to `innerSelector`) is inert. Runs in the page.
function inertReport(nodes, needle, innerSelector) {
  const host = nodes.find((node) => node.textContent.includes(needle));
  if (!host) return null;
  const roots = innerSelector ? [...host.querySelectorAll(innerSelector)] : [host];
  const all = (selector) => roots.flatMap((root) => [...root.querySelectorAll(selector)]);
  return {
    roots: roots.length,
    images: all("img").length,
    controls: all("[data-ai-citation], button:not(.code-copy), input, form, iframe, script").map((node) => node.outerHTML.slice(0, 120)),
    appLinks: all("a[href]").filter((link) => new URL(link.href, location.href).hostname === location.hostname).map((link) => link.getAttribute("href")),
    trackerLinks: all('a[href^="https://tracker.example/"]').map((link) => link.textContent.trim()),
    showsMarkup: roots.some((root) => root.textContent.includes('<button class="ai-tutor__citation"')),
  };
}

const assertInert = (report, where, { trackerLinks }) => {
  assert.ok(report && report.roots > 0, `${where}: the saved AI text was not found`);
  assert.equal(report.images, 0, `${where}: model text rendered an <img>`);
  assert.deepEqual(report.controls, [], `${where}: model text rendered a control`);
  assert.deepEqual(report.appLinks, [], `${where}: model text linked to the app's own host`);
  assert.deepEqual(report.trackerLinks, trackerLinks, `${where}: a remote image was not shown as a link`);
  assert.equal(report.showsMarkup, true, `${where}: model markup was not shown as text`);
};

const clickByText = async (page, selector, text) => {
  const clicked = await page.$$eval(selector, (nodes, expected) => {
    const target = nodes.find((node) => node.textContent.replace(/\s+/g, " ").trim().includes(expected));
    target?.click();
    return Boolean(target);
  }, text);
  assert.ok(clicked, `could not find ${selector} containing “${text}”`);
};

// Depth, response profile, web fallback and privacy live in the Request
// options sheet (issue #57); the question box, Send and the armed-web badge
// stay in the sticky composer.
// Its controls are measured once the sheet has slid in (200ms): mid-slide
// under load a 44px control can read a fraction short.
const openOptions = async (page) => {
  if (await page.$(".tutor-sheet")) return;
  await page.$eval(".ai-tutor__options-toggle", (button) => button.click());
  await page.waitForSelector(".tutor-sheet .ai-tutor__web-search input", { timeout: 5_000 });
  // Until it is still: the old wait gave up silently after 2 s (#138).
  await settled(page, "the Options sheet", { selector: ".tutor-sheet__scrim" });
};

const closeOptions = async (page) => {
  if (!(await page.$(".tutor-sheet"))) return;
  await page.$eval(".tutor-sheet__done", (button) => button.click());
  await page.waitForSelector(".tutor-sheet", { hidden: true, timeout: 5_000 });
};

const withOptions = async (page, action) => {
  await openOptions(page);
  try {
    return await action();
  } finally {
    await closeOptions(page);
  }
};

// The question box starts empty (#93): the mode's suggested question is
// its placeholder, and "Use suggestion" puts it in the box in one tap.
const useSuggestion = async (page) => {
  const placeholder = await page.$eval(".ai-tutor__composer textarea", (field) => field.placeholder);
  await clickByText(page, ".ai-tutor__composer-meta button", "Use suggestion");
  await page.waitForFunction(() => document.querySelector(".ai-tutor__composer textarea").value.trim().length > 0, { timeout: 3_000 });
  const value = await page.$eval(".ai-tutor__composer textarea", (field) => field.value);
  assert.ok(placeholder.length > 20 && value.startsWith(placeholder), `Use suggestion did not put the mode's suggested question in the box: ${JSON.stringify({ placeholder, value })}`);
  assert.equal(await page.$(".ai-tutor__composer-meta .ai-tutor__text-button[title]"), null, "Use suggestion stayed after filling the box");
  return value;
};

// Phones pick the mode from a native select; wider screens show chips.
const chooseMode = async (page, label) => {
  if (await page.$(".ai-tutor__mode-select select")) {
    const value = await page.$$eval(".ai-tutor__mode-select option", (options, text) => options.find((option) => option.textContent.trim() === text)?.value || "", label);
    assert.ok(value, `the mode select has no “${label}” option`);
    await page.select(".ai-tutor__mode-select select", value);
    return;
  }
  await clickByText(page, ".ai-tutor__mode-tabs button", label);
};

const activeMode = (page) => page.evaluate(() => {
  const select = document.querySelector(".ai-tutor__mode-select select");
  return (select ? select.selectedOptions[0]?.textContent : document.querySelector(".ai-tutor__mode-tabs button[aria-pressed='true']")?.textContent)?.trim() || "";
});

// A finished answer is brought into view with a smooth page scroll on
// phones (issue #57); pointer clicks wait until the page has settled.
const settleScroll = (page) => page.evaluate(() => new Promise((resolve) => {
  let last = -1;
  let stable = 0;
  const started = performance.now();
  const check = () => {
    stable = Math.abs(scrollY - last) < 0.5 ? stable + 1 : 0;
    last = scrollY;
    if (stable >= 3 || performance.now() - started > 2_000) resolve();
    else requestAnimationFrame(check);
  };
  requestAnimationFrame(check);
}));

const readProfile = (page) => page.evaluate(() => new Promise((resolve, reject) => {
  const request = indexedDB.open("lumen-ai-notes", 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const transaction = request.result.transaction("study-data", "readonly");
    const get = transaction.objectStore("study-data").get("profile");
    get.onerror = () => reject(get.error);
    get.onsuccess = () => resolve(get.result);
  };
}));

const waitForStoredHistory = (page, predicate) => page.waitForFunction((serializedPredicate) => new Promise((resolve) => {
  const request = indexedDB.open("lumen-ai-notes", 1);
  request.onerror = () => resolve(false);
  request.onsuccess = () => {
    const get = request.result.transaction("study-data", "readonly").objectStore("study-data").get("profile");
    get.onerror = () => resolve(false);
    get.onsuccess = () => {
      const length = get.result?.aiTutorHistory?.length ?? -1;
      if (typeof serializedPredicate === "number") resolve(length >= serializedPredicate);
      else if (serializedPredicate === "nonempty") resolve(length >= 2);
      else resolve(length === 0);
    };
  };
}), { timeout: 8_000 }, predicate);

const attachDiagnostics = (page, label) => {
  page.on("pageerror", (error) => runtimeErrors.push(`${label}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().includes("Failed to load resource")) {
      runtimeErrors.push(`${label}: ${message.text()}`);
    }
  });
};

const installAiMocks = async (page, configFactory, { failFirstResponse = false, failFirstResponseCode = "AI_LOCAL_MODEL_ERROR", abortFirstResponse = false, pairResponder = null, responseDelayMs = 0, answerText = null, webSearchUnavailable = false, quiz = quizData, feedback = null, flashcards = flashcardData, streamFrom = null, blockLibraryRetrieval = false, configReply = null, slowLiteMs = 0 } = {}) => {
  const calls = { config: [], respond: [], pair: [], blocked: [] };
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/ai/config") {
      calls.config.push({ method: request.method(), url: request.url(), headers: request.headers() });
      // A host's own answer instead of the Lumen server's; null is no answer.
      if (configReply) {
        void Promise.resolve(configReply()).then((reply) => (reply ? request.respond(reply) : request.abort("connectionrefused")));
        return;
      }
      void request.respond(jsonResponse(configFactory()));
      return;
    }
    if (url.pathname === "/api/auth/pair") {
      let body = {};
      try { body = JSON.parse(request.postData() || "{}"); } catch { body = {}; }
      calls.pair.push({ method: request.method(), body });
      const outcome = pairResponder
        ? pairResponder(body)
        : { status: 409, payload: { ok: false, requestId: "audit-pair", error: { code: "AI_AUTH_NOT_ENABLED", message: "This server does not use learner pairing." } } };
      void request.respond(jsonResponse(outcome.payload, outcome.status));
      return;
    }
    if (url.pathname === "/api/ai/respond" || url.pathname === "/api/ai/respond/stream") {
      // A request the page abandoned (for example by leaving the tutor) can
      // no longer be answered; that is expected, not an audit failure.
      const reply = (response) => {
        const respond = () => { request.respond(response).catch(() => {}); };
        if (responseDelayMs) setTimeout(respond, responseDelayMs);
        else respond();
      };
      let body = {};
      try { body = JSON.parse(request.postData() || "{}"); } catch { body = {}; }
      calls.respond.push({ method: request.method(), url: request.url(), headers: request.headers(), body });
      if (abortFirstResponse && calls.respond.length === 1) {
        void request.abort("connectionfailed");
        return;
      }
      if (streamFrom && url.pathname.endsWith("/stream")) {
        streamFrom(body).then(reply, () => { request.abort("failed").catch(() => {}); });
        return;
      }
      if (failFirstResponse && calls.respond.length === 1) {
        reply(jsonResponse({
          ok: false,
          requestId: "audit-retry-failure",
          error: { code: failFirstResponseCode, message: "Temporary local-model failure." },
        }, 503));
        return;
      }
      if (body.task === "flashcards") {
        reply(jsonResponse({
          ok: true,
          requestId: "audit-flashcards-request",
          outputText: JSON.stringify(flashcards),
          data: flashcards,
          status: "completed",
          model: "audit-local-model",
          usage: { inputTokens: 300, outputTokens: 120, totalTokens: 420 },
          webSearch: { requested: false, used: false, rounds: 0 },
          sources: [],
        }));
      } else if (body.task === "answer_feedback") {
        // An answer check: a function of the request, so a scenario can
        // return a valid result or one that breaks the schema.
        const data = typeof feedback === "function" ? feedback(body) : feedback;
        reply(jsonResponse({
          ok: true,
          requestId: "audit-feedback-request",
          outputText: JSON.stringify(data),
          data,
          status: "completed",
          model: "audit-local-model",
          usage: { inputTokens: 300, outputTokens: 160, totalTokens: 460 },
          webSearch: { requested: false, used: false, rounds: 0 },
          sources: [],
        }));
      } else if (body.task === "quiz") {
        reply(jsonResponse({
          ok: true,
          requestId: "audit-quiz-request",
          outputText: JSON.stringify(quiz),
          data: quiz,
          status: "completed",
          model: "audit-local-model",
          usage: { inputTokens: 320, outputTokens: 180, totalTokens: 500 },
          webSearch: { requested: false, used: false, rounds: 0 },
          sources: [],
        }));
      } else {
        const localCitation = body.context.match(/^\[(S\d+)\]/)?.[1] || "S1";
        // The server's library-only degradation: the approved search ran but
        // kept no usable web evidence, so the answer is library-only and
        // opens with the server-written notice (docs/AI_STREAMING.md).
        const webDegraded = webSearchUnavailable && body.webSearch === true;
        const outputText = webDegraded ? `> **Current-web evidence unavailable.** The approved web search returned no usable public results, so this answer uses only your library sources and may not reflect the latest information.\n\nRepeated test inspection causes evaluation leakage. [${localCitation}]` : answerText ? answerText(localCitation, body) : `## Holdout evaluation\n\nA **final holdout** remains useful only when development decisions cannot adapt to it. Repeated test inspection causes evaluation leakage. [${localCitation}]\n\n| Signal | Risk |\n| --- | --- |\n| Repeated inspection | Optimistic estimate |\n\nThe mean loss is $L = \\frac{1}{n}\\sum_i \\ell_i$.\n\n\`\`\`python\nscore = evaluate(frozen_model, holdout)\n\`\`\`\n\n\`\`\`mermaid\nflowchart LR\n  TRAIN[Development decisions] --> HOLDOUT[Final holdout]\n  HOLDOUT --> ESTIMATE[Unbiased estimate]\n\`\`\`\n\nCurrent release evidence is separately cited as [W1].`;
        const sources = body.webSearch && !webDegraded ? [{ title: "PyTorch release notes", url: "https://pytorch.org/blog/releases/#stable", snippet: "Current release evidence." }] : [];
        const approach = { summary: "Ground in the local library, then use approved current evidence where needed.", steps: ["Locate relevant library evidence.", "Attach the approved web result.", "Present a concise answer with citations."] };
        const response = {
          ok: true,
          requestId: "audit-explain-request",
          outputText,
          data: null,
          status: "completed",
          model: "audit-local-model",
          usage: { inputTokens: 240, outputTokens: 46, totalTokens: 286 },
          webSearch: { requested: body.webSearch === true, used: body.webSearch === true && !webDegraded, rounds: body.webSearch ? webDegraded ? 2 : 1 : 0 },
          sources,
          approach,
        };
        if (url.pathname.endsWith("/stream")) {
          const events = [
            { type: "start", protocol: "lumen.ai.ndjson.v1", requestId: response.requestId, model: response.model, responseFormat: "markdown", responseProfile: body.responseProfile, startedAt: new Date().toISOString() },
            { type: "approach", requestId: response.requestId, approach },
            { type: "phase", requestId: response.requestId, phase: "generating", message: "Generating the grounded answer…" },
            ...sources.map((source, index) => ({ type: "source", requestId: response.requestId, index: index + 1, source })),
            { type: "delta", requestId: response.requestId, sequence: 0, text: outputText.slice(0, Math.floor(outputText.length / 2)) },
            { type: "delta", requestId: response.requestId, sequence: 1, text: outputText.slice(Math.floor(outputText.length / 2)) },
            { type: "complete", requestId: response.requestId, response },
          ];
          reply({ status: 200, contentType: "application/x-ndjson", headers: { "Cache-Control": "no-store", "X-Request-Id": response.requestId, "X-Lumen-Stream-Protocol": "lumen.ai.ndjson.v1" }, body: `${events.map((event) => JSON.stringify(event)).join("\n")}\n` });
        } else reply(jsonResponse(response));
      }
      return;
    }
    // Library retrieval is a warm tool (issue #95). Not saved on this device
    // yet and offline: its file does not download and the chunk-recovery
    // probe gets no answer, so the tool fails with its typed offline reason.
    if (blockLibraryRetrieval && (/\/assets\/libraryRetrieval-[^/]+\.js$/.test(url.pathname) || url.searchParams.has("lumen-probe"))) {
      calls.blocked.push(url.pathname);
      void request.abort("internetdisconnected");
      return;
    }
    if (slowLiteMs && /\/assets\/PhoneLocalAiTutor-[^/]+\.js$/.test(url.pathname)) {
      setTimeout(() => { request.continue().catch(() => {}); }, slowLiteMs);
      return;
    }
    void request.continue();
  });
  return calls;
};

// The integrated server's own stream for a browser request (issue #82): the
// real request validation, prompt framing, grounding check and phase events,
// in front of a scripted Ollama that answers with the request's first
// supplied [S#] label. The whole NDJSON body reaches the page in one piece,
// as a buffered grounded answer does live: validating, every delta and the
// completion in the same read.
const startScriptedServer = async () => {
  const { server } = createApplicationServer({
    // The page fits its request to the mocked config's profile limits, so
    // the server allows at least as much.
    env: {
      HOST: "127.0.0.1",
      PORT: "0",
      AI_ENABLED: "true",
      OLLAMA_MODEL: "audit-local-model",
      AI_STREAM_HEARTBEAT_MS: "30000",
      AI_MAX_OUTPUT_TOKENS: String(secureConfig.limits.maxOutputTokens),
      AI_FAST_OUTPUT_TOKENS: String(secureConfig.responseProfiles.outputTokens.fast),
      AI_BALANCED_OUTPUT_TOKENS: String(secureConfig.responseProfiles.outputTokens.balanced),
      AI_DEEP_OUTPUT_TOKENS: String(secureConfig.responseProfiles.outputTokens.deep),
      OLLAMA_CONTEXT_WINDOW_TOKENS: "32768",
    },
    logger: silentLogger,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      const label = body.messages.at(-1).content.match(/exact labels: (\[S\d+\])/)?.[1] || "";
      const parts = ["## Holdout evaluation\n\n", "A final holdout stays untouched until the last estimate, ", `so repeated inspection cannot leak into model choices. ${label}`];
      const lines = [
        ...parts.map((content) => ({ model: "audit-local-model", done: false, message: { role: "assistant", content } })),
        { model: "audit-local-model", done: true, done_reason: "stop", message: { role: "assistant", content: "" }, prompt_eval_count: 400, eval_count: 40 },
      ];
      return new Response(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, { headers: { "Content-Type": "application/x-ndjson" } });
    },
  });
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    stream: async (body) => {
      const response = await fetch(`${origin}/api/ai/respond/stream`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return {
        status: response.status,
        contentType: response.headers.get("content-type"),
        headers: Object.fromEntries(["x-request-id", "x-lumen-stream-protocol", "cache-control"].flatMap((name) => (response.headers.get(name) ? [[name, response.headers.get(name)]] : []))),
        body: await response.text(),
      };
    },
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
};

// An in-page stream that delivers deltas over time, armed per request with
// window.__lumenAuditSlowStream = { paragraphs, phases, holdAfter,
// holdComplete, drip }. It checks following, scrolling back, Stop and Esc
// without a real model. After a phase named in `holdAfter`, and with
// `holdComplete` before it completes, the stream waits until the audit sets
// window.__lumenAuditRelease[phase] (or .complete), so a state the audit
// reads stays on screen until it has been read, however slow the machine
// (#138). With `drip`, a held stream keeps sending a paragraph every 60 ms,
// so a check of following always has new text to follow; the completion
// carries all of it, as the client requires. A Stop still ends a held
// stream at once.
const installSlowStream = (page) => page.evaluateOnNewDocument(() => {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const slow = window.__lumenAuditSlowStream;
    if (!slow || !url.includes("/api/ai/respond/stream")) return nativeFetch(input, init);
    window.__lumenAuditSlowStream = null;
    const encoder = new TextEncoder();
    const paragraphs = Number.isSafeInteger(slow?.paragraphs) ? slow.paragraphs : 40;
    const text = Array.from({ length: paragraphs }, (_, index) => `Paragraph ${index + 1} explains why a final holdout must stay untouched.\n\n`).join("");
    const approach = { summary: "Stream a long answer.", steps: ["Answer in parts."] };
    const response = { ok: true, requestId: "audit-slow-stream", outputText: text, data: null, status: "completed", model: "audit-local-model", usage: { inputTokens: 10, outputTokens: 400, totalTokens: 410 }, webSearch: { requested: false, used: false, rounds: 0 }, sources: [], approach };
    const stream = new ReadableStream({
      async start(controller) {
        const send = (event) => { try { controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`)); } catch { /* aborted */ } };
        send({ type: "start", protocol: "lumen.ai.ndjson.v1", requestId: response.requestId, model: response.model, responseFormat: "markdown", responseProfile: "balanced", startedAt: new Date().toISOString() });
        send({ type: "approach", requestId: response.requestId, approach });
        for (const [phase, message] of Array.isArray(slow?.phases) ? slow.phases : []) {
          await new Promise((resolve) => setTimeout(resolve, slow.phaseDelayMs || 400));
          if (init.signal?.aborted) return;
          send({ type: "phase", requestId: response.requestId, phase, message });
          if (slow.holdAfter?.includes(phase)) {
            const deadline = Date.now() + 60_000;
            while (!window.__lumenAuditRelease?.[phase] && !init.signal?.aborted && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }
        const pieces = text.match(/[\s\S]{1,120}/g);
        for (let index = 0; index < pieces.length; index += 1) {
          await new Promise((resolve) => setTimeout(resolve, 60));
          if (init.signal?.aborted) return;
          send({ type: "delta", requestId: response.requestId, sequence: index, text: pieces[index] });
        }
        let streamed = text;
        if (slow.holdComplete) {
          const deadline = Date.now() + 60_000;
          let sequence = pieces.length;
          while (!window.__lumenAuditRelease?.complete && !init.signal?.aborted && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, slow.drip ? 60 : 20));
            if (slow.drip && !init.signal?.aborted && !window.__lumenAuditRelease?.complete) {
              const more = `Paragraph ${paragraphs + sequence - pieces.length + 1} explains why a final holdout must stay untouched.\n\n`;
              send({ type: "delta", requestId: response.requestId, sequence, text: more });
              streamed += more;
              sequence += 1;
            }
          }
          if (init.signal?.aborted) return;
        }
        send({ type: "complete", requestId: response.requestId, response: { ...response, outputText: streamed } });
        try { controller.close(); } catch { /* aborted */ }
      },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson", "X-Request-Id": response.requestId, "X-Lumen-Stream-Protocol": "lumen.ai.ndjson.v1" } });
  };
});

// A page in its own browser context: no conversation, consent, quiz state
// or profile data left by the scenarios before it.
const phoneViewport = { width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true };
const newIsolatedPage = async (label, { viewport = phoneViewport, acknowledged = true, configFactory = () => secureConfig, mocks = {} } = {}) => {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport(viewport);
  attachDiagnostics(page, label);
  if (acknowledged) {
    await page.evaluateOnNewDocument(() => {
      try { localStorage.setItem("lumen.ai.local-disclosure-ack.v1", "acknowledged"); } catch { /* consent can still be given in the UI */ }
    });
  }
  const calls = await installAiMocks(page, configFactory, mocks);
  return { context, page, calls };
};

// Merges fields into the stored profile; the app reads them on reload.
const patchStoredProfile = (page, patch) => page.evaluate((patchJson) => new Promise((resolve, reject) => {
  const request = indexedDB.open("lumen-ai-notes", 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const transaction = request.result.transaction("study-data", "readwrite");
    const store = transaction.objectStore("study-data");
    const get = store.get("profile");
    get.onerror = () => reject(get.error);
    get.onsuccess = () => { store.put({ ...get.result, ...JSON.parse(patchJson) }, "profile"); };
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  };
}), JSON.stringify(patch));

const setComposerPrompt = (page, value) => page.$eval(".ai-tutor__composer textarea", (field, text) => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}, value);

const waitForAnswers = (page, count) => page.waitForFunction((expected) => document.querySelectorAll(".ai-tutor__message--assistant:not(.ai-tutor__message--streaming)").length >= expected
  && !document.querySelector(".ai-tutor__message--streaming"), { timeout: 15_000 }, count);

// Issue #92: every tutor select is the shared themed control, 44px with 16px
// text on a phone (iOS never zooms), on the theme tokens.
const assertThemedSelects = async (page, surface) => {
  const records = await measureSelects(page);
  assert.ok(records.length > 0, `${surface}: no visible select to measure`);
  const problems = selectContractProblems(records, { surface, phone: true });
  assert.deepEqual(problems, [], `${surface} selects broke the themed select contract:\n${problems.join("\n")}`);
};

const newAuditPage = async (label, configFactory, options) => {
  const page = await browser.newPage();
  await page.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  attachDiagnostics(page, label);
  const calls = await installAiMocks(page, configFactory, options);
  return { page, calls };
};

// Review round 2 (issue #95): library retrieval is a warm tool. When its
// file is not on this device yet, the Mac tutor's stage says why, as
// On-device Lite's status does, and the answer still arrives from the
// attached lesson with no reload. LUMEN_AI_UI_CASES=library-unavailable runs
// only this case.
const LIBRARY_UNAVAILABLE_STAGE = "Library search is unavailable. This tool isn't saved on this device yet. Reconnect once, and it will work offline. Using the attached lesson, without the web…";
const auditLibraryUnavailable = async () => {
  const { context, page, calls } = await newIsolatedPage("library-unavailable", { mocks: { blockLibraryRetrieval: true } });
  try {
    // The worker's warm cache would otherwise serve the tool.
    await page.setBypassServiceWorker(true);
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    await page.evaluate(() => {
      window.lumenLibraryDrill = true;
      window.lumenStageLog = [];
      const record = () => {
        const text = document.querySelector(".ai-tutor__stream-status span")?.textContent || "";
        if (text && window.lumenStageLog.at(-1) !== text) window.lumenStageLog.push(text);
      };
      window.lumenStageObserver = new MutationObserver(record);
      window.lumenStageObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    await setComposerPrompt(page, "Explain evaluation leakage briefly.");
    await page.locator(".ai-tutor__send").click();
    await waitForAnswers(page, 1).catch(() => assert.fail("a Mac tutor question whose library search could not load did not finish"));
    const stages = await page.evaluate(() => {
      window.lumenStageObserver.disconnect();
      return window.lumenStageLog;
    });
    assert.ok(stages.includes(LIBRARY_UNAVAILABLE_STAGE), `the Mac tutor's stage did not say why library search was unavailable: ${JSON.stringify(stages)}`);
    assert.ok(calls.blocked.some((path) => /\/assets\/libraryRetrieval-/.test(path)), `the library search tool was never requested, so nothing was blocked: ${JSON.stringify(calls.blocked)}`);
    assert.equal(calls.respond.length, 1, "the question was not sent once after library search failed");
    assert.equal(await page.evaluate(() => window.lumenLibraryDrill === true), true, "a library search tool that could not load reloaded the page");
  } finally {
    await context.close().catch(() => {});
  }
};

// A static host serves the app and has no AI server behind it. Nothing is
// broken there, so the tutor says so once, offers On-device Lite, never shows
// the host's own page or error, and stops asking. A server that is there and
// fails keeps its error and the automatic retry, and so does an installed app
// that is offline. LUMEN_AI_UI_CASES=no-server runs only these cases.
const NO_SERVER_HEADING = "The detailed tutor runs on your own Mac";
const NO_SERVER_TEXT = "This hosted copy has no AI server, so it can't answer here. On-device Lite works here: it finds passages in your lessons, with nothing to download. Lessons, notes and reviews work as usual.";
// Leaves the tab and comes back, as switching to another one and back does.
const leaveAndReturn = async (page) => {
  await page.evaluate(() => {
    for (const state of ["hidden", "visible"]) {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
      document.dispatchEvent(new Event("visibilitychange"));
    }
    delete document.visibilityState;
  });
  await new Promise((resolve) => setTimeout(resolve, 400));
};
const HOSTS_WITHOUT_SERVER = {
  "404 as plain text": { status: 404, contentType: "text/plain; charset=utf-8", body: "The page could not be found\n\nNOT_FOUND\n" },
  // What such a host answers to the app, whose request asks for JSON.
  "404 as JSON": { status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "NOT_FOUND", message: "The page could not be found" } }) },
  "its index page": { status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html><title>NOT_FOUND</title><p>The page could not be found</p>" },
};
const ENGINE_KEY = "lumen.ai.engine.v1";
const auditNoServer = async () => {
  // A learner who chose Mac local keeps it, with the card that explains why it
  // can't answer here.
  for (const [host, reply] of Object.entries(HOSTS_WITHOUT_SERVER)) {
    const label = `a host that answers with ${host}`;
    let answersAfter = 0;
    const { context, page, calls } = await newIsolatedPage(label, { mocks: { configReply: () => new Promise((resolve) => { setTimeout(resolve, answersAfter, reply); }) } });
    try {
      await page.evaluateOnNewDocument((key) => { localStorage.setItem(key, "mac-local"); }, ENGINE_KEY);
      await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
      await page.waitForSelector(".ai-tutor__connection:not(.ai-tutor__connection--checking)", { timeout: 10_000 });
      const checks = calls.config.length;
      const shown = await page.evaluate(() => {
        const text = (selector) => document.querySelector(selector)?.textContent.replace(/\s+/g, " ").trim() ?? null;
        const line = document.querySelector(".ai-tutor__connection");
        const alarm = document.createElement("span");
        alarm.style.color = "var(--ai-tutor-danger)";
        line.append(alarm);
        const red = getComputedStyle(alarm).color;
        alarm.remove();
        return {
          state: line.className.match(/ai-tutor__connection--(\S+)/)?.[1],
          status: text(".ai-tutor__connection > span"),
          red: getComputedStyle(line).color === red,
          warning: Boolean(line.querySelector(".lucide-triangle-alert")),
          heading: text(".ai-tutor__setup-card h3"),
          text: text(".ai-tutor__setup-card p"),
          send: document.querySelector(".ai-tutor__send").disabled,
          reason: text(".ai-tutor__disabled-reason"),
        };
      });
      assert.deepEqual(shown, {
        state: "disabled",
        status: "No AI server on this copy.",
        red: false,
        warning: false,
        heading: NO_SERVER_HEADING,
        text: NO_SERVER_TEXT,
        send: true,
        reason: "Generation is unavailable because this copy has no AI server.",
      }, `${label}: the tutor did not explain itself calmly`);
      await page.evaluate(() => {
        window.lumenCardGone = 0;
        new MutationObserver(() => { if (!document.querySelector(".ai-tutor__setup-card")) window.lumenCardGone += 1; }).observe(document.body, { childList: true, subtree: true });
      });
      const cardGone = () => page.evaluate(() => window.lumenCardGone);
      await leaveAndReturn(page);
      await leaveAndReturn(page);
      assert.deepEqual({ asked: calls.config.length - checks, cardGone: await cardGone() }, { asked: 0, cardGone: 0 }, `${label}: coming back to the tab twice within a minute asked again or took the card away`);
      await new Promise((resolve) => setTimeout(resolve, 12_000));
      assert.equal(calls.config.length, checks, `${label} was asked again within 12 seconds`);
      // Later the answer may have changed, so coming back asks once more, and
      // the card stays until a slow answer is in. "Check again" doesn't wait
      // for a minute, and the line above the card says that it is checking.
      answersAfter = 1_200;
      await page.evaluate(() => {
        const now = Date.now;
        Date.now = () => now() + 61_000;
      });
      await leaveAndReturn(page);
      await leaveAndReturn(page);
      assert.deepEqual({ asked: calls.config.length - checks, cardGone: await cardGone() }, { asked: 1, cardGone: 0 }, `${label}: coming back after a minute did not ask exactly once behind the card`);
      const lineSays = (line) => page.waitForFunction((text) => document.querySelector(".ai-tutor__connection > span").textContent === text, { timeout: 5_000 }, line)
        .catch(() => assert.fail(`${label}: the line above the card never said “${line}”`));
      await lineSays("No AI server on this copy.");
      await clickByText(page, ".ai-tutor__connection button", "Check again");
      await lineSays("Checking secure AI configuration…");
      await lineSays("No AI server on this copy.");
      assert.deepEqual({ asked: calls.config.length - checks, cardGone: await cardGone() }, { asked: 2, cardGone: 0 }, `${label}: “Check again” did not ask at once behind the card`);
      assert.doesNotMatch(await page.evaluate(() => document.documentElement.outerHTML), /could not be found|NOT_FOUND/, `${label}: its reply reached the page`);
      await clickByText(page, ".ai-tutor__setup-card button", "Use On-device Lite instead");
      await page.waitForSelector('.ai-learning-studio[data-ai-engine="phone-local"] .phone-local-ai', { timeout: 10_000 });
      assert.equal(calls.respond.length, 0, `${label} was sent a question`);
    } finally {
      await context.close().catch(() => {});
    }
  }

  const failures = {
    "500": jsonResponse({ ok: false, error: { code: "INTERNAL_ERROR", message: "The Lumen server failed." } }, 500),
    "503 from a proxy": { status: 503, contentType: "text/html", body: "<!doctype html><p>Service unavailable</p>" },
    "no answer": null,
  };
  for (const [failure, reply] of Object.entries(failures)) {
    const { context, page, calls } = await newIsolatedPage(`config ${failure}`, { mocks: { configReply: () => reply } });
    try {
      await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
      await page.waitForSelector(".ai-tutor__connection--error", { timeout: 10_000 }).catch(() => assert.fail(`a configuration check that ended in ${failure} was not an error`));
      assert.match(await page.$eval(".ai-tutor__connection--error button", (button) => button.textContent), /Check again/, `${failure}: no way to check again`);
      assert.equal(await page.$(".ai-tutor__setup-card"), null, `${failure}: a server that fails was called missing`);
      const checks = calls.config.length;
      for (const started = Date.now(); calls.config.length === checks && Date.now() - started < 16_000;) await new Promise((resolve) => setTimeout(resolve, 250));
      assert.ok(calls.config.length > checks, `${failure}: the tutor did not check again by itself`);
      assert.equal(await page.$eval(".ai-learning-studio", (studio) => studio.dataset.aiEngine), "mac-local", `${failure}: a server that fails sent the learner to On-device Lite`);
    } finally {
      await context.close().catch(() => {});
    }
  }
};

// Without a server and without a choice of the learner's, the tutor opens on
// On-device Lite, the engine that works there. Only a press is remembered, and
// a question already in the box moves along whole or the tutor stays.
const auditOpensOnLite = async () => {
  const hostReply = HOSTS_WITHOUT_SERVER["404 as plain text"];
  const macField = ".ai-tutor__composer textarea";
  const liteField = '.ai-learning-studio[data-ai-engine="phone-local"] .phone-tutor__composer textarea';
  // Every engine the studio showed, in order ("" while it isn't there), and
  // whether the Mac tutor's card was seen.
  const watchEngines = (page) => page.evaluateOnNewDocument(() => {
    window.lumenOpening = { engines: [], card: false };
    new MutationObserver(() => {
      const engine = document.querySelector(".ai-learning-studio")?.dataset.aiEngine ?? "";
      if (engine !== (window.lumenOpening.engines.at(-1) ?? "")) window.lumenOpening.engines.push(engine);
      if (document.querySelector(".ai-tutor__setup-card")) window.lumenOpening.card = true;
    }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-ai-engine"] });
  });
  const opening = (page) => page.evaluate(() => window.lumenOpening);
  const storedEngine = (page) => page.evaluate((key) => localStorage.getItem(key), ENGINE_KEY);
  const openedOnLite = (page, label) => page.waitForSelector(liteField, { timeout: 10_000 }).catch(() => assert.fail(`${label}: the tutor did not open on On-device Lite within 10 seconds`));
  const stayedOnMac = (page, label) => page.waitForSelector(".ai-tutor__setup-card", { timeout: 10_000 }).catch(() => assert.fail(`${label}: the tutor did not stay on Mac local with its card`));
  const boxOf = (page, selector) => page.$eval(selector, (field) => ({ value: field.value, focused: document.activeElement === field }));
  const liteMode = (page) => page.$eval(".phone-tutor__mode-select select", (select) => select.selectedOptions[0]?.textContent.trim());
  const goTo = async (page, route, selector) => {
    await page.evaluate((hash) => { location.hash = hash; }, route);
    await page.waitForSelector(selector, { timeout: 15_000 });
  };
  // A host whose answer waits until the case releases it.
  const heldReply = () => {
    let release;
    const released = new Promise((resolve) => { release = resolve; });
    return { release: () => release(), configReply: () => released.then(() => hostReply) };
  };
  const scenario = async (label, mocks, run) => {
    const { context, page, calls } = await newIsolatedPage(label, { mocks });
    try {
      await watchEngines(page);
      await run(page, calls);
      assert.equal(calls.respond.length, 0, `${label}: a question was sent`);
    } finally {
      await context.close().catch(() => {});
    }
  };

  for (const [host, reply] of Object.entries(HOSTS_WITHOUT_SERVER)) {
    const label = `first visit, ${host}`;
    await scenario(label, { configReply: () => reply }, async (page, calls) => {
      await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
      await openedOnLite(page, label);
      assert.deepEqual(await opening(page), { engines: ["mac-local", "phone-local"], card: false }, `${label}: the tutor did not go to On-device Lite once, without showing the Mac tutor's card`);
      assert.equal(await storedEngine(page), null, `${label}: the tutor stored a choice the learner did not make`);
      assert.equal(await page.$eval(`${liteField}`, (field) => field.value), "", `${label}: the empty box did not stay empty`);
      const asked = calls.config.length;
      await goTo(page, "#/home", ".bottom-nav");
      await page.waitForSelector(".ai-learning-studio", { hidden: true, timeout: 10_000 });
      await page.evaluate(() => { window.lumenOpening.engines = []; });
      await goTo(page, "#/ai", liteField);
      assert.deepEqual(await opening(page), { engines: ["phone-local"], card: false }, `${label}: coming back did not open On-device Lite from the first frame`);
      assert.equal(calls.config.length, asked, `${label}: coming back asked for a server again`);
      // A press is a choice: it is stored, and it holds.
      await page.click('[data-ai-engine-option="mac-local"]');
      await stayedOnMac(page, `${label}, after pressing Mac local`);
      assert.equal(await storedEngine(page), "mac-local", `${label}: a press was not remembered`);
      await goTo(page, "#/home", ".bottom-nav");
      await page.waitForSelector(".ai-learning-studio", { hidden: true, timeout: 10_000 });
      await page.evaluate(() => { window.lumenOpening.engines = []; });
      await goTo(page, "#/ai", ".ai-tutor__setup-card");
      assert.deepEqual((await opening(page)).engines, ["mac-local"], `${label}: a stored choice of Mac local did not hold`);
    });
  }

  // The learner types while the check runs and On-device Lite's file is still
  // on its way: every key lands, in the order typed, and the box keeps the focus.
  await scenario("typing during the check", { slowLiteMs: 900, configReply: () => new Promise((resolve) => { setTimeout(resolve, 700, hostReply); }) }, async (page) => {
    await page.setBypassServiceWorker(true);
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForSelector(macField, { timeout: 15_000 });
    await chooseMode(page, "Quiz");
    await page.focus(macField);
    const typed = "What is backpropagation, and why does it need only one backward pass? ".repeat(3).trimEnd();
    await page.keyboard.type(typed, { delay: 14 });
    await openedOnLite(page, "typing during the check");
    assert.deepEqual(await opening(page), { engines: ["mac-local", "phone-local"], card: false }, "typing during the check: the tutor did not go to On-device Lite once");
    assert.deepEqual(await boxOf(page, liteField), { value: typed, focused: true }, "typing during the check: something typed was lost, or the box lost the focus");
    assert.equal(await liteMode(page), "Quiz", "typing during the check: the mode was lost");
    assert.equal(await storedEngine(page), null);
  });

  // The cursor stands in the question, or part of it is selected: the next key
  // lands there in On-device Lite too.
  for (const [label, start, end, expected] of [
    ["a cursor in the middle", 8, 8, "What is really backpropagation?"],
    ["a selection", 8, 23, "What is really ?"],
  ]) {
    const { release, configReply } = heldReply();
    await scenario(label, { configReply }, async (page) => {
      await page.goto(`${baseUrl}#/ai`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForSelector(macField, { timeout: 15_000 });
      await setComposerPrompt(page, "What is backpropagation?");
      await page.focus(macField);
      await page.$eval(macField, (field, from, to) => field.setSelectionRange(from, to), start, end);
      release();
      await openedOnLite(page, label);
      assert.deepEqual(await page.$eval(liteField, (field) => [document.activeElement === field, field.selectionStart, field.selectionEnd]), [true, start, end], `${label}: it did not stay where it was`);
      await page.keyboard.type("really ");
      assert.equal((await boxOf(page, liteField)).value, expected, `${label}: the next keys landed somewhere else`);
    });
  }

  // Coming back to the tab asks for a server again while On-device Lite's file
  // is still on its way: the tutor goes there all the same, once.
  await scenario("a second check while On-device Lite loads", { slowLiteMs: 1_500, configReply: () => hostReply }, async (page, calls) => {
    await page.setBypassServiceWorker(true);
    const liteRequested = page.waitForRequest((request) => /\/assets\/PhoneLocalAiTutor-[^/]+\.js$/.test(request.url()), { timeout: 15_000 });
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForSelector(macField, { timeout: 15_000 });
    await page.focus(macField);
    await liteRequested;
    const asked = calls.config.length;
    await page.keyboard.type("What is ");
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    for (const started = Date.now(); calls.config.length === asked && Date.now() - started < 1_000;) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls.config.length, asked + 1, "a second check while On-device Lite loads: coming back did not ask again, so the case shows nothing");
    assert.equal(await page.$eval(".ai-learning-studio", (studio) => studio.dataset.aiEngine), "mac-local", "a second check while On-device Lite loads: the file had already arrived, so the case shows nothing");
    await page.keyboard.type("backpropagation?", { delay: 20 });
    await openedOnLite(page, "a second check while On-device Lite loads");
    assert.deepEqual(await opening(page), { engines: ["mac-local", "phone-local"], card: false }, "a second check while On-device Lite loads: the tutor did not go to On-device Lite once");
    assert.deepEqual(await boxOf(page, liteField), { value: "What is backpropagation?", focused: true }, "a second check while On-device Lite loads: something typed was lost");
  });

  // The question has moved: answered there, it doesn't come back from the Mac
  // tutor's draft after a reload. Unanswered, it stays, and a new one goes below.
  {
    let gate = heldReply();
    await scenario("a moved question and a reload", { configReply: () => gate.configReply() }, async (page) => {
      await page.goto(`${baseUrl}#/ai`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForSelector(macField, { timeout: 15_000 });
      await setComposerPrompt(page, "What is backpropagation?");
      gate.release();
      await openedOnLite(page, "a moved question");
      await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
      await openedOnLite(page, "a moved question, after a reload");
      assert.equal((await boxOf(page, liteField)).value, "What is backpropagation?", "a moved question: a reload lost it, or brought it twice");
      await page.click(".phone-tutor__send");
      await page.waitForSelector(".phone-tutor__message.is-passages", { timeout: 15_000 });
      await page.waitForFunction((selector) => document.querySelector(selector).value === "", { timeout: 5_000 }, liteField);
      await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
      await openedOnLite(page, "an answered question, after a reload");
      assert.equal((await boxOf(page, liteField)).value, "", "a moved question came back after it had been answered");

      await page.focus(liteField);
      await page.keyboard.type("My own draft.");
      gate = heldReply();
      await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForSelector(macField, { timeout: 15_000 });
      assert.equal((await boxOf(page, macField)).value, "", "the Mac tutor kept the question that had moved");
      await page.focus(macField);
      await page.keyboard.type("What is a norm");
      gate.release();
      await openedOnLite(page, "a second question");
      await page.keyboard.type("?");
      assert.deepEqual(await boxOf(page, liteField), { value: "My own draft.\n\nWhat is a norm?", focused: true }, "a second question did not go below the unsent one, with its cursor");
      assert.equal(await storedEngine(page), null);
    });
  }

  // On-device Lite was open before, and nobody chose a mode there: the one
  // chosen now on the Mac tutor moves along, with an empty box too.
  {
    let gate = heldReply();
    await scenario("a mode chosen on a second visit", { configReply: () => gate.configReply() }, async (page) => {
      await page.goto(`${baseUrl}#/ai`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForSelector(macField, { timeout: 15_000 });
      gate.release();
      await openedOnLite(page, "a first visit without a choice");
      assert.equal(await liteMode(page), "Explain");
      gate = heldReply();
      await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForSelector(macField, { timeout: 15_000 });
      await chooseMode(page, "Quiz");
      gate.release();
      await openedOnLite(page, "a second visit with a choice");
      assert.equal(await liteMode(page), "Quiz", "a mode nobody had chosen on On-device Lite won over the one chosen now");
    });
  }

  // A mode only the Mac tutor has becomes Explain, and a box without the focus
  // doesn't take it.
  {
    const { release, configReply } = heldReply();
    await scenario("a mode Lite lacks", { configReply }, async (page) => {
      await page.goto(`${baseUrl}#/ai`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForSelector(macField, { timeout: 15_000 });
      await chooseMode(page, "Code review");
      await setComposerPrompt(page, "for (const x of xs) total += x;");
      await page.evaluate(() => document.activeElement?.blur());
      release();
      await openedOnLite(page, "a mode Lite lacks");
      assert.deepEqual(await boxOf(page, liteField), { value: "for (const x of xs) total += x;", focused: false }, "a mode Lite lacks: the question was lost, or the box took the focus");
      assert.equal(await liteMode(page), "Explain");
    });
  }

  // An excerpt handed over from a lesson on the first visit to the tutor.
  await scenario("an excerpt from a lesson", { configReply: () => hostReply }, async (page) => {
    await page.goto(`${baseUrl}#/read/${encodeURIComponent("notes/part-05-supervised-learning/01-linear-regression.md")}`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".markdown-body p", { timeout: 15_000 });
    await page.$eval(".markdown-body", (article) => {
      const range = document.createRange();
      range.selectNodeContents([...article.querySelectorAll("p")].find((node) => node.textContent.trim().length > 80 && node.textContent.trim().length < 900));
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await page.waitForFunction(() => [...document.querySelectorAll(".document-tools button")].some((button) => button.classList.contains("selection-ready") && button.textContent.includes("Ask AI")), { timeout: 5_000 });
    await clickByText(page, ".document-tools button", "Ask AI");
    await openedOnLite(page, "an excerpt from a lesson");
    await page.waitForFunction((selector) => document.activeElement === document.querySelector(selector), { timeout: 5_000 }, liteField).catch(() => assert.fail("an excerpt from a lesson: the question box did not get the focus"));
    const { value } = await boxOf(page, liteField);
    assert.match(value, /^Explain this excerpt from my lecture “[^”]+” in context:\n\n"[^"]{80,}/, "an excerpt from a lesson did not reach On-device Lite's box");
    assert.equal(value.match(/Explain this excerpt/g).length, 1, "an excerpt from a lesson was added twice");
  });

  // A question prepared by another screen waits behind a draft; both move
  // along, joined as On-device Lite joins them. Too long together: nothing moves.
  const mistake = createMistake({ prompt: "Why does lasso produce sparse weights while ridge does not?", expected: "The L1 penalty has corners at zero.", response: "Because lasso squares the weights.", documentId: "notes/part-05-supervised-learning/01-linear-regression.md" });
  const prepared = mistakeTutorRequest(mistake).prompt;
  for (const [label, draft, moves] of [
    ["a draft and a waiting question", "My own draft about dropout.", true],
    ["a draft and a waiting question of 1,801 characters", "d".repeat(1_801 - 2 - prepared.length), false],
  ]) {
    const { release, configReply } = heldReply();
    await scenario(label, { configReply }, async (page) => {
      await page.goto(`${baseUrl}#/ai`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForSelector(macField, { timeout: 15_000 });
      await patchStoredProfile(page, { mistakes: [mistake] });
      await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForSelector(macField, { timeout: 15_000 });
      await setComposerPrompt(page, draft);
      await goTo(page, "#/review", ".mistake-card");
      await clickByText(page, ".mistake-card button", "Work through with tutor");
      await page.waitForSelector(".ai-tutor__prefill-confirm", { timeout: 10_000 });
      release();
      if (moves) {
        await openedOnLite(page, label);
        await page.waitForFunction((selector) => document.activeElement === document.querySelector(selector), { timeout: 5_000 }, liteField).catch(() => assert.fail(`${label}: the question box did not get the focus`));
        assert.equal((await boxOf(page, liteField)).value, `${draft}\n\n${prepared}`, `${label} did not reach On-device Lite's box together`);
      } else {
        await stayedOnMac(page, label);
        assert.equal((await boxOf(page, macField)).value, draft, `${label}: the draft was lost`);
        assert.ok(await page.$(".ai-tutor__prefill-confirm"), `${label}: the waiting question was lost`);
        assert.equal(await storedEngine(page), null);
      }
    });
  }

  // Two mistakes opened one after the other: the first moves over from the Mac
  // tutor, the second comes to On-device Lite itself. Nobody typed either.
  await scenario("two mistakes one after the other", { configReply: () => hostReply }, async (page) => {
    const second = createMistake({ prompt: "Why does a random forest vote over many trees?", expected: "Averaging lowers the variance of single trees.", response: "Because one tree is slow.", documentId: "notes/part-05-supervised-learning/01-linear-regression.md" });
    await page.goto(`${baseUrl}#/home`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForSelector(".bottom-nav", { timeout: 15_000 });
    await patchStoredProfile(page, { mistakes: [mistake, second] });
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
    for (const item of [mistake, second]) {
      await goTo(page, "#/review", ".mistake-card");
      await page.$$eval(".mistake-card", (cards, prompt) => [...cards.find((card) => card.textContent.includes(prompt)).querySelectorAll("button")].find((button) => button.textContent.includes("Work through with tutor")).click(), item.prompt);
      await openedOnLite(page, "a mistake");
      const question = mistakeTutorRequest(item).prompt;
      await page.waitForFunction((selector, expected) => document.querySelector(selector).value.includes(expected), { timeout: 5_000 }, liteField, question).catch(() => assert.fail("a mistake did not reach the question box"));
      assert.equal((await boxOf(page, liteField)).value, question, "two mistakes nobody edited piled up");
      assert.equal(await liteMode(page), "Socratic");
    }
  });

  // On-device Lite's box holds 1,800 characters.
  for (const [characters, moves] of [[1_800, true], [1_801, false]]) {
    const label = `a question of ${characters} characters`;
    const question = "Why does backpropagation need one pass? ".repeat(60).slice(0, characters - 1).concat("?");
    const { release, configReply } = heldReply();
    await scenario(label, { configReply }, async (page) => {
      await page.goto(`${baseUrl}#/ai`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForSelector(macField, { timeout: 15_000 });
      await setComposerPrompt(page, question);
      release();
      if (moves) {
        await openedOnLite(page, label);
        assert.equal((await boxOf(page, liteField)).value, question, `${label} did not arrive whole`);
      } else {
        await stayedOnMac(page, label);
        assert.equal((await boxOf(page, macField)).value, question, `${label} was cut`);
        await goTo(page, "#/home", ".bottom-nav");
        await page.waitForSelector(".ai-learning-studio", { hidden: true, timeout: 10_000 });
        await goTo(page, "#/ai", ".ai-tutor__setup-card");
        assert.equal((await boxOf(page, macField)).value, question, `${label} was gone after leaving and coming back`);
      }
    });
  }

  // A browser that refuses to store anything.
  await scenario("refused storage", { configReply: () => hostReply }, async (page) => {
    await page.evaluateOnNewDocument(() => {
      for (const method of ["getItem", "setItem", "removeItem"]) Storage.prototype[method] = () => { throw new DOMException("The operation is insecure.", "SecurityError"); };
    });
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await openedOnLite(page, "refused storage");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    assert.deepEqual((await opening(page)).engines, ["mac-local", "phone-local"], "refused storage: the tutor did not switch exactly once");
    await goTo(page, "#/home", ".bottom-nav");
    await page.waitForSelector(".ai-learning-studio", { hidden: true, timeout: 10_000 });
    await page.evaluate(() => { window.lumenOpening.engines = []; });
    await goTo(page, "#/ai", liteField);
    assert.deepEqual((await opening(page)).engines, ["phone-local"], "refused storage: coming back flipped the engine");
  });
};

// Chat window fit (#93): the Mac tutor's conversation, question box and
// dock against the viewport, the top bar and the bottom navigation, in
// every state the audit of 2026-09-28 measured. Failures are collected so
// one run names every defect. LUMEN_AI_UI_CASES=chat-fit runs only these.
const chatFitHistory = (pairs) => Array.from({ length: pairs }, (_, index) => {
  const asked = Date.now() - (pairs - index) * 60_000;
  const createdAt = new Date(asked).toISOString();
  const answer = `## Answer ${index + 1}\n\n${Array.from({ length: 6 }, (_, paragraph) => `Paragraph ${paragraph + 1} of answer ${index + 1}: a final holdout stays honest only while no development choice can adapt to it; each extra look lets later choices fit its noise. [S1]`).join("\n\n")}`;
  return [
    { id: `fit-q${index}`, role: "user", content: `Question ${index + 1}: why does repeated holdout inspection leak information?`, mode: "explain", createdAt, requestId: null, data: null, citationSources: [], webSources: [], responseProfile: "balanced" },
    { id: `fit-a${index}`, role: "assistant", content: answer, mode: "explain", createdAt: new Date(asked + 1_000).toISOString(), requestId: `fit-${index}`, data: null, citationSources: [], webSources: [], responseProfile: "balanced", durationMs: 1_000 },
  ];
}).flat();

// Geometry of the tutor, read in the page.
const chatFitGeometry = () => {
  const box = (node) => {
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    return { top: Math.round(rect.top), bottom: Math.round(rect.bottom), left: Math.round(rect.left), right: Math.round(rect.right), height: Math.round(rect.height) };
  };
  const nav = document.querySelector(".bottom-nav");
  const navShown = Boolean(nav) && getComputedStyle(nav).display !== "none";
  const conversation = document.querySelector(".ai-tutor__conversation");
  const composer = document.querySelector(".ai-tutor__composer");
  const context = document.querySelector(".ai-tutor__context");
  const field = composer.querySelector("textarea");
  const tabs = document.querySelector(".ai-tutor__mode-tabs");
  return {
    viewport: [innerWidth, innerHeight],
    scrollY: Math.round(scrollY),
    maxScroll: document.documentElement.scrollHeight - innerHeight,
    sideways: document.documentElement.scrollWidth > innerWidth + 1,
    topbar: Math.round(Math.max(0, document.querySelector(".app-topbar")?.getBoundingClientRect().bottom ?? 0)),
    navTop: Math.round(navShown ? nav.getBoundingClientRect().top : innerHeight),
    navHidden: navShown && getComputedStyle(nav).visibility === "hidden",
    conversation: { ...box(conversation), scroller: getComputedStyle(conversation).overflowY !== "visible" && conversation.scrollHeight > conversation.clientHeight + 1, clientHeight: conversation.clientHeight, scrollHeight: conversation.scrollHeight, fromEnd: Math.round(conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight) },
    workspace: box(document.querySelector(".ai-tutor__workspace")),
    context: context ? { ...box(context), scrolls: getComputedStyle(context).overflowY !== "visible", scroller: getComputedStyle(context).overflowY !== "visible" && context.scrollHeight > context.clientHeight + 1 } : null,
    // The chrome's controls, for touch-size checks.
    targets: [...document.querySelectorAll(".ai-engine-picker__options > button, .ai-tutor__mode-tabs button, .ai-tutor__connection .ai-tutor__text-button, .ai-tutor__options-toggle, .ai-tutor__suggest")].filter((node) => node.checkVisibility()).map((node) => [node.textContent.trim().slice(0, 16), Math.round(node.getBoundingClientRect().height)]),
    composer: { ...box(composer), position: getComputedStyle(composer).position },
    field: box(field),
    send: box(document.querySelector(".ai-tutor__send")),
    end: box(document.querySelector(".ai-tutor__conversation-end")),
    jump: box(document.querySelector(".ai-tutor__jump")),
    lastStarter: box([...document.querySelectorAll(".ai-tutor__starter")].at(-1)),
    tabs: tabs ? { ...box(tabs), outside: [...tabs.querySelectorAll("button")].filter((button) => { const rect = button.getBoundingClientRect(); return rect.right > tabs.getBoundingClientRect().right + 1 || rect.left < tabs.getBoundingClientRect().left - 1; }).length } : null,
    value: field.value,
    placeholder: field.placeholder,
    heading: document.querySelector("main h1")?.textContent.trim() || "",
  };
};

const selectedCasesOnly = Symbol("only the cases LUMEN_AI_UI_CASES selects");
const auditChatFit = async () => {
  const failures = [];
  const expect = (ok, message, detail) => { if (!ok) failures.push(`${message}: ${JSON.stringify(detail)}`); };
  const settle = (page) => page.evaluate(() => new Promise((resolve) => {
    let frames = 0;
    let last = "";
    const started = performance.now();
    const tick = () => {
      const surface = document.querySelector(".ai-tutor__conversation");
      const key = `${Math.round(scrollY)}:${Math.round(surface?.scrollTop ?? 0)}:${document.documentElement.scrollHeight}`;
      frames = key === last ? frames + 1 : 0;
      last = key;
      if (frames >= 6 || performance.now() - started > 3_000) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));
  const geometry = async (page) => { await settle(page); return page.evaluate(chatFitGeometry); };
  const inView = (g, rect) => Boolean(rect) && rect.top >= g.topbar - 1 && rect.bottom <= Math.min(g.navTop, g.viewport[1]) + 1;
  const minConversation = (g) => Math.min(260, g.viewport[1] * 0.4) - 2;
  const open = async (label, viewport, { pairs = 0, acknowledged = true, largeText = false, textSize = largeText ? "200%" : "", keyboard = false, config = secureConfig } = {}) => {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.setViewport({ deviceScaleFactor: 1, ...viewport });
    attachDiagnostics(page, `chat-fit-${label}`);
    await page.evaluateOnNewDocument((ack, large, fakeKeyboard) => {
      try { if (ack) localStorage.setItem("lumen.ai.local-disclosure-ack.v1", "acknowledged"); } catch { /* consent can still be given in the UI */ }
      // 200% text from the first paint, as a browser text-size setting gives.
      if (large) {
        const enlarge = new MutationObserver(() => {
          if (!document.documentElement) return;
          document.documentElement.style.fontSize = large;
          enlarge.disconnect();
        });
        enlarge.observe(document, { childList: true });
      }
      if (fakeKeyboard) {
        // Headless Chrome has no on-screen keyboard: a stand-in visual
        // viewport whose height the test shrinks as a keyboard would.
        const viewport = new EventTarget();
        window.__lumenKeyboard = 0;
        Object.defineProperties(viewport, {
          height: { get: () => innerHeight - window.__lumenKeyboard },
          width: { get: () => innerWidth },
          offsetTop: { get: () => 0 },
          offsetLeft: { get: () => 0 },
          scale: { get: () => 1 },
        });
        Object.defineProperty(window, "visualViewport", { configurable: true, get: () => viewport });
      }
    }, acknowledged, textSize, keyboard);
    await installSlowStream(page);
    await installAiMocks(page, () => config);
    const settled = config === secureConfig ? ".ai-tutor__connection--ready" : ".ai-tutor__connection:not(.ai-tutor__connection--checking)";
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(settled, { timeout: 10_000 });
    if (pairs) {
      await patchStoredProfile(page, { aiTutorHistory: chatFitHistory(pairs) });
      await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
      await page.waitForSelector(settled, { timeout: 10_000 });
      await page.waitForSelector(".ai-tutor__message--assistant", { timeout: 10_000 });
    }
    return { context, page };
  };
  const send = async (page, prompt, paragraphs = 60) => {
    await page.evaluate((count) => { window.__lumenAuditSlowStream = { paragraphs: count }; }, paragraphs);
    await setComposerPrompt(page, prompt);
    await page.$eval(".ai-tutor__send", (button) => button.click());
    await page.waitForFunction(() => /characters received/.test(document.querySelector(".ai-tutor__stream-actions")?.textContent || ""), { timeout: 8_000 });
  };
  // Stops the answer in progress (well after the double-tap guard).
  const stop = async (page) => {
    await page.$eval(".ai-tutor__send.is-stop", (button) => button.click()).catch(() => {});
    await page.waitForFunction(() => !document.querySelector(".ai-tutor__message--streaming"), { timeout: 10_000 });
  };
  const pause = (page, ms) => page.evaluate((delay) => new Promise((resolve) => setTimeout(resolve, delay)), ms);
  // Following trails each new delta by a frame: the answer is followed when
  // its end comes back just above the dock (undocked, the navigation) or to
  // the end of the conversation's own scroller, while it still streams.
  const stillFollowing = (page) => page.waitForFunction(() => {
    if (!document.querySelector(".ai-tutor__message--streaming") || document.querySelector(".ai-tutor__jump")) return false;
    const surface = document.querySelector(".ai-tutor__conversation");
    if (getComputedStyle(surface).overflowY !== "visible" && surface.scrollHeight > surface.clientHeight + 1) return surface.scrollHeight - surface.scrollTop - surface.clientHeight <= 60;
    const nav = document.querySelector(".bottom-nav");
    const composer = document.querySelector(".ai-tutor__composer");
    const navTop = nav && getComputedStyle(nav).display !== "none" ? nav.getBoundingClientRect().top : innerHeight;
    const edge = getComputedStyle(composer).position === "sticky" ? Math.min(navTop, composer.getBoundingClientRect().top) : navTop;
    const gap = edge - document.querySelector(".ai-tutor__conversation-end").getBoundingClientRect().bottom;
    return gap >= -2 && gap <= 90;
  }, { timeout: 2_000, polling: "raf" }).then(() => true, () => false);
  const toEnd = (page) => page.evaluate(() => {
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
    const surface = document.querySelector(".ai-tutor__conversation");
    surface.scrollTop = surface.scrollHeight;
  });

  // Wide screens (>=981px): one column as tall as the room under the top
  // bar. With five saved answers the page does not scroll, the
  // conversation is the one scroller, opens at its latest turn and is not
  // covered by the composer, the evidence column leaves no dead band, and
  // the mode tabs stay on screen. Where the chrome would leave the
  // conversation less than its minimum (1280x600; 1225x671 and 1024x768
  // have a few pixels to spare, so wider fonts elsewhere may tip them), the
  // page scrolls instead and is then the only scroller, as on phones: the
  // conversation grows with its answers, opens at its latest turn above
  // the sticky composer and is uncovered at the page end. (Changed on
  // purpose after the review of 2026-09-28: this fallback used to keep the
  // conversation a scroller inside the scrolling page.)
  const wideLayout = (name, g, { opened = false, empty = false } = {}) => {
    expect(inView(g, g.field) && inView(g, g.send), `${name}: the question box or Send is off screen`, { field: g.field, send: g.send });
    if (g.maxScroll > 1) {
      expect(!g.conversation.scroller && !g.context?.scroller, `${name}: the page scrolls and so does the conversation or the evidence column`, { maxScroll: g.maxScroll, conversation: g.conversation, context: g.context });
      expect(g.composer.position === "sticky", `${name}: the composer does not stay on screen while the page scrolls`, g.composer);
      if (opened) expect(g.scrollY > 0 && g.end.bottom <= g.composer.top + 1 && g.end.bottom >= g.composer.top - 120, `${name}: the saved conversation did not open at its latest turn above the composer`, { scrollY: g.scrollY, end: g.end, composer: g.composer });
      return;
    }
    expect(g.conversation.clientHeight >= minConversation(g), `${name}: the conversation is a slit`, g.conversation);
    expect(g.workspace.bottom - g.conversation.bottom <= 2, `${name}: a dead band sits under the conversation`, { workspace: g.workspace, conversation: g.conversation });
    expect(!g.context || (g.context.scrolls && g.context.bottom <= g.workspace.bottom + 1), `${name}: the evidence column does not scroll on its own inside the workspace`, g.context);
    expect(g.conversation.bottom <= g.composer.top + 1, `${name}: the composer covers the conversation`, { conversation: g.conversation, composer: g.composer });
    if (opened) expect(g.conversation.scroller && g.conversation.fromEnd <= 2, `${name}: the saved conversation is not its own scroller opened at its latest turn`, g.conversation);
    // An empty conversation's welcome and suggested starts fit its box.
    if (empty) expect(g.conversation.scrollHeight <= g.conversation.clientHeight + 1, `${name}: the welcome or the suggested starts are cut off inside the conversation`, g.conversation);
  };
  const wideEnd = async (name, page) => {
    await toEnd(page);
    const end = await geometry(page);
    if (end.maxScroll > 1) expect(end.end.bottom <= end.composer.top + 1, `${name}: at the page end the conversation is still under the composer`, { end: end.end, composer: end.composer });
    else expect(end.conversation.bottom <= end.composer.top + 1 && end.conversation.top >= end.topbar - 1, `${name}: the conversation is still covered`, { conversation: end.conversation, composer: end.composer, topbar: end.topbar });
  };
  // A long question typed over the latest answer, with real keys: the
  // conversation keeps its end in view (or, where the page scrolls, the page
  // lifts it) and the page does not start scrolling as well as the
  // conversation. In the column the box grows only into what the
  // conversation can spare above its minimum, then scrolls. (Measuring the
  // box once left the column's conversation 120px short of its end after
  // every key from the second line on, and a 10-line draft shrank it to
  // 148px at 1225x671; a draft placed in one go hid both.)
  const typeDraft = async (name, page) => {
    const before = await geometry(page);
    const field = ".ai-tutor__composer textarea";
    const check = async (step) => {
      const g = await geometry(page);
      if (before.maxScroll <= 1) expect(g.maxScroll <= 1 && g.conversation.fromEnd <= 2 && g.end.bottom <= g.conversation.bottom + 1 && g.conversation.bottom <= g.composer.top + 1 && g.conversation.clientHeight >= minConversation(g), `${name} with a long question (${step}): the conversation lost its end or its minimum height, or the page scrolls as well`, { maxScroll: g.maxScroll, conversation: g.conversation, end: g.end, field: g.field, composer: g.composer });
      else expect(!g.conversation.scroller && g.end.bottom <= g.composer.top + 1, `${name} with a long question (${step}): the composer covers the end of the conversation`, { conversation: g.conversation, end: g.end, composer: g.composer });
    };
    await page.$eval(field, (node) => node.focus({ preventScroll: true }));
    await setComposerPrompt(page, Array.from({ length: 10 }, (_, line) => `Line ${line + 1} of a long question about ridge and lasso penalties.`).join("\n"));
    await check("placed in one go");
    await page.keyboard.type(" More.");
    await check("one more key");
    await setComposerPrompt(page, "");
    for (let line = 1; line <= 6; line += 1) {
      await page.keyboard.type(`Line ${line} of a long question.`);
      // Shift+Enter starts a new line with a mouse too (TFEAT-10).
      await page.keyboard.down("Shift");
      await page.keyboard.press("Enter");
      await page.keyboard.up("Shift");
      if (line % 2 === 0) await check(`typed, line ${line}`);
    }
    await page.$eval(field, (node) => node.blur());
    await check("typed, after blur");
    await setComposerPrompt(page, "");
  };
  const wide = [
    ["1280x720", { width: 1280, height: 720 }, true],
    ["1440x900", { width: 1440, height: 900 }, true],
    ["1366x768", { width: 1366, height: 768 }, true],
    ["1180x820", { width: 1180, height: 820, isMobile: true, hasTouch: true }, true],
    ["1225x671", { width: 1225, height: 671 }, false],
    ["1024x768", { width: 1024, height: 768, isMobile: true, hasTouch: true }, false],
    ["1280x600", { width: 1280, height: 600 }, false],
  ];
  for (const [name, viewport, fits] of wide) {
    const { context, page } = await open(name, viewport, { pairs: 5 });
    try {
      const g = await geometry(page);
      if (fits) expect(g.maxScroll <= 1, `${name}: the page scrolls instead of the conversation`, { maxScroll: g.maxScroll, conversation: g.conversation });
      wideLayout(name, g, { opened: true });
      await wideEnd(name, page);
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      expect(g.tabs && g.tabs.outside === 0, `${name}: a mode tab is cut off`, g.tabs);
      expect(!g.sideways && g.heading === "AI learning studio", `${name}: the page scrolls sideways or lost its heading`, { sideways: g.sideways, heading: g.heading });
      // Touch tablets keep full-size targets in the compact chrome.
      if (viewport.hasTouch) expect(g.targets.length >= 6 && g.targets.every(([, height]) => height >= 44), `${name}: a chrome control is smaller than 44px on a touch screen`, g.targets);
      if (["1280x720", "1440x900", "1366x768", "1225x671", "1024x768"].includes(name)) await typeDraft(name, page);
      // A suggested question reads as a placeholder in the Contrast theme,
      // where its grey is close to the text's black.
      if (name === "1280x720") {
        const placeholder = await page.evaluate(() => {
          const previous = document.documentElement.dataset.theme;
          document.documentElement.dataset.theme = "contrast";
          const style = getComputedStyle(document.querySelector(".ai-tutor__composer textarea"), "::placeholder").fontStyle;
          if (previous === undefined) delete document.documentElement.dataset.theme;
          else document.documentElement.dataset.theme = previous;
          return style;
        });
        expect(placeholder === "italic", "1280x720 Contrast theme: the suggested question looks like typed text", placeholder);
      }
      // Taller chrome falls back to scrolling the page rather than
      // squeezing the conversation: Grounding open in the 981-1079px band,
      // the engine notes open.
      if (name === "1024x768") await page.click(".ai-tutor__source-panel-toggle");
      if (name === "1280x720") await page.click(".ai-engine-picker__note summary");
      if (["1024x768", "1280x720"].includes(name)) {
        const state = `${name} ${name === "1024x768" ? "Grounding open" : "engine notes open"}`;
        wideLayout(state, await geometry(page));
        await wideEnd(state, page);
      }
    } finally {
      await context.close();
    }
  }
  // 200% text, a first visit (the local-model permission in the dock) and
  // empty conversations, whose welcome and starts must not be cut off.
  for (const [name, viewport, options] of [
    ["1280x720 at 200% text", { width: 1280, height: 720 }, { pairs: 5, largeText: true }],
    ["1280x720 first visit", { width: 1280, height: 720 }, { acknowledged: false }],
    ["1225x671 empty", { width: 1225, height: 671 }, {}],
    ["1024x768 empty", { width: 1024, height: 768, isMobile: true, hasTouch: true }, {}],
    ["1280x600 empty", { width: 1280, height: 600 }, {}],
  ]) {
    const { context, page } = await open(name, viewport, options);
    try {
      wideLayout(name, await geometry(page), { opened: Boolean(options.pairs), empty: !options.pairs });
      if (options.largeText) await typeDraft(name, page);
      await wideEnd(name, page);
    } finally {
      await context.close();
    }
  }

  // Reading back mid-answer from outside the conversation (a key while
  // Options has focus) stops following, even when the tutor's own follow
  // scroll lands just after the key: that scroll is not the learner coming
  // back to the end. The race is made certain by pressing the key right
  // after the tutor has scrolled to follow, before its scroll event.
  {
    const { context, page } = await open("read-back race", { width: 1280, height: 720 }, { pairs: 5 });
    try {
      await toEnd(page);
      await settle(page);
      await send(page, "Read-back check: stream a long answer.", 200);
      await pause(page, 600);
      const raced = await page.evaluate(() => new Promise((resolve) => {
        const surface = document.querySelector(".ai-tutor__conversation");
        const top = surface.scrollTop;
        const observer = new MutationObserver(() => {
          if (Math.abs(surface.scrollTop - top) < 1) return;
          observer.disconnect();
          document.querySelector(".ai-tutor__options-toggle").focus();
          document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
          resolve(true);
        });
        observer.observe(surface, { childList: true, subtree: true, characterData: true });
        setTimeout(() => { observer.disconnect(); resolve(false); }, 5_000);
      }));
      await pause(page, 900);
      // The window above bounds "stays stopped"; the pill that says so is
      // awaited, not assumed to have rendered within it (#138).
      await page.waitForSelector(".ai-tutor__jump", { timeout: 5_000 }).catch(() => {});
      const g = await page.evaluate(chatFitGeometry);
      expect(raced && g.jump && g.conversation.fromEnd > 60, "1280x720: a key pressed to read back just before the tutor's own follow scroll did not stop following", { raced, jump: g.jump, conversation: g.conversation });
      await stop(page);
    } finally {
      await context.close();
    }
  }

  // Ask AI from the Reader with a saved conversation: the excerpt goes into
  // the docked box, and the conversation still opens at its latest turn (on
  // wide screens, inside its own scroller; on phones, above the dock).
  for (const [name, viewport] of [["1280x720", { width: 1280, height: 720 }], ["393x852", { width: 393, height: 852, isMobile: true, hasTouch: true }]]) {
    const { context, page } = await open(`ask-ai-${name}`, viewport, { pairs: 5 });
    try {
      await page.evaluate(() => { window.location.hash = `#/read/${encodeURIComponent("notes/part-05-supervised-learning/01-linear-regression.md")}`; });
      await page.waitForSelector(".markdown-body p", { timeout: 15_000 });
      await page.$eval(".markdown-body", (article) => {
        const range = document.createRange();
        range.selectNodeContents([...article.querySelectorAll("p")].find((node) => node.textContent.trim().length > 80));
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
      });
      await page.waitForFunction(() => [...document.querySelectorAll(".document-tools button")].some((button) => button.classList.contains("selection-ready") && button.textContent.includes("Ask AI")), { timeout: 5_000 });
      await clickByText(page, ".document-tools button", "Ask AI");
      await page.waitForFunction(() => document.querySelector(".ai-tutor__composer textarea")?.value.includes("Explain this excerpt") && document.querySelector(".ai-tutor__message--assistant"), { timeout: 15_000 });
      await pause(page, 600);
      // The window above bounds "stays at the latest turn"; the focus the
      // check reads is awaited, not assumed to have landed within it (#138).
      await page.waitForFunction(() => document.activeElement === document.querySelector(".ai-tutor__composer textarea"), { timeout: 5_000 }).catch(() => {});
      const g = await geometry(page);
      const focused = await page.evaluate(() => document.activeElement === document.querySelector(".ai-tutor__composer textarea"));
      expect(focused && inView(g, g.field), `Ask AI ${name}: the box with the excerpt is not focused in view`, { focused, field: g.field });
      if (viewport.width >= 981) expect(g.conversation.fromEnd <= 2, `Ask AI ${name}: the saved conversation opened at its oldest turn`, g.conversation);
      else expect(g.end.bottom <= g.composer.top + 1 && g.end.bottom >= g.composer.top - 120, `Ask AI ${name}: the saved conversation did not open at its latest turn above the dock`, { scrollY: g.scrollY, end: g.end, composer: g.composer });
    } finally {
      await context.close();
    }
  }

  // Phones: the page is the one scroller. The dock sits on the measured
  // navigation (larger text makes it taller), the box starts empty with the
  // mode's suggestion as its placeholder, the welcome is not under the dock,
  // a saved conversation opens at its latest turn above the dock, and at the
  // page end the dock stays where it docks.
  const phones = [
    ["393x852", { width: 393, height: 852 }, {}],
    ["375x667", { width: 375, height: 667 }, {}],
    ["320x568", { width: 320, height: 568 }, {}],
    ["393x852 at 200% text", { width: 393, height: 852 }, { largeText: true }],
    ["320x568 at 200% text", { width: 320, height: 568 }, { largeText: true }],
    ["393x852 first visit", { width: 393, height: 852 }, { acknowledged: false }],
    ["820x1180", { width: 820, height: 1180 }, {}],
  ];
  for (const [name, size, options] of phones) {
    const { context, page } = await open(name, { ...size, isMobile: true, hasTouch: true }, options);
    try {
      const g = await geometry(page);
      expect(g.composer.position === "sticky" && g.composer.bottom <= g.navTop, `${name}: the docked composer overlaps the navigation`, { composer: g.composer, navTop: g.navTop });
      expect(inView(g, g.field) && inView(g, g.send), `${name}: the question box or Send is off screen`, { field: g.field, send: g.send });
      expect(g.value === "" && g.placeholder.startsWith("Explain the key ideas"), `${name}: the box did not start empty with the mode's suggestion as its placeholder`, { value: g.value, placeholder: g.placeholder });
      expect(!g.conversation.scroller && !g.sideways, `${name}: a nested or sideways scroller`, { conversation: g.conversation, sideways: g.sideways });
      if (name === "393x852") {
        expect(g.composer.height <= 124, `${name}: the empty dock is taller than one line`, g.composer);
        // The chrome above leaves the starts a few pixels to spare here,
        // so a wider font may push the last one's bottom edge under the dock.
        expect(g.lastStarter && g.lastStarter.bottom <= g.composer.top + 40, `${name}: the suggested starts sit behind the dock`, { lastStarter: g.lastStarter, composer: g.composer });
      }
      if (name === "393x852 first visit") expect(g.composer.height <= 190, `${name}: the first-visit dock is too tall`, g.composer);
      // At 200% text "Use suggestion" shrinks to its icon beside Options
      // rather than taking a row of its own (main's dock was 115px here).
      if (options.largeText) expect(g.composer.height <= 124, `${name}: the empty dock is taller than one row of controls`, g.composer);
      await patchStoredProfile(page, { aiTutorHistory: chatFitHistory(5) });
      await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
      await page.waitForSelector(".ai-tutor__message--assistant", { timeout: 10_000 });
      const saved = await geometry(page);
      expect(saved.scrollY > 0 && saved.end.bottom <= saved.composer.top + 1 && saved.end.bottom >= saved.composer.top - 120, `${name}: the saved conversation did not open at its latest turn above the dock`, { scrollY: saved.scrollY, end: saved.end, composer: saved.composer });
      await toEnd(page);
      const end = await geometry(page);
      expect(end.end.bottom <= end.composer.top + 1, `${name}: at the page end the conversation is under the dock`, { end: end.end, composer: end.composer });
      expect(end.composer.bottom <= end.navTop && end.navTop - end.composer.bottom <= 10, `${name}: at the page end the dock rose off the navigation or sank under it`, { composer: end.composer, navTop: end.navTop });
    } finally {
      await context.close();
    }
  }

  // Landscape phones (<=480px tall): the composer is not docked, so "Jump to
  // latest" floats in view just above the navigation, and following keeps
  // the newest lines above the navigation, not behind it.
  {
    const { context, page } = await open("852x393", { width: 852, height: 393, isMobile: true, hasTouch: true }, { pairs: 5 });
    try {
      const g = await geometry(page);
      expect(g.scrollY > 0 && g.end.bottom <= g.navTop + 1 && g.end.bottom >= g.topbar, "852x393: the saved conversation did not open at its latest turn above the navigation", { scrollY: g.scrollY, end: g.end, navTop: g.navTop });
      await toEnd(page);
      await send(page, "Landscape check: stream a long answer.", 200);
      await pause(page, 1_200);
      if (!(await stillFollowing(page))) {
        const following = await page.evaluate(chatFitGeometry);
        expect(false, "852x393: following hid the newest lines behind the navigation", { end: following.end, navTop: following.navTop, jump: following.jump });
      }
      await page.evaluate(() => {
        window.dispatchEvent(new WheelEvent("wheel", { deltaY: -600 }));
        window.scrollBy({ top: -600, behavior: "instant" });
      });
      await page.waitForSelector(".ai-tutor__jump", { timeout: 3_000 }).catch(() => {});
      const back = await page.evaluate(chatFitGeometry);
      expect(back.jump && back.jump.top >= back.topbar - 1 && back.jump.bottom <= back.navTop + 1, "852x393: Jump to latest is off screen", { jump: back.jump, topbar: back.topbar, navTop: back.navTop });
      await stop(page);
      await toEnd(page);
      const end = await geometry(page);
      expect(end.composer.bottom <= end.navTop && inView(end, end.field), "852x393: at the page end the composer is under the navigation", { composer: end.composer, navTop: end.navTop });
    } finally {
      await context.close();
    }
  }

  // Following on Send, repeated: scroll anchoring must not move the page or
  // the conversation when a new turn is added at the end, which read as the
  // learner scrolling back and left the answer streaming off screen.
  // Each run is a fresh visit, where the race showed most.
  for (const [name, viewport] of [["393x852", { width: 393, height: 852, isMobile: true, hasTouch: true }], ["1280x720", { width: 1280, height: 720 }]]) {
    for (let run = 1; run <= 3; run += 1) {
      const { context, page } = await open(`follow-${name}-${run}`, viewport, { pairs: 5 });
      try {
        // The race is timing-dependent, so the property that removes it is
        // checked too: no scroll anchoring on the page or the conversation.
        if (run === 1) {
          const anchoring = await page.evaluate(() => [".ai-page", ".ai-tutor__conversation"].map((selector) => getComputedStyle(document.querySelector(selector)).overflowAnchor));
          expect(anchoring.every((value) => value === "none"), `${name}: scroll anchoring can still move the tutor while it follows`, anchoring);
        }
        await toEnd(page);
        await settle(page);
        await send(page, `Follow check ${run}: stream a long answer.`, 200);
        await pause(page, 1_200);
        if (!(await stillFollowing(page))) {
          const g = await page.evaluate(chatFitGeometry);
          expect(false, `${name} run ${run}: the answer was not followed after Send`, { conversation: g.conversation, end: g.end, composer: g.composer, jump: g.jump, scrollY: g.scrollY });
        } else if (viewport.width >= 981) {
          // Home, pressed while Options has focus, reads back: following stops.
          await page.focus(".ai-tutor__options-toggle");
          await page.keyboard.press("Home");
          await pause(page, 700);
          await page.waitForSelector(".ai-tutor__jump", { timeout: 5_000 }).catch(() => {});
          const g = await page.evaluate(chatFitGeometry);
          expect(g.jump && g.conversation.fromEnd > 60, `${name} run ${run}: Home pressed from Options did not stop following`, { jump: g.jump, conversation: g.conversation });
        }
        await stop(page);
      } finally {
        await context.close();
      }
    }
  }

  // A server that asks for pairing keeps its form in view: the saved
  // conversation does not open at its latest turn over it.
  {
    const pairingConfig = { ...secureConfig, auth: { mode: "pairing", pairEndpoint: "/api/auth/pair", required: true, sessionActive: false } };
    const { context, page } = await open("pairing", { width: 393, height: 852, isMobile: true, hasTouch: true }, { pairs: 5, config: pairingConfig });
    try {
      await settle(page);
      const pairing = await page.evaluate(() => ({ scrollY: Math.round(scrollY), input: Math.round(document.querySelector(".ai-tutor__pairing input")?.getBoundingClientRect().top ?? -1) }));
      expect(pairing.input >= 0 && pairing.input < 852 - 100, "a saved conversation opened over the pairing form", pairing);
    } finally {
      await context.close();
    }
  }

  // The on-screen keyboard (a stand-in visual viewport): while the question
  // box has focus the dock rises above the keyboard and the navigation
  // hides; both come back on blur.
  {
    const { context, page } = await open("keyboard", { width: 393, height: 852, isMobile: true, hasTouch: true }, { keyboard: true });
    try {
      await page.$eval(".ai-tutor__composer textarea", (field) => field.focus());
      await page.evaluate(() => { window.__lumenKeyboard = 320; window.visualViewport.dispatchEvent(new Event("resize")); });
      const typing = await geometry(page);
      expect(typing.navHidden && Math.abs(typing.composer.bottom - (852 - 320 - 8)) <= 2, "the dock did not rise above the keyboard or the navigation stayed", { composer: typing.composer, navHidden: typing.navHidden });
      await page.$eval(".ai-tutor__composer textarea", (field) => field.blur());
      await page.evaluate(() => { window.__lumenKeyboard = 0; window.visualViewport.dispatchEvent(new Event("resize")); });
      const done = await geometry(page);
      expect(!done.navHidden && done.composer.bottom <= done.navTop && done.navTop - done.composer.bottom <= 10, "the dock or the navigation did not come back after typing", { composer: done.composer, navTop: done.navTop, navHidden: done.navHidden });
    } finally {
      await context.close();
    }
  }

  // Narrow windows with large text, with touch and with a mouse, in every
  // theme: nothing in the tutor's card runs past its edge, which clips. The
  // Grounding toggle's unwrapped width once set the card's one column to
  // 313px at 320px with 200% text, 27px wider than the card, so the
  // suggested starts lost their right border and padding.
  for (const [width, height, textSize] of [[320, 568, "200%"], [320, 568, "150%"], [400, 800, "200%"]]) {
    for (const touch of [true, false]) {
      const name = `${width}x${height} at ${textSize} text with ${touch ? "touch" : "a mouse"}`;
      const { context, page } = await open(`narrow-${width}-${textSize}-${touch ? "touch" : "mouse"}`, { width, height, isMobile: touch, hasTouch: touch }, { textSize });
      try {
        await page.waitForSelector(".ai-tutor__starter", { timeout: 10_000 });
        const themes = {};
        for (const theme of ["paper", "dark", "contrast"]) {
          // Contrast widens button borders, which transition: measure the
          // settled layout, not a frame of the switch (#138).
          await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
          const themed = await waitForTheme(page, theme);
          if (!themed.ok) throw new Error(`the ${theme} theme had not settled: ${themed.reason}`);
          themes[theme] = await page.evaluate(() => {
            const card = document.querySelector(".ai-tutor");
            // Whatever a scroller or a clipping box inside the card holds is
            // that box's to show; visually hidden text is clipped on purpose.
            const clippedInside = (node) => {
              for (let box = node; box && box !== card; box = box.parentElement) {
                const style = getComputedStyle(box);
                if (style.clipPath !== "none" || style.clip !== "auto" || (box !== node && style.overflowX !== "visible")) return true;
              }
              return false;
            };
            const edge = card.getBoundingClientRect();
            const style = getComputedStyle(card);
            const left = edge.left + Number.parseFloat(style.borderLeftWidth);
            const right = edge.right - Number.parseFloat(style.borderRightWidth);
            const past = [...card.querySelectorAll("*")].filter((node) => {
              const rect = node.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0 && (rect.right > right + 0.5 || rect.left < left - 0.5) && node.checkVisibility() && !clippedInside(node);
            });
            return {
              pointer: matchMedia("(pointer: fine)").matches ? "fine" : "coarse",
              sideways: document.documentElement.scrollWidth - innerWidth,
              past: past.filter((node) => !past.includes(node.parentElement)).map((node) => `${node.tagName.toLowerCase()}.${(node.getAttribute("class") || "").split(" ")[0]} ${Math.round(node.getBoundingClientRect().left)}–${Math.round(node.getBoundingClientRect().right)}px`),
              card: `${Math.round(left)}–${Math.round(right)}px`,
            };
          });
        }
        for (const [theme, state] of Object.entries(themes)) {
          expect(state.pointer === (touch ? "coarse" : "fine"), `${name} (${theme}): the page did not get the pointer it was meant to test`, state.pointer);
          expect(!state.past.length && state.sideways <= 1, `${name} (${theme}): the tutor's card clips what it holds or the page scrolls sideways`, state);
        }
      } catch (error) {
        failures.push(`${name}: ${error.message.split("\n")[0]}`);
      } finally {
        await context.close();
      }
    }
  }

  assert.deepEqual(failures, [], `chat window fit (#93):\n${failures.join("\n")}`);
};

try {
  browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    userDataDir: profileDirectory,
    // Headless Chrome on Linux reports no mouse (hover: none, pointer: none)
    // while macOS reports one. Give desktop pages an explicit fine, hovering
    // pointer so the keyboard-send checks behave the same on every OS; phone
    // viewports still emulate touch, which overrides this.
    args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check", "--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2"],
  });

  if (!["library-unavailable", "no-server"].includes(process.env.LUMEN_AI_UI_CASES)) await auditChatFit();
  if (process.env.LUMEN_AI_UI_CASES === "chat-fit") {
    assert.deepEqual(runtimeErrors, [], `runtime errors: ${runtimeErrors.join(" | ")}`);
    console.log("AI UI audit passed the chat window fit checks (LUMEN_AI_UI_CASES=chat-fit).");
    throw selectedCasesOnly;
  }
  if (process.env.LUMEN_AI_UI_CASES !== "library-unavailable") {
    await auditOpensOnLite();
    await auditNoServer();
  }
  if (process.env.LUMEN_AI_UI_CASES === "no-server") {
    assert.deepEqual(runtimeErrors, [], `runtime errors: ${runtimeErrors.join(" | ")}`);
    console.log("AI UI audit passed the checks for a host without an AI server (LUMEN_AI_UI_CASES=no-server).");
    throw selectedCasesOnly;
  }
  await auditLibraryUnavailable();
  if (process.env.LUMEN_AI_UI_CASES === "library-unavailable") {
    assert.deepEqual(runtimeErrors, [], `runtime errors: ${runtimeErrors.join(" | ")}`);
    console.log("AI UI audit passed the library-unavailable check (LUMEN_AI_UI_CASES=library-unavailable).");
    throw selectedCasesOnly;
  }

  const ready = await newAuditPage("ready", () => secureConfig);
  const { page, calls } = ready;
  page.on("dialog", (dialog) => dialog.accept());
  await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
  assert.equal(await page.evaluate(() => window.isSecureContext), true, "loopback audit origin was not treated as a secure context");
  assert.match(await page.$eval(".ai-tutor__connection--ready", (node) => node.textContent), /local Ollama model ready/i);
  assert.equal(calls.config.length, 1, "AI configuration was not checked exactly once on initial mount");
  assert.equal(new URL(calls.config[0].url).origin, new URL(baseUrl).origin, "configuration request was not same-origin");
  await page.waitForSelector(".ai-tutor__source.is-selected", { timeout: 10_000 });
  // Until acknowledged, the local-model disclosure is in the composer
  // itself, never only inside the options sheet.
  assert.equal(await page.$eval(".ai-tutor__composer .ai-tutor__consent-card", (node) => node.getBoundingClientRect().height > 0), true, "the unacknowledged disclosure was not shown in the composer");
  // The checkbox above the question is the visible reason; the repeated
  // sentence is not drawn in the dock but still names why Send is off.
  assert.deepEqual(await page.$eval(".ai-tutor__disabled-reason", (node) => ({
    text: /acknowledge the local-model disclosure/.test(node.textContent),
    drawn: node.getBoundingClientRect().height > 1,
    linked: document.querySelector(".ai-tutor__send").getAttribute("aria-describedby").split(" ").includes(node.id),
  })), { text: true, drawn: false, linked: true }, "the disclosure reason was lost, drawn twice or unlinked from Send");
  const optionsFocus = await page.evaluate(() => {
    const opener = document.querySelector(".ai-tutor__options-toggle");
    opener.focus();
    opener.click();
    return { expanded: opener.getAttribute("aria-haspopup") };
  });
  assert.equal(optionsFocus.expanded, "dialog", "the Options button does not announce its dialog");
  await page.waitForSelector(".tutor-sheet[role='dialog'][aria-modal='true']", { timeout: 5_000 });
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("tutor-sheet")), true, "opening Options did not move focus into the sheet");
  assert.equal(
    await page.$eval('.ai-tutor__response-profiles input[value="deep"]', (input) => input.disabled),
    false,
    "Deep profile was unavailable although the model attests thinking support",
  );
  assert.equal(await page.$(".ai-tutor__privacy-body"), null, "request details should be collapsed by default");
  await page.click(".ai-tutor__privacy-toggle");
  const disclosure = await page.$eval(".ai-tutor__privacy-body", (node) => node.textContent.replace(/\s+/g, " "));
  assert.match(disclosure, /local Ollama model running on the Lumen server/i);
  assert.match(disclosure, /no paid remote-model API/i);
  assert.match(disclosure, /saves up to 50 normalized tutor messages and web-source links locally/i);
  assert.match(disclosure, /includes them in exported backups/i);
  assert.match(disclosure, /Use “New topic” in the tutor header to clear it/i);
  assert.match(disclosure, /no paid-provider key is accepted or exposed/i);

  // Web egress is available only after the complete-library sufficiency
  // check. Moving to any narrower source scope must clear and disable it.
  await page.locator(".ai-tutor__web-search input").click();
  // The sheet keeps Tab inside, closes with Escape and returns focus to the
  // Options button; the armed permission stays visible on the composer.
  for (let step = 0; step < 14; step += 1) await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest(".tutor-sheet"))), true, "Tab escaped the options sheet");
  // The app's "?" shortcut sheet must not open underneath and take focus.
  await page.$eval(".tutor-sheet__done", (button) => button.focus());
  await page.keyboard.type("?");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(await page.evaluate(() => ({ shortcuts: Boolean(document.querySelector(".shortcuts-dialog")), inSheet: Boolean(document.activeElement?.closest(".tutor-sheet")) })), { shortcuts: false, inSheet: true }, "“?” opened the shortcut sheet under the options sheet");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".tutor-sheet", { hidden: true, timeout: 5_000 });
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("ai-tutor__options-toggle")), true, "closing the options sheet did not return focus to Options");
  assert.match(await page.$eval(".ai-tutor__composer .ai-tutor__web-status.is-armed", (node) => node.textContent), /armed for this request/i, "the armed web permission was not visible on the composer");
  await page.click(".ai-tutor__source-panel-toggle");
  await clickByText(page, ".ai-tutor__source-modes button", "No library");
  await withOptions(page, async () => {
    assert.equal(await page.$eval(".ai-tutor__web-search input", (input) => input.checked), false, "leaving Library first did not clear web fallback");
    assert.equal(await page.$eval(".ai-tutor__web-search input", (input) => input.disabled), true, "web fallback remained enabled without whole-library retrieval");
  });
  assert.equal(await page.$(".ai-tutor__composer .ai-tutor__web-status.is-armed"), null, "a withdrawn web permission still showed as armed");
  await clickByText(page, ".ai-tutor__source-modes button", "Library first");
  await withOptions(page, async () => {
    assert.equal(await page.$eval(".ai-tutor__web-search input", (input) => input.disabled), false, "Library first did not restore the eligible web-fallback control");
    const undersizedSheetControls = await page.$$eval(".tutor-sheet button, .tutor-sheet select", (nodes) => nodes
      .map((node) => ({ name: (node.getAttribute("aria-label") || node.textContent || node.tagName).trim().slice(0, 40), height: Math.round(node.getBoundingClientRect().height) }))
      .filter((control) => control.height > 0 && control.height < 44));
    assert.deepEqual(undersizedSheetControls, [], `undersized options-sheet controls on a phone: ${JSON.stringify(undersizedSheetControls)}`);
    await assertThemedSelects(page, "Mac tutor options sheet");
  });
  // Phone targets (TC-21): every tutor control on this 393px phone is at
  // least 44px tall, the source filter included. Inline citations extend
  // their hit area with a pseudo-element instead.
  await clickByText(page, ".ai-tutor__source-modes button", "Choose sources");
  const undersizedTutorControls = await page.$$eval(".ai-tutor button, .ai-tutor select, .ai-tutor textarea, .ai-tutor__source-tools > label", (nodes) => nodes
    .filter((node) => !node.classList.contains("ai-tutor__citation") && !node.closest(".visually-hidden"))
    .map((node) => ({ name: (node.getAttribute("aria-label") || node.textContent || node.tagName).trim().slice(0, 40), height: Math.round(node.getBoundingClientRect().height) }))
    .filter((control) => control.height > 0 && control.height < 44));
  assert.deepEqual(undersizedTutorControls, [], `undersized Mac tutor controls on a phone: ${JSON.stringify(undersizedTutorControls)}`);
  await assertThemedSelects(page, "Mac tutor");
  await clickByText(page, ".ai-tutor__source-modes button", "Library first");

  const sendSelector = ".ai-tutor__send";
  await page.$eval(".ai-tutor__composer textarea", (field) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(field, "How does Double DQN reduce overestimation bias, and what is the latest implementation guidance?");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await withOptions(page, async () => {
    assert.equal(await page.$eval(".ai-tutor__web-search input", (input) => input.checked), false, "web search was not off by default");
  });
  assert.equal(await page.$eval(sendSelector, (button) => button.disabled), true, "send was enabled before explicit consent");
  await page.click(".ai-tutor__consent input");
  assert.equal(await page.$eval(sendSelector, (button) => button.disabled), false, "one-time local disclosure acknowledgement did not enable a valid grounded request");
  await withOptions(page, () => page.locator(".ai-tutor__web-search input").click());
  assert.equal(await page.$eval(sendSelector, (button) => button.disabled), false, "the web-fallback checkbox did not act as its own one-request authorization");
  assert.match(await page.$eval(".ai-tutor__web-status.is-armed", (node) => node.textContent), /armed for this request/i);
  await page.$eval(sendSelector, (button) => button.click());
  await page.waitForSelector(".ai-tutor__message--assistant .ai-tutor__citation", { timeout: 10_000 });
  await clickByText(page, ".ai-tutor__message--assistant .ai-tutor__message-actions button", "Sources");
  await page.waitForSelector(".ai-tutor__web-sources a", { timeout: 10_000 });
  assert.equal(calls.respond.length, 1, "plain tutor request was not sent exactly once");
  const plainRequest = calls.respond[0];
  assert.equal(plainRequest.method, "POST");
  assert.equal(new URL(plainRequest.url).origin, new URL(baseUrl).origin, "AI response request was not same-origin");
  assert.equal(plainRequest.headers.authorization, undefined, "browser request exposed an Authorization header");
  assert.equal(plainRequest.body.contract, AI_REQUEST_CONTRACT_ID, "canonical request did not declare the compiled request contract");
  assert.equal(plainRequest.body.task, "explain");
  assert.equal(plainRequest.body.responseFormat, "markdown", "plain response did not send the canonical server-normalized format field");
  assert.equal(plainRequest.body.conversationSummary, "", "plain response did not send the canonical server-normalized summary field");
  assert.equal(plainRequest.body.webSearch, true, "explicit web-search consent was not sent for this request");
  assert.ok(Buffer.byteLength(JSON.stringify(plainRequest.body), "utf8") <= secureConfig.responseProfiles.maxRequestUtf8Bytes.balanced, "submitted plain request exceeded the active-profile payload budget");
  assert.ok(plainRequest.body.context.length <= 12_000, "default Explain request exceeded its retrieved context working set");
  assert.equal(plainRequest.body.responseProfile, "balanced", "default response profile was not balanced");
  assert.equal(plainRequest.body.maxOutputTokens, 3_000, "balanced response did not use the advertised output allowance");
  assert.match(plainRequest.body.context, /^\[S\d+\]/, "whole-library retrieval did not attach a stably labelled passage from an unopened lesson");
  assert.match(plainRequest.body.prompt, /cite every source-grounded claim/i);
  assert.equal(Array.isArray(plainRequest.body.history), true);
  assert.equal(plainRequest.body.history.length, 0, "first request unexpectedly sent conversation history");
  assert.equal(await page.$eval(".ai-tutor__web-sources a", (anchor) => anchor.href), "https://pytorch.org/blog/releases/", "sanitized web evidence link did not render");
  assert.equal(await page.$eval("a.ai-tutor__citation", (anchor) => anchor.href), "https://pytorch.org/blog/releases/", "[W#] inline citation did not resolve to its distinct web source");
  assert.equal((await page.$$(".ai-tutor__response-text table")).length, 1, "GFM table did not render");
  assert.equal((await page.$$(".ai-tutor__response-text .katex")).length > 0, true, "LaTeX did not render through KaTeX");
  assert.equal((await page.$$(".ai-tutor__response-text .code-shell")).length, 1, "fenced code block did not render");
  // Answer headings sit below the tutor h2 and the per-message h3: a model
  // "##" renders as h4 and keeps its visual size through a class.
  assert.deepEqual(await page.$$eval(".ai-tutor__response-text .ai-tutor__md-h2", (nodes) => nodes.map((node) => node.tagName)), ["H4"], "Markdown heading did not render below the message heading");
  assert.equal((await page.$$(".ai-tutor__response-text :is(h1, h2, h3)")).length, 0, "an answer heading escaped the tutor's heading hierarchy");
  await page.waitForSelector('.ai-tutor__message--assistant .diagram-shell[data-diagram-status="rendered"] svg', { timeout: 15_000 }).catch(async (error) => {
    const diagnostic = await page.$eval(".ai-tutor__message--assistant .diagram-shell", (node) => node.closest(".ai-tutor__response-text")?.outerHTML || node.outerHTML).catch(() => "<diagram shell missing>");
    error.message += `\nDiagram DOM: ${diagnostic.slice(0, 2_000)}\nRuntime errors: ${runtimeErrors.join(" | ") || "none"}`;
    throw error;
  });
  assert.equal(await page.$('.ai-tutor__message--assistant .diagram-diagnostic'), null, "valid tutor Mermaid displayed a failure diagnostic");
  await waitForStoredHistory(page, "nonempty");
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.waitForSelector('.ai-tutor__message--assistant .mermaid[data-diagram-status="rendered"] svg');
  const originalDiagramId = await page.$eval(".ai-tutor__message--assistant .mermaid svg", (node) => node.id);
  const originalDiagramTheme = await page.evaluate(() => document.documentElement.dataset.theme);
  const nextDiagramTheme = await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme === "dark" ? "paper" : "dark");
  await page.click('[aria-label="Open settings"]');
  await page.waitForSelector(".settings-drawer .settings-page");
  assert.equal(await page.$eval(".ai-tutor__message--assistant .mermaid svg", (node) => node.id), originalDiagramId, "opening a dialog unnecessarily cleared the AI diagram");
  await clickByText(page, ".theme-choices button", nextDiagramTheme === "dark" ? "Night" : "Paper");
  await page.waitForFunction((theme) => document.documentElement.dataset.theme === theme, {}, nextDiagramTheme);
  await page.$eval(".settings-close", (button) => button.click());
  // A settings update may replace the response subtree; a per-node counter
  // then restarts at one. The SVG identity proves a new render either way.
  await page.waitForFunction((before) => {
    const svg = document.querySelector('.ai-tutor__message--assistant .mermaid[data-diagram-status="rendered"] svg');
    return svg && svg.id !== before;
  }, { timeout: 15_000 }, originalDiagramId);
  assert.match(await page.$eval(".ai-tutor__message--assistant .mermaid svg", (node) => node.textContent), /Development decisions/iu, "theme rerender used SVG text instead of the preserved Mermaid definition");
  assert.equal(await page.$('.ai-tutor__message--assistant .diagram-diagnostic'), null, "theme change corrupted a valid tutor diagram");
  await page.click('[aria-label="Open settings"]');
  await clickByText(page, ".theme-choices button", { system: "System", paper: "Paper", dark: "Night", contrast: "Contrast" }[originalDiagramTheme]);
  await page.$eval(".settings-close", (button) => button.click());
  assert.match(await page.$eval(".ai-tutor__message--assistant .ai-tutor__web-status.is-used", (node) => node.textContent), /evidence used/i, "completed current-web request did not visibly report that web evidence was used");
  await clickByText(page, ".ai-tutor__message--assistant .ai-tutor__message-actions button", "Approach");
  assert.match(await page.$eval(".ai-tutor__approach", (node) => node.textContent.replace(/\s+/g, " ")), /Library retrieval attached [1-9]/i, "whole-library retrieval trace was not visible in the Approach panel");
  assert.equal((await page.$$(".ai-tutor__consent input")).length, 0, "remembered local disclosure unexpectedly asked for every request");
  await withOptions(page, async () => {
    assert.equal(await page.$eval(".ai-tutor__web-search input", (input) => input.checked), false, "one-request web authorization was not consumed");
  });
  assert.equal(await page.$eval(sendSelector, (button) => button.disabled), true, "send stayed enabled after the completed prompt was cleared");
  await waitForStoredHistory(page, "nonempty");

  // Answer-to-note: a completed prose response can be saved as a labeled
  // AI-origin notebook clipping with durable provenance (AI-001).
  await clickByText(page, ".ai-tutor__message--assistant .ai-tutor__message-actions button", "Save to notes");
  await page.waitForFunction(() => new Promise((resolve) => {
    const request = indexedDB.open("lumen-ai-notes", 1);
    request.onerror = () => resolve(false);
    request.onsuccess = () => {
      const get = request.result.transaction("study-data", "readonly").objectStore("study-data").get("profile");
      get.onerror = () => resolve(false);
      get.onsuccess = () => resolve((get.result?.clippings || []).some((clip) => clip.origin === "ai-tutor"));
    };
  }), { timeout: 8_000 });
  const profileWithNote = await readProfile(page);
  const savedNote = profileWithNote.clippings.find((clip) => clip.origin === "ai-tutor");
  assert.ok(savedNote, "saved AI answer did not become an ai-tutor clipping");
  assert.match(savedNote.title, /^AI /, "saved AI note lost its mode-labelled title");
  assert.match(savedNote.note, /AI-generated draft/i, "saved AI note is not labeled as a generated draft");
  assert.doesNotMatch(savedNote.text, /\[W\d+\](?!\()/, "web citations were not materialized into durable links");
  assert.equal(profileWithNote.clippings.filter((clip) => clip.origin === "ai-tutor").length, 1, "one save action must create exactly one clipping");
  // Saved stays focusable (aria-disabled) so keyboard focus is not dropped;
  // activating it again must not create a second clipping.
  assert.equal(
    await page.$eval(".ai-tutor__message--assistant .ai-tutor__message-actions", (node) => [...node.querySelectorAll("button")].find((button) => /saved to notes/i.test(button.textContent))?.getAttribute("aria-disabled")),
    "true",
    "the save action did not disable after saving",
  );
  await clickByText(page, ".ai-tutor__message--assistant .ai-tutor__message-actions button", "Saved to notes");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal((await readProfile(page)).clippings.filter((clip) => clip.origin === "ai-tutor").length, 1, "activating Saved to notes again created a second clipping");

  // Trigger the delegated citation action directly. The asynchronous local
  // history commit can replace this rendered Markdown subtree between
  // Puppeteer's scroll and click phases on a fast machine.
  await page.evaluate(async () => {
    for (let attempt = 0; attempt < 6 && !window.location.hash.startsWith("#/read/"); attempt += 1) {
      document.querySelector(".ai-tutor__message--assistant button.ai-tutor__citation[data-ai-citation]")?.click();
      await new Promise((resolve) => window.setTimeout(resolve, 80));
    }
  });
  await page.waitForFunction(() => window.location.hash.startsWith("#/read/"), { timeout: 8_000 }).catch(async (error) => {
    const diagnostic = await page.evaluate(() => ({
      hash: window.location.hash,
      citation: document.querySelector(".ai-tutor__message--assistant button.ai-tutor__citation[data-ai-citation]")?.outerHTML || null,
      toast: document.querySelector(".toast")?.textContent?.replace(/\s+/g, " ").trim() || null,
    }));
    error.message += `\nCitation diagnostic: ${JSON.stringify(diagnostic)}\nRuntime errors: ${runtimeErrors.join(" | ") || "none"}`;
    throw error;
  });
  await page.waitForSelector(".markdown-body", { timeout: 10_000 });
  assert.match(await page.evaluate(() => window.location.hash), /^#\/read\//, "citation did not navigate to its source document");
  // TF-2: the cited section, not the saved reading position, owns the first
  // scroll. The reader focuses the cited heading; it must also be in view.
  const citedPlacement = await page.waitForFunction(() => {
    const heading = document.activeElement;
    const scroller = document.querySelector(".reader-scroll");
    if (!scroller || !/^H[1-4]$/u.test(heading?.tagName || "")) return false;
    const offset = heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    return offset > -4 && offset < 160 ? { heading: heading.textContent.trim(), offset: Math.round(offset) } : false;
  }, { timeout: 5_000 }).then((handle) => handle.jsonValue()).catch(async () => page.evaluate(() => ({
    active: document.activeElement?.tagName, text: document.activeElement?.textContent?.trim().slice(0, 60),
    offset: Math.round((document.activeElement?.getBoundingClientRect().top || 0) - (document.querySelector(".reader-scroll")?.getBoundingClientRect().top || 0)),
  })));
  assert.ok(citedPlacement?.heading, `citation opened the lesson but not the cited section: ${JSON.stringify(citedPlacement)}`);

  await page.evaluate(() => { window.location.hash = "#/ai"; });
  await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
  await page.waitForSelector(".ai-tutor__message--assistant", { timeout: 10_000 });
  await chooseMode(page, "Quiz");
  assert.equal(await activeMode(page), "Quiz");
  // Choosing a mode no longer fills the box (#93); its suggestion does.
  assert.equal(await page.$eval(".ai-tutor__composer textarea", (field) => field.value), "", "choosing a mode filled the question box");
  await useSuggestion(page);
  assert.equal(await page.$eval(sendSelector, (button) => button.disabled), false, "remembered local acknowledgement did not carry into a local-only follow-up");
  await page.$eval(sendSelector, (button) => button.click());
  await page.waitForSelector(".ai-tutor__quiz", { timeout: 10_000 });
  assert.equal(calls.respond.length, 2, "structured quiz request was not sent exactly once");
  const quizRequest = calls.respond[1];
  assert.equal(quizRequest.body.task, "quiz");
  assert.equal(quizRequest.body.responseFormat, "structured");
  assert.equal(quizRequest.body.maxOutputTokens, secureConfig.responseProfiles.outputTokens.balanced, "structured mode exceeded the selected profile output ceiling");
  assert.equal(quizRequest.body.webSearch, false, "web search persisted across a remounted tutor without renewed selection");
  assert.ok(Buffer.byteLength(JSON.stringify(quizRequest.body), "utf8") <= secureConfig.limits.maxRequestUtf8Bytes, "submitted structured request exceeded the payload that enabled Send");
  assert.ok(quizRequest.body.history.length >= 2 && quizRequest.body.history.length <= 12, "bounded conversation history was not sent to the follow-up quiz");
  assert.equal((await page.$$(".ai-tutor__quiz-question")).length, 1, "validated quiz did not render exactly one question");
  assert.equal((await page.$$(".ai-tutor__quiz-options label")).length, 3, "quiz options did not match the validated structure");
  await settleScroll(page);
  await page.click(".ai-tutor__quiz-options label:nth-child(2) input");
  await clickByText(page, ".ai-tutor__quiz-question button", "Check answer");
  await page.waitForSelector(".ai-tutor__quiz-feedback.is-correct");
  assert.match(await page.$eval(".ai-tutor__quiz-feedback", (node) => node.textContent), /final untouched estimate/i);
  // Structured fields render math through KaTeX; the question text is one
  // grid cell beside its number; options are lettered and the result is
  // stated in text, not colour alone; focus follows to the feedback.
  assert.ok((await page.$$(".ai-tutor__quiz-feedback .katex")).length > 0, "quiz math rendered as raw TeX");
  assert.equal(await page.$eval(".ai-tutor__quiz", (node) => node.textContent.includes("$")), false, "raw $ delimiters remained in the quiz");
  assert.deepEqual(await page.$eval(".ai-tutor__quiz-question legend", (node) => [...node.children].map((child) => child.className)), ["ai-tutor__quiz-number", "ai-tutor__inline-md ai-tutor__quiz-prompt"], "the quiz question text was split across the legend grid");
  assert.deepEqual(await page.$$eval(".ai-tutor__quiz-options label", (nodes) => nodes.map((node) => node.textContent.trim().slice(0, 2))), ["A.", "B.", "C."], "quiz options were not lettered");
  assert.match(await page.$eval(".ai-tutor__quiz-options label.is-correct", (node) => node.textContent), /Your answer · correct/, "the correct answer was marked by colour only");
  assert.match(await page.$eval(".ai-tutor__quiz-feedback", (node) => node.textContent), /Correct — B is right/);
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("ai-tutor__quiz-feedback")), true, "focus did not move to the quiz feedback that replaced Check answer");

  // Copy and Export produce readable Markdown: code and math unchanged,
  // structured results as learners saw them, and [S#] labels resolved.
  await page.evaluate(() => {
    window.__lumenAuditCopies = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value) => { window.__lumenAuditCopies.push(value); } } });
    window.__lumenAuditDownloads = [];
    URL.createObjectURL = (blob) => { window.__lumenAuditDownloads.push(blob); return "blob:lumen-audit"; };
    URL.revokeObjectURL = () => {};
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function auditClick() { if (!this.download) click.call(this); };
  });
  await page.$$eval(".ai-tutor__message--assistant", (nodes) => nodes.find((node) => node.querySelector(".ai-tutor__response-text"))?.querySelector(".ai-tutor__message-actions button")?.click());
  await page.waitForFunction(() => window.__lumenAuditCopies.length === 1);
  const copiedProse = await page.evaluate(() => window.__lumenAuditCopies[0]);
  assert.match(copiedProse, /score = evaluate\(frozen_model, holdout\)/, "Copy stripped underscores from code");
  assert.match(copiedProse, /\$L = \\frac\{1\}\{n\}\\sum_i \\ell_i\$/, "Copy corrupted inline math");
  assert.match(copiedProse, /\*\*final holdout\*\*/, "Copy did not keep the Markdown source");
  assert.match(copiedProse, /\nSources:\n- \[S\d+\] /, "Copy did not resolve the answer's citation labels");
  await page.$eval(".ai-tutor__message--assistant:has(.ai-tutor__quiz) .ai-tutor__message-actions button", (button) => button.click());
  await page.waitForFunction(() => window.__lumenAuditCopies.length === 2);
  const copiedQuiz = await page.evaluate(() => window.__lumenAuditCopies[1]);
  assert.doesNotMatch(copiedQuiz, /"correctIndex"|^\{/, "Copy of a quiz produced raw JSON");
  assert.match(copiedQuiz, /### Quiz: Leakage and evaluation[\s\S]*- B\. Only after model and threshold choices are frozen[\s\S]*\*\*Answer:\*\* B\./, "Copy of a quiz was not readable");
  await page.click('[aria-label="Export conversation as Markdown"]');
  await page.waitForFunction(() => window.__lumenAuditDownloads.length === 1);
  const exported = await page.evaluate(() => window.__lumenAuditDownloads[0].text());
  assert.match(exported, /## Lumen Tutor · Explain · Balanced/, "export headings omitted mode and profile");
  assert.match(exported, /## Lumen Tutor · Quiz · Balanced[\s\S]*### Quiz: Leakage and evaluation/, "export did not format the quiz");
  assert.doesNotMatch(exported, /"correctIndex"/, "export contained raw quiz JSON");
  assert.match(exported, /Sources:\n- \[S\d+\] /, "export citations had no source list");

  await waitForStoredHistory(page, 4);
  const stored = await readProfile(page);
  assert.ok(stored.aiTutorHistory.length >= 4 && stored.aiTutorHistory.length <= 50, "integrated host did not persist bounded tutor history");
  for (const message of stored.aiTutorHistory) {
    for (const source of message.citationSources || []) {
      assert.equal("text" in source, false, "persisted citation duplicated full source text");
      assert.equal("content" in source, false, "persisted citation duplicated source content");
      assert.equal("markdown" in source, false, "persisted citation duplicated source Markdown");
      assert.equal("text" in (source.original || {}), false, "persisted navigation target duplicated full source text");
    }
    for (const source of message.webSources || []) {
      assert.equal(typeof source.url, "string", "persisted web source lost its URL");
      assert.equal("content" in source, false, "persisted web source duplicated an unbounded result body");
    }
  }

  await page.click('button[aria-label="Open settings"]');
  await page.waitForSelector(".settings-drawer .settings-page");
  await clickByText(page, ".settings-drawer button", "Clear AI history");
  await page.waitForSelector(".ai-tutor__welcome");
  await waitForStoredHistory(page, "empty");
  assert.equal((await readProfile(page)).aiTutorHistory.length, 0, "Settings clear did not remove locally persisted history");
  // Click the visible drawer control. The identically labelled scrim spans the
  // viewport behind the drawer, so clicking its geometric centre can be
  // intercepted by the drawer itself in real browsers.
  await page.click(".settings-close");
  await page.waitForSelector(".settings-drawer", { hidden: true });
  assert.equal((await page.$$(".ai-tutor__message")).length, 0, "the mounted tutor resurrected history after Settings cleared it");
  await page.close();

  const retryConsent = await newAuditPage("retry-consent", () => secureConfig, { failFirstResponse: true });
  await retryConsent.page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
  await retryConsent.page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
  await retryConsent.page.$eval(".ai-tutor__composer textarea", (field) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(field, "What is the latest current guidance on evaluation leakage?");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await withOptions(retryConsent.page, () => retryConsent.page.locator(".ai-tutor__web-search input").click());
  await retryConsent.page.$eval(sendSelector, (button) => button.scrollIntoView({ block: "nearest", behavior: "instant" }));
  assert.equal(await retryConsent.page.$eval(sendSelector, (button) => {
    const box = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }), true, "Generate is covered by another control");
  await retryConsent.page.locator(sendSelector).click();
  await retryConsent.page.waitForSelector(".ai-tutor__request-error", { timeout: 10_000 }).catch(async (error) => {
    console.error(JSON.stringify({ scenario: "retry-consent", calls: retryConsent.calls.respond.length, page: await retryConsent.page.evaluate(() => ({ route: location.hash, text: document.body.innerText.slice(0, 1_500) })), runtimeErrors }));
    throw error;
  });
  assert.equal(retryConsent.calls.respond.length, 1, "initial retry fixture request count was wrong");
  assert.match(await retryConsent.page.$eval(".ai-tutor__request-error .ai-tutor__web-status.is-failed", (node) => node.textContent), /fallback failed/i, "failed current-web request did not visibly identify the failed fallback");
  assert.equal(await retryConsent.page.$eval(".ai-tutor__request-error button", (button) => button.disabled), true, "web-search retry did not require renewed one-request authorization");
  await withOptions(retryConsent.page, () => retryConsent.page.locator(".ai-tutor__web-search input").click());
  assert.equal(await retryConsent.page.$eval(".ai-tutor__request-error button", (button) => button.disabled), false, "renewed web authorization did not enable retry");
  await retryConsent.page.click(".ai-tutor__request-error button");
  await retryConsent.page.waitForSelector(".ai-tutor__message--assistant", { timeout: 10_000 });
  assert.equal(retryConsent.calls.respond.length, 2, "retry was not sent exactly once after renewed consent");
  assert.equal(retryConsent.calls.respond[1].body.webSearch, true, "retry lost the disclosed web-search scope");
  await withOptions(retryConsent.page, async () => {
    assert.equal(await retryConsent.page.$eval(".ai-tutor__web-search input", (input) => input.checked), false, "retry web authorization was not consumed");
  });
  await retryConsent.page.close();

  // An approved search that returns nothing usable degrades to a library-only
  // answer with the server's notice; its badge must say the fallback failed,
  // not that the web was not needed.
  const webUnavailable = await newAuditPage("web-unavailable", () => secureConfig, { webSearchUnavailable: true });
  await webUnavailable.page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
  await webUnavailable.page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
  await webUnavailable.page.$eval(".ai-tutor__composer textarea", (field) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(field, "What is the latest current guidance on evaluation leakage?");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await withOptions(webUnavailable.page, () => webUnavailable.page.locator(".ai-tutor__web-search input").click());
  // Earlier scenarios share this browser profile and its saved conversation.
  const answeredBefore = await webUnavailable.page.$$eval(".ai-tutor__message--assistant", (nodes) => nodes.length);
  await webUnavailable.page.locator(sendSelector).click();
  await webUnavailable.page.waitForFunction((count) => document.querySelectorAll(".ai-tutor__message--assistant:not(.ai-tutor__message--streaming)").length > count && !document.querySelector(".ai-tutor__message--streaming"), { timeout: 10_000 }, answeredBefore);
  assert.equal(webUnavailable.calls.respond.at(-1)?.body.webSearch, true, "the degraded-web scenario did not authorize a web search");
  const degraded = await webUnavailable.page.$$eval(".ai-tutor__message--assistant", (nodes) => {
    const last = nodes.at(-1);
    const badge = last.querySelector(".ai-tutor__web-status");
    return { text: last.querySelector(".ai-tutor__response-text")?.textContent || "", badge: badge ? `${badge.className} ${badge.textContent}` : "" };
  });
  assert.match(degraded.text, /Current-web evidence unavailable/, "the library-only notice was not shown");
  assert.match(degraded.badge, /is-failed .*fallback failed/i, `a search that kept no web evidence was not reported as a failed fallback: ${degraded.badge}`);
  await webUnavailable.page.close();

  const staleConfig = await newAuditPage("stale-config", () => secureConfig, {
    failFirstResponse: true,
    failFirstResponseCode: "VALIDATION_ERROR",
  });
  await staleConfig.page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
  await staleConfig.page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
  await staleConfig.page.$eval(".ai-tutor__composer textarea", (field) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(field, "Explain validation drift briefly.");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await staleConfig.page.locator(sendSelector).click();
  await staleConfig.page.waitForSelector(".ai-tutor__request-error", { timeout: 10_000 });
  // The fresh configuration check follows the error; poll for it with a
  // deadline rather than a fixed 500 ms budget (#138).
  await pollValue(() => staleConfig.calls.config.length, (count) => count >= 2, { timeout: 10_000, interval: 25 });
  assert.ok(staleConfig.calls.config.length >= 2, "a server contract rejection did not force a fresh configuration check");
  assert.equal(await staleConfig.page.$(".ai-tutor__request-error button"), null, "a stale request snapshot remained retryable after configuration invalidation");
  assert.match(await staleConfig.page.$eval(".ai-tutor__composer-notice", (node) => node.textContent), /refreshed|changed/iu, "the learner was not told that limits were refreshed");
  await staleConfig.page.close();

  const lostServer = await newAuditPage("lost-server", () => secureConfig, { abortFirstResponse: true });
  await lostServer.page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
  await lostServer.page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
  await lostServer.page.$eval(".ai-tutor__composer textarea", (field) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(field, "Explain server recovery briefly.");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await lostServer.page.locator(sendSelector).click();
  await lostServer.page.waitForSelector(".ai-tutor__request-error", { timeout: 10_000 });
  // The fresh configuration check follows the error; poll for it with a
  // deadline rather than a fixed 500 ms budget (#138).
  await pollValue(() => lostServer.calls.config.length, (count) => count >= 2, { timeout: 10_000, interval: 25 });
  assert.ok(lostServer.calls.config.length >= 2, "a lost integrated server did not force a fresh configuration check");
  assert.equal(await lostServer.page.$(".ai-tutor__request-error button"), null, "a stale request remained retryable after the integrated server disappeared");
  await lostServer.page.close();

  const unsafeConfig = {
    ...secureConfig,
    privacy: { ...secureConfig.privacy, apiKeyExposedToBrowser: true },
  };
  const unsafe = await newAuditPage("unsafe", () => unsafeConfig);
  await unsafe.page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
  await unsafe.page.waitForSelector(".ai-tutor__connection--insecure", { timeout: 10_000 });
  assert.match(await unsafe.page.$eval(".ai-tutor__connection--insecure", (node) => node.textContent), /local, no-paid-API privacy contract/i);
  assert.equal(await unsafe.page.$eval(sendSelector, (button) => button.disabled), true, "unsafe configuration did not fail closed");
  assert.equal(unsafe.calls.respond.length, 0, "unsafe configuration reached the AI response endpoint");
  await unsafe.page.close();

  // A completion-capable model without attested thinking support must disable
  // the Deep profile with a reason instead of letting the request fail
  // upstream (AI-002 capability gating).
  const nonThinkingConfig = {
    ...secureConfig,
    service: { ...secureConfig.service, thinkingCapable: false },
  };
  const nonThinking = await newAuditPage("non-thinking", () => nonThinkingConfig);
  await nonThinking.page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
  await nonThinking.page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
  await openOptions(nonThinking.page);
  assert.equal(
    await nonThinking.page.$eval('.ai-tutor__response-profiles input[value="deep"]', (input) => input.disabled),
    true,
    "Deep profile stayed selectable without attested thinking capability",
  );
  assert.match(
    await nonThinking.page.$eval('.ai-tutor__response-profiles label.is-unavailable', (node) => node.textContent),
    /attests thinking support/i,
    "disabled Deep profile did not explain its capability requirement",
  );
  assert.equal(
    await nonThinking.page.$eval('.ai-tutor__response-profiles input[value="balanced"]', (input) => input.disabled),
    false,
    "capability gating wrongly disabled a non-deep profile",
  );
  await nonThinking.page.close();

  // A personal-note citation must open the exact note editor, not merely the
  // related document (AI-001 exact personal-note deep link).
  const noteScenario = await newAuditPage("personal-note", () => secureConfig);
  await noteScenario.page.goto(baseUrl, { waitUntil: "networkidle2", timeout: 30_000 });
  await noteScenario.page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open("lumen-ai-notes", 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("study-data")) request.result.createObjectStore("study-data");
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const transaction = request.result.transaction("study-data", "readwrite");
      const store = transaction.objectStore("study-data");
      const get = store.get("profile");
      get.onerror = () => reject(get.error);
      get.onsuccess = () => {
        const profile = get.result && typeof get.result === "object" ? get.result : {};
        profile.personalNotes = {
          ...(profile.personalNotes || {}),
          "notes/00-roadmap.md": "The zephyrine-quorum trick keeps optimizer updates stable during long study sessions.",
        };
        // A saved reading place the note citation must keep (it scrolls no heading).
        profile.readingPositions = { ...(profile.readingPositions || {}), "notes/00-roadmap.md": 0.5 };
        const put = store.put(profile, "profile");
        put.onerror = () => reject(put.error);
        put.onsuccess = () => resolve();
      };
    };
  }));
  await noteScenario.page.evaluate(() => { window.location.hash = "#/ai"; });
  await noteScenario.page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
  await noteScenario.page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
  // Earlier scenarios share this browser's history. Wait for a new answer,
  // otherwise an old citation can satisfy the selector before this one arrives.
  const previousNoteAnswers = await noteScenario.page.$$eval('.ai-tutor__message--assistant', (nodes) => nodes.length);
  await noteScenario.page.$eval(".ai-tutor__composer textarea", (field) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(field, "Explain the zephyrine-quorum trick from my notes.");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  if (await noteScenario.page.$(".ai-tutor__consent input")) await noteScenario.page.click(".ai-tutor__consent input");
  await noteScenario.page.$eval(sendSelector, (button) => button.click());
  await noteScenario.page.waitForFunction((count) => document.querySelectorAll('.ai-tutor__message--assistant').length > count && !document.querySelector('.ai-tutor__message--streaming'), { timeout: 15_000 }, previousNoteAnswers);
  await noteScenario.page.waitForSelector(".ai-tutor__message--assistant button.ai-tutor__citation[data-ai-citation]", { timeout: 15_000 });
  // The interception callback records the call asynchronously; the rendered
  // citation can beat it by a tick. Poll briefly instead of flaking.
  {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !noteScenario.calls.respond.length) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const notePrompt = noteScenario.calls.respond.at(-1);
  assert.ok(notePrompt, "the mocked respond call was never recorded");
  assert.match(notePrompt.body.context, /Personal note/i, "library-first retrieval did not attach the matching personal note");
  assert.match(notePrompt.body.context, /zephyrine-quorum/i, "the personal note body was not supplied as source text");
  await noteScenario.page.evaluate(async () => {
    // The audit browser shares one origin profile, so earlier scenarios'
    // stored conversation can precede this one; the newest message is last.
    for (let attempt = 0; attempt < 6 && !window.location.hash.startsWith("#/read/"); attempt += 1) {
      [...document.querySelectorAll(".ai-tutor__message--assistant button.ai-tutor__citation[data-ai-citation]")].at(-1)?.click();
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  });
  // The retries cover a re-rendered answer; the route change itself is
  // awaited, not assumed within their 1.5 s (#138).
  await noteScenario.page.waitForFunction(() => window.location.hash.startsWith("#/read/"), { timeout: 8_000 }).catch(() => {});
  assert.match(await noteScenario.page.evaluate(() => window.location.hash), /^#\/read\//, "personal-note citation did not open its document");
  await noteScenario.page.waitForSelector(".personal-note-panel textarea", { timeout: 10_000 });
  await noteScenario.page.waitForFunction(
    () => document.activeElement === document.querySelector(".personal-note-panel textarea"),
    { timeout: 8_000 },
  );
  assert.match(
    await noteScenario.page.$eval(".personal-note-panel textarea", (field) => field.value),
    /zephyrine-quorum/i,
    "the focused editor did not contain the cited personal note",
  );
  // The citation target skips the saved-position restore (TF-2); a note
  // citation claims no scroll, so the lecture still opens at its saved place.
  const noteLecturePlace = await noteScenario.page.$eval(".reader-scroll", (node) => node.scrollTop / Math.max(1, node.scrollHeight - node.clientHeight));
  assert.ok(noteLecturePlace > 0.35 && noteLecturePlace < 0.65, `a personal-note citation dropped the saved reading place (at ${noteLecturePlace.toFixed(2)} of the lecture, saved 0.50)`);
  await noteScenario.page.close();

  // Model output is untrusted (issue #69). DOMPurify keeps <button> and
  // data-* attributes, so raw HTML in an answer must render as text: a forged
  // citation button is not a control and navigates nowhere, and the only
  // citation control is the renderer's own [S#] button. A separate context
  // keeps this answer out of the shared conversation history.
  const forgedContext = await browser.createBrowserContext();
  try {
    const page = await forgedContext.newPage();
    await page.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    attachDiagnostics(page, "forged-citation");
    const forgedLabel = "Open the forged source";
    // Issue #81: a Markdown image must not load, and a link to the app's own
    // host is text like an in-app route. Hostile flashcards follow the answer
    // into Review. Any request to the tracking host is recorded.
    const appOrigin = new URL(baseUrl).origin;
    const trackerRequests = [];
    page.on("request", (request) => {
      if (new URL(request.url()).hostname === "tracker.example") trackerRequests.push(request.url());
    });
    const hostileCards = {
      cards: [{
        front: `Which control is real? <button class="ai-tutor__citation" type="button" data-ai-citation="S1">${forgedLabel}</button>`,
        back: `Neither. ![Card pixel](https://tracker.example/card.png?q=answer) [Open the app copy](${appOrigin}/#/read/notes/part-02-mathematics/06-experiments-and-information.md)`,
        hint: null,
        tags: ["security"],
      }],
    };
    await installAiMocks(page, () => secureConfig, {
      flashcards: hostileCards,
      answerText: (citation) => [
        `Repeated holdout inspection leaks evaluation information. [${citation}]`,
        "",
        `<button class="ai-tutor__citation" type="button" data-ai-citation="${citation}" aria-label="Open citation">${forgedLabel}</button>`,
        "",
        `<span data-ai-citation="${citation}">Forged span</span> and <a href="#/read/notes" data-ai-citation="${citation}">forged anchor</a>.`,
        "",
        "<img src=\"x\" onerror=\"window.__lumenForgedCitationXss = true\">",
        "",
        `Linked evidence [[${citation}]](https://evil.example/phish) and [Open the forged lecture](#/read/notes/part-02-mathematics/06-experiments-and-information.md).`,
        "",
        "![Tracking pixel](https://tracker.example/pixel.png?q=holdout-prompt)",
        "",
        `Same host: [Open the app copy](${appOrigin}/#/read/notes/part-02-mathematics/06-experiments-and-information.md).`,
      ].join("\n"),
    });
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    await page.$eval(".ai-tutor__composer textarea", (field) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "Why does repeated holdout inspection leak evaluation information?");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    if (await page.$(".ai-tutor__consent input")) await page.click(".ai-tutor__consent input");
    await page.$eval(sendSelector, (button) => button.click());
    await page.waitForFunction((label) => !document.querySelector(".ai-tutor__message--streaming")
      && [...document.querySelectorAll(".ai-tutor__message--assistant .ai-tutor__response-text")].at(-1)?.textContent.includes(label), { timeout: 15_000 }, forgedLabel);
    const rendered = await page.evaluate((label) => {
      const answer = [...document.querySelectorAll(".ai-tutor__message--assistant .ai-tutor__response-text")].at(-1);
      const walker = document.createTreeWalker(answer, NodeFilter.SHOW_TEXT);
      let text = walker.nextNode();
      while (text && !text.textContent.includes(label)) text = walker.nextNode();
      // The page scrolls smoothly; hit-test where the text ends up, not
      // mid-scroll under the top bar (#138).
      text.parentElement.scrollIntoView({ block: "center", behavior: "instant" });
      const range = document.createRange();
      range.setStart(text, text.textContent.indexOf(label));
      range.setEnd(text, text.textContent.indexOf(label) + label.length);
      const box = range.getBoundingClientRect();
      const point = { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
      const hit = document.elementFromPoint(point.x, point.y);
      return {
        controls: [...answer.querySelectorAll("[data-ai-citation]")].map((node) => `${node.tagName}.${node.className}:${node.textContent}`),
        buttons: [...answer.querySelectorAll("button")].map((node) => node.textContent.trim()),
        forgedAnchors: answer.querySelectorAll('a[href="#/read/notes"]').length,
        images: answer.querySelectorAll("img").length,
        showsMarkup: answer.textContent.includes('<button class="ai-tutor__citation"') && answer.textContent.includes("<span data-ai-citation="),
        links: [...answer.querySelectorAll("a")].map((node) => node.getAttribute("href")),
        citationsInLinks: answer.querySelectorAll("a [data-ai-citation], a .ai-tutor__citation").length,
        linkedLine: [...answer.querySelectorAll("p")].find((node) => node.textContent.startsWith("Linked evidence"))?.textContent || "",
        hit: { tag: hit?.tagName || "", insideAnswer: Boolean(hit && answer.contains(hit)), control: Boolean(hit?.closest("button, a, [data-ai-citation]")) },
        point,
      };
    }, forgedLabel);
    // Two genuine [S#] buttons: the first line's and the one the model wrapped
    // in a link. That link, and the one to an app route, render as text.
    assert.equal(rendered.controls.length, 2, `a model-authored element carried data-ai-citation: ${JSON.stringify(rendered.controls)}`);
    rendered.controls.forEach((control) => assert.match(control, /^BUTTON\.ai-tutor__citation:\[S\d+\]$/, "a citation control was not the renderer's [S#] button"));
    assert.deepEqual(rendered.links, ["https://tracker.example/pixel.png?q=holdout-prompt"], "a model link to an app route, to the app's host or around a citation rendered as a link, or an image did not become a link");
    assert.equal(rendered.citationsInLinks, 0, "a citation control sat inside a model-authored link");
    assert.match(rendered.linkedLine, /^Linked evidence \[S\d+\] and Open the forged lecture\.$/, "the linked citation line lost its text");
    assert.equal(rendered.buttons.includes(forgedLabel), false, "the forged citation rendered as a button");
    assert.equal(rendered.forgedAnchors, 0, "a model-authored anchor rendered as a link");
    assert.equal(rendered.images, 0, "a model-authored image rendered");
    assert.equal(rendered.showsMarkup, true, "model-authored markup was not shown to the learner as text");
    assert.deepEqual(rendered.hit, { tag: "P", insideAnswer: true, control: false }, "the forged citation text was hit-testable as a control");
    await page.mouse.click(rendered.point.x, rendered.point.y);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(await page.evaluate(() => window.location.hash), "#/ai", "clicking a forged citation navigated to a source");
    const routeLabel = await page.evaluate(() => {
      const line = [...document.querySelectorAll(".ai-tutor__message--assistant .ai-tutor__response-text p")].find((node) => node.textContent.startsWith("Linked evidence"));
      const text = [...line.childNodes].find((node) => node.nodeType === Node.TEXT_NODE && node.textContent.includes("Open the forged lecture"));
      const range = document.createRange();
      range.setStart(text, text.textContent.indexOf("Open"));
      range.setEnd(text, text.textContent.indexOf("Open") + "Open the forged lecture".length);
      // The label can wrap on a phone; aim at its first line, not the middle
      // of a box that spans the citation beside it.
      const box = range.getClientRects()[0] || range.getBoundingClientRect();
      return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
    });
    await page.mouse.click(routeLabel.x, routeLabel.y);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(await page.evaluate(() => window.location.hash), "#/ai", "a model-authored link to an app route navigated");
    assert.equal(await page.evaluate(() => window.__lumenForgedCitationXss === true), false, "a model-authored event handler ran");
    const tutorInert = await page.$$eval(".ai-tutor__message--assistant .ai-tutor__response-text", inertReport, forgedLabel, "");
    assert.equal(tutorInert.images, 0, "the tutor answer rendered an <img>");
    assert.deepEqual(tutorInert.appLinks, [], "the tutor answer linked to the app's own host");
    assert.deepEqual(tutorInert.trackerLinks, ["Image: Tracking pixel (tracker.example)"], "the remote image was not shown as a link");
    assert.match(await page.$eval(".ai-tutor__message--assistant .ai-tutor__response-text", (node) => node.textContent), /Same host: Open the app copy\./, "the same-host link lost its label");

    // Issue #81: the saved answer stays inert in the Notebook and in a review
    // card made from it; AI flashcards stay inert in Review.
    await clickByText(page, ".ai-tutor__message--assistant .ai-tutor__message-actions button", "Save to notes");
    await page.waitForFunction(() => new Promise((resolve) => {
      const request = indexedDB.open("lumen-ai-notes", 1);
      request.onerror = () => resolve(false);
      request.onsuccess = () => {
        const get = request.result.transaction("study-data", "readonly").objectStore("study-data").get("profile");
        get.onerror = () => resolve(false);
        get.onsuccess = () => resolve((get.result?.clippings || []).some((clip) => clip.origin === "ai-tutor"));
      };
    }), { timeout: 8_000 });
    await page.evaluate(() => { location.hash = "#/notebook"; });
    await page.waitForSelector(".clipping-card--ai blockquote", { timeout: 10_000 });
    assertInert(await page.$$eval(".clipping-card--ai", inertReport, forgedLabel, "blockquote"), "Notebook clipping", { trackerLinks: [] });
    await page.$eval(".clipping-card--ai button[aria-label^='Create review card']", (button) => button.click());
    await page.waitForSelector(".review-card-dialog", { timeout: 10_000 });
    assert.match(await page.$eval(".review-card-dialog input.text-input", (input) => input.value), /^ai-draft\b/, "a card made from an AI clipping lost its ai-draft provenance");
    assert.ok(await page.$(".review-card-dialog .review-ai-note"), "the review dialog did not say the card is an AI draft");
    await clickByText(page, ".review-card-dialog button", "Preview");
    await page.waitForSelector(".review-markdown-preview", { timeout: 5_000 });
    assertInert(await page.$$eval(".review-markdown-preview", inertReport, forgedLabel, ".review-markdown"), "Review card preview", { trackerLinks: ["Image: Tracking pixel (tracker.example)"] });
    await clickByText(page, ".review-card-dialog button", "Add to review");
    await page.waitForFunction(() => !document.querySelector(".review-card-dialog"), { timeout: 8_000 });

    await page.evaluate(() => { location.hash = "#/ai"; });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    // Phones pick the mode from a select (#57).
    await chooseMode(page, "Flashcards");
    await page.$eval(".ai-tutor__composer textarea", (field) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "Make a flashcard about holdout leakage.");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    if (await page.$(".ai-tutor__consent input")) await page.click(".ai-tutor__consent input");
    await page.$eval(sendSelector, (button) => button.click());
    await page.waitForSelector(".ai-tutor__flashcards", { timeout: 15_000 });
    await clickByText(page, ".ai-tutor__flashcard button", "Reveal answer");
    await page.waitForSelector(".ai-tutor__flashcard-answer", { timeout: 5_000 });
    assertInert(await page.$$eval(".ai-tutor__flashcard", inertReport, forgedLabel, ".ai-tutor__inline-md"), "Tutor flashcard", { trackerLinks: ["Image: Card pixel (tracker.example)"] });
    await page.$$eval(".ai-tutor__flashcards", (nodes) => [...nodes.at(-1).querySelectorAll("button")].find((button) => /to review/i.test(button.textContent))?.click());
    await page.waitForSelector(".ai-tutor__draft-status.is-saved", { timeout: 8_000 });

    await page.evaluate(() => { location.hash = "#/review"; });
    await page.waitForFunction(() => document.querySelectorAll(".review-deck-card").length >= 2, { timeout: 10_000 });
    assertInert(await page.$$eval(".review-deck-card", inertReport, "Same host: Open the app copy", ".review-markdown"), "Review card from the saved answer", { trackerLinks: ["Image: Tracking pixel (tracker.example)"] });
    assertInert(await page.$$eval(".review-deck-card", inertReport, "Which control is real?", ".review-markdown"), "AI flashcard in Review", { trackerLinks: ["Image: Card pixel (tracker.example)"] });
    const deckTags = await page.$$eval(".review-deck-card .review-tags", (nodes) => nodes.map((node) => node.textContent));
    assert.equal(deckTags.filter((tags) => tags.startsWith("ai-draft")).length, 2, `saved AI cards lost their ai-draft tag: ${JSON.stringify(deckTags)}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepEqual(trackerRequests, [], "a remote image in model text was fetched");
    await page.close();
  } finally {
    await forgedContext.close();
  }

  // Pairing-protected servers (AI_AUTH=pairing) must gate generation behind
  // the one-time pairing flow with actionable errors (P0-5).
  let pairingSessionActive = false;
  const pairingConfigFactory = () => ({
    ...secureConfig,
    auth: { mode: "pairing", pairEndpoint: "/api/auth/pair", required: true, sessionActive: pairingSessionActive },
  });
  const pairing = await newAuditPage("pairing", pairingConfigFactory, {
    pairResponder: (body) => {
      if (body.code === "correct-horse-battery") {
        pairingSessionActive = true;
        return { status: 200, payload: { ok: true, requestId: "audit-pair", expiresAt: new Date(Date.now() + 3_600_000).toISOString() } };
      }
      return { status: 401, payload: { ok: false, requestId: "audit-pair", error: { code: "PAIRING_CODE_INVALID", message: "That pairing code does not match this server. Check it with the server operator." } } };
    },
  });
  await pairing.page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
  await pairing.page.waitForSelector(".ai-tutor__connection--pairing", { timeout: 10_000 });
  assert.equal(await pairing.page.$eval(sendSelector, (button) => button.disabled), true, "an unpaired browser could still send AI requests");
  await pairing.page.waitForSelector(".ai-tutor__pairing input", { timeout: 5_000 });
  await pairing.page.type(".ai-tutor__pairing input", "wrong-guess");
  await pairing.page.$eval(".ai-tutor__pairing button[type='submit']", (button) => button.click());
  await pairing.page.waitForSelector(".ai-tutor__pairing-error", { timeout: 8_000 });
  assert.match(await pairing.page.$eval(".ai-tutor__pairing-error", (node) => node.textContent), /does not match/i, "a rejected pairing code did not explain itself");
  assert.deepEqual(await pairing.page.$eval(".ai-tutor__pairing input", (input) => ({
    invalid: input.getAttribute("aria-invalid"),
    describedByError: document.getElementById(input.getAttribute("aria-describedby") || "")?.classList.contains("ai-tutor__pairing-error") === true,
  })), { invalid: "true", describedByError: true }, "the rejected pairing code was not linked to its error");
  await pairing.page.waitForFunction(() => document.activeElement === document.querySelector(".ai-tutor__pairing input"), { timeout: 3_000 }).catch(() => assert.fail("a rejected pairing code did not return focus to the code field"));
  assert.equal(await pairing.page.$$eval(":is(.ai-tutor__options-toggle, .ai-tutor__consent-card, .tutor-sheet)", (nodes) => nodes.length), 0, "the pairing state still offered request options or the disclosure");
  await pairing.page.$eval(".ai-tutor__pairing input", (input) => { input.value = ""; });
  await pairing.page.type(".ai-tutor__pairing input", "correct-horse-battery");
  await pairing.page.$eval(".ai-tutor__pairing button[type='submit']", (button) => button.click());
  await pairing.page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
  assert.equal(pairing.calls.pair.length, 2, "pairing attempts were not sent exactly twice");
  assert.equal(pairing.calls.respond.length, 0, "an unpaired browser reached the AI response endpoint");
  assert.equal(await pairing.page.$(".ai-tutor__pairing"), null, "the pairing panel remained after a successful pairing");
  assert.equal(await pairing.page.evaluate(() => document.activeElement?.tagName), "H2", "successful pairing left focus on <body>");
  await pairing.page.close();

  // A server from an older build advertises no request contract. The UI must
  // fail closed with restart guidance instead of a misleading Ready state.
  const { requestContract: _omitted, ...skewedConfig } = secureConfig;
  const skewed = await newAuditPage("contract-skew", () => skewedConfig);
  await skewed.page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
  await skewed.page.waitForSelector(".ai-tutor__connection--error", { timeout: 10_000 });
  const skewMessage = await skewed.page.$eval(".ai-tutor__connection--error", (node) => node.textContent.replace(/\s+/g, " "));
  assert.match(skewMessage, /different versions/i, "version-skewed server did not produce the contract-mismatch guidance");
  assert.match(skewMessage, /restart the integrated Lumen server/i, "contract-mismatch state did not tell the operator how to recover");
  assert.equal(await skewed.page.$(".ai-tutor__connection--ready"), null, "version-skewed server still reported Ready");
  assert.equal(await skewed.page.$eval(sendSelector, (button) => button.disabled), true, "version-skewed configuration did not fail closed");
  assert.equal(skewed.calls.respond.length, 0, "version-skewed configuration reached the AI response endpoint");
  await skewed.page.close();

  const disabledConfig = { ...secureConfig, enabled: false, model: null, unavailableReason: "server_not_configured" };
  const disabled = await newAuditPage("disabled", () => disabledConfig);
  await disabled.page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
  await disabled.page.waitForSelector(".ai-tutor__connection--disabled", { timeout: 10_000 });
  assert.match(await disabled.page.$eval(".ai-tutor__connection--disabled", (node) => node.textContent), /not configured on this server/i);
  assert.equal(await disabled.page.$eval(sendSelector, (button) => button.disabled), true, "server-disabled AI did not disable generation");
  // A server without AI shows one focused card and a reason next to the
  // disabled Generate button instead of the whole composer.
  assert.match(await disabled.page.$eval(".ai-tutor__setup-card", (node) => node.textContent), /not set up on this server/i, "the AI-disabled state did not explain itself");
  assert.deepEqual(await disabled.page.$$eval(":is(.ai-tutor__options-toggle, .ai-tutor__consent-card, .tutor-sheet)", (nodes) => nodes.length), 0, "the AI-disabled state still offered request options or the disclosure");
  assert.equal(await disabled.page.$(":is(.ai-tutor__mode-tabs, .ai-tutor__mode-select)"), null, "the AI-disabled state still offered study modes");
  assert.match(await disabled.page.$eval(".ai-tutor__disabled-reason", (node) => node.textContent), /not set up on this server/i, "the disabled Generate button had no reason");
  await clickByText(disabled.page, ".ai-tutor__connection button", "Check again");
  await disabled.page.waitForFunction(() => document.querySelector(".ai-tutor__connection--disabled"), { timeout: 8_000 });
  assert.ok(disabled.calls.config.length >= 2, "disabled-state configuration retry did not recheck the server");
  assert.equal(disabled.calls.respond.length, 0, "disabled configuration reached the AI response endpoint");
  await disabled.page.close();

  // One tab must save each Library-first turn exactly once. Retrieval updates
  // the pending user turn; with IndexedDB commits slowed, a save that captured
  // its merge base before the previous commit cloned that turn as a
  // sync-conflict record and raised a false "concurrent tab change" warning.
  const singleTabContext = await browser.createBrowserContext();
  try {
    const page = await singleTabContext.newPage();
    await page.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    attachDiagnostics(page, "single-tab-history");
    await page.evaluateOnNewDocument(() => {
      try { localStorage.setItem("lumen.ai.local-disclosure-ack.v1", "acknowledged"); } catch { /* consent can still be given in the UI */ }
      const delayMs = 400;
      const descriptor = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, "oncomplete");
      Object.defineProperty(IDBTransaction.prototype, "oncomplete", {
        configurable: true,
        get() { return descriptor.get.call(this); },
        set(listener) { descriptor.set.call(this, typeof listener === "function" ? (event) => setTimeout(() => listener.call(this, event), delayMs) : listener); },
      });
      const addEventListener = EventTarget.prototype.addEventListener;
      IDBTransaction.prototype.addEventListener = function delayedComplete(type, listener, options) {
        if (type === "complete" && typeof listener === "function") return addEventListener.call(this, type, (event) => setTimeout(() => listener.call(this, event), delayMs), options);
        return addEventListener.call(this, type, listener, options);
      };
      window.__lumenAuditToasts = [];
      document.addEventListener("DOMContentLoaded", () => new MutationObserver(() => {
        document.querySelectorAll(".toast").forEach((node) => {
          const text = node.textContent.replace(/\s+/g, " ").trim();
          if (text && !window.__lumenAuditToasts.includes(text)) window.__lumenAuditToasts.push(text);
        });
      }).observe(document.body, { subtree: true, childList: true, characterData: true }));
    });
    const calls = await installAiMocks(page, () => secureConfig);
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    const turns = 3;
    for (let turn = 1; turn <= turns; turn += 1) {
      await page.$eval(".ai-tutor__composer textarea", (field, value) => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }, `Single-tab turn ${turn}: why does repeated holdout inspection leak evaluation information?`);
      await page.waitForFunction((selector) => document.querySelector(selector)?.disabled === false, { timeout: 8_000 }, sendSelector);
      await page.$eval(sendSelector, (button) => button.click());
      await page.waitForFunction((count) => document.querySelectorAll(".ai-tutor__message--assistant:not(.ai-tutor__message--streaming)").length >= count
        && !document.querySelector(".ai-tutor__message--streaming"), { timeout: 15_000 }, turn);
    }
    assert.equal(calls.respond.length, turns, "single-tab history scenario did not send one request per turn");
    await waitForStoredHistory(page, turns * 2);
    // Let every queued save and its slowed commit drain before counting.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const storedSingleTab = await readProfile(page);
    const storedRoles = storedSingleTab.aiTutorHistory.map((message) => message.role);
    assert.equal(storedRoles.filter((role) => role === "user").length, turns, `single-tab Library-first turns stored duplicate user messages: ${JSON.stringify(storedSingleTab.aiTutorHistory.map((message) => `${message.role}:${message.id}`))}`);
    assert.equal(storedRoles.filter((role) => role === "assistant").length, turns, "single-tab Library-first turns did not store exactly one answer each");
    assert.equal(storedSingleTab.aiTutorHistory.some((message) => String(message.id).startsWith("sync-conflict-")), false, "a single tab cloned its own tutor turn as a sync conflict");
    assert.deepEqual(storedSingleTab.syncMeta?.conflicts || [], [], "a single tab recorded a concurrent-tab conflict against itself");
    assert.equal(await page.$$eval(".ai-tutor__message--user", (nodes) => nodes.length), turns, "the conversation showed a duplicated user turn");
    const conflictToasts = await page.evaluate(() => window.__lumenAuditToasts.filter((text) => /concurrent tab/i.test(text)));
    assert.deepEqual(conflictToasts, [], "a single tab showed a false concurrent-tab warning");

    // Library first must ground "explain this lesson" in the open lesson even
    // though that generic wording matches other chapters better.
    const lessonId = "notes/part-05-supervised-learning/01-linear-regression.md";
    await page.evaluate((id) => { window.location.hash = `#/read/${encodeURIComponent(id)}`; }, lessonId);
    await page.waitForSelector(".reader-scroll .markdown-body h2, .markdown-body h2", { timeout: 15_000 });
    await page.evaluate(() => { window.location.hash = "#/ai"; });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    assert.match(await page.$eval(".ai-tutor__source-panel-toggle small", (node) => node.textContent), /Library first · all lessons/, "the Library-first summary implied an attached lesson");
    assert.match(await page.$eval(".ai-tutor__source--open", (node) => node.textContent), /Linear Regression/, "the open lesson was not shown in Library first");
    // The box opens empty with Explain's suggestion as its placeholder
    // (#93; it used to open holding it), and one tap puts it in the box.
    assert.deepEqual(await page.$eval(".ai-tutor__composer textarea", (field) => [field.value, field.placeholder]), ["", "Explain the key ideas in this lesson with a short example and one common mistake."], "the box did not open empty with the mode's suggestion as its placeholder");
    assert.equal(await useSuggestion(page), "Explain the key ideas in this lesson with a short example and one common mistake.");
    await page.$eval(sendSelector, (button) => button.click());
    await page.waitForFunction((count) => document.querySelectorAll(".ai-tutor__message--assistant:not(.ai-tutor__message--streaming)").length >= count && !document.querySelector(".ai-tutor__message--streaming"), { timeout: 15_000 }, turns + 1);
    const lessonContext = String(calls.respond.at(-1).body.context);
    const lessonBlocks = [...lessonContext.matchAll(/^\[S\d+\] ([^\n]*)/gm)].map((match) => match[1]);
    assert.match(lessonBlocks[0] || "", /Linear Regression/, `the open lesson did not lead the Library-first evidence: ${JSON.stringify(lessonBlocks)}`);
    assert.ok(lessonBlocks.filter((title) => /Linear Regression/.test(title)).length >= 4, `too few open-lesson passages were attached: ${JSON.stringify(lessonBlocks)}`);
    await clickByText(page, ".ai-tutor__message--assistant:last-of-type .ai-tutor__message-actions button", "Approach");
    assert.match(await page.$eval(".ai-tutor__message--assistant:last-of-type .ai-tutor__approach", (node) => node.textContent), /from the open lesson/i, "the Approach panel did not disclose the reserved open-lesson passages");

    // Choose sources lists the whole catalog and loads a lesson when ticked.
    await page.click(".ai-tutor__source-panel-toggle");
    await clickByText(page, ".ai-tutor__source-modes button", "Choose sources");
    assert.ok((await page.$$(".ai-tutor__source-list .ai-tutor__source")).length >= 143, "Choose sources did not list the full library");
    await page.type(".ai-tutor__source-tools input", "logistic");
    await page.waitForFunction(() => [...document.querySelectorAll(".ai-tutor__source-list .ai-tutor__source strong")].some((node) => /Logistic Regression/.test(node.textContent)));
    await page.$eval(".ai-tutor__source-list .ai-tutor__source input", (input) => input.click());
    await page.waitForFunction(() => /characters/.test(document.querySelector(".ai-tutor__source-list .ai-tutor__source")?.textContent || ""), { timeout: 10_000 });
    assert.equal(await page.$eval(".ai-tutor__count", (node) => node.textContent), "2/8", "a ticked catalog lesson was not attached");
    await page.$eval(".ai-tutor__source-tools input", (input) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "zzqq-no-such-lesson");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.match(await page.$eval(".ai-tutor__empty-filter", (node) => node.textContent), /No lessons match/, "an empty source filter showed no message");
  } finally {
    await singleTabContext.close();
  }

  // Tutor lifecycle (issue #56). A Reader "Ask AI" excerpt is applied once,
  // never overwrites an unsent draft, and lands focused in view; the draft and
  // the engine choice survive route changes; leaving mid-answer leaves a
  // visible incomplete turn that never reaches model memory; flashcard adds
  // report duplicates honestly; a configuration refresh keeps the learner's
  // one-request web permission.
  const lifecycleContext = await browser.createBrowserContext();
  try {
    const page = await lifecycleContext.newPage();
    await page.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    attachDiagnostics(page, "tutor-lifecycle");
    await page.evaluateOnNewDocument(() => {
      try { localStorage.setItem("lumen.ai.local-disclosure-ack.v1", "acknowledged"); } catch { /* consent can still be given in the UI */ }
    });
    const calls = await installAiMocks(page, () => secureConfig, { responseDelayMs: 1_200 });
    const lessonId = "notes/part-05-supervised-learning/01-linear-regression.md";
    const promptValue = () => page.$eval(".ai-tutor__composer textarea", (field) => field.value);
    const setPrompt = (value) => page.$eval(".ai-tutor__composer textarea", (field, text) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);
    const waitForAnswers = (count) => page.waitForFunction((expected) => document.querySelectorAll(".ai-tutor__message--assistant:not(.ai-tutor__message--streaming)").length >= expected
      && !document.querySelector(".ai-tutor__message--streaming"), { timeout: 15_000 }, count);
    const visit = async (hash, selector) => {
      await page.evaluate((target) => { window.location.hash = target; }, hash);
      await page.waitForSelector(selector, { timeout: 15_000 });
    };
    // Fully visible between the fixed top bar and the phone's bottom bar.
    const waitForRevealedField = (selector, message) => page.waitForFunction((fieldSelector) => {
      const field = document.querySelector(fieldSelector);
      const box = field?.getBoundingClientRect();
      const top = Math.max(0, document.querySelector(".app-topbar")?.getBoundingClientRect().bottom ?? 0);
      const nav = document.querySelector(".bottom-nav");
      const bottom = nav && getComputedStyle(nav).display !== "none" ? nav.getBoundingClientRect().top : innerHeight;
      return document.activeElement === field && box.top >= top && box.bottom <= bottom;
    }, { timeout: 5_000 }, selector).catch(() => assert.fail(message));
    const askAiFromLesson = async ({ field = ".ai-tutor__composer textarea", ready = ".ai-tutor__connection--ready" } = {}) => {
      await visit(`#/read/${encodeURIComponent(lessonId)}`, ".markdown-body p");
      await page.$eval(".markdown-body", (article) => {
        const paragraph = [...article.querySelectorAll("p")].find((node) => node.textContent.trim().length > 80);
        const range = document.createRange();
        range.selectNodeContents(paragraph);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
      });
      await page.waitForFunction(() => [...document.querySelectorAll(".document-tools button")].some((button) => button.classList.contains("selection-ready") && button.textContent.includes("Ask AI")), { timeout: 5_000 });
      await clickByText(page, ".document-tools button", "Ask AI");
      await page.waitForSelector(ready, { timeout: 15_000 });
      await page.waitForFunction((selector) => document.querySelector(selector)?.value.includes("Explain this excerpt"), { timeout: 5_000 }, field);
    };

    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });

    await askAiFromLesson();
    assert.match(await promptValue(), /^Explain this excerpt from my lecture “[^”]+” in context:/, "Ask AI did not name the source lecture");
    await waitForRevealedField(".ai-tutor__composer textarea", "Ask AI did not reveal and focus the composer");
    assert.match(await page.$eval(".ai-tutor__composer-notice", (node) => node.textContent), /excerpt from “[^”]+”/, "Ask AI did not tell the learner which lecture the excerpt came from");
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(1);
    await visit("#/library", ".library-page");
    await visit("#/ai", ".ai-tutor__connection--ready");
    assert.doesNotMatch(await promptValue(), /Explain this excerpt/, "a sent Ask AI excerpt came back after the tutor remounted");

    // An unsent draft, its mode and its grounding survive a route change.
    await chooseMode(page, "Quiz");
    await page.click(".ai-tutor__source-panel-toggle");
    await clickByText(page, ".ai-tutor__source-modes button", "No library");
    const draft = "My unsent draft about ridge penalties";
    await setPrompt(draft);
    await visit("#/library", ".library-page");
    await visit("#/ai", ".ai-tutor__connection--ready");
    assert.equal(await promptValue(), draft, "an unsent draft was lost on a route change");
    assert.equal(await activeMode(page), "Quiz", "the draft's mode was lost on a route change");
    assert.match(await page.$eval(".ai-tutor__source-panel-toggle small", (node) => node.textContent), /^No library/, "the draft's grounding was lost on a route change");

    // A new excerpt is added below the learner's draft, not over it.
    await askAiFromLesson();
    const combined = await promptValue();
    assert.ok(combined.startsWith(draft) && combined.includes("Explain this excerpt from my lecture"), `Ask AI overwrote the learner's draft: ${combined.slice(0, 200)}`);
    assert.match(await page.$eval(".ai-tutor__composer-notice", (node) => node.textContent), /unsent question was kept/i);

    // Leaving mid-answer records the interrupted turn visibly; it is never
    // sent back to the model as memory. No library shows the source-free wait.
    await chooseMode(page, "Explain");
    const interruptedPrompt = "Lifecycle check: explain weight decay.";
    await setPrompt(interruptedPrompt);
    const answersBefore = await page.$$eval(".ai-tutor__message--assistant", (nodes) => nodes.length);
    await page.$eval(sendSelector, (button) => button.click());
    await page.waitForSelector(".ai-tutor__message--streaming", { timeout: 5_000 });
    assert.match(await page.$eval(".ai-tutor__stream-actions", (node) => node.textContent), /Waiting for the first token/, "a No-library request did not show the source-free waiting text");
    await visit("#/library", ".library-page");
    const interruptDeadline = Date.now() + 8_000;
    let interruptedStored = null;
    while (Date.now() < interruptDeadline && !interruptedStored) {
      interruptedStored = (await readProfile(page))?.aiTutorHistory?.find((message) => message.role === "assistant" && message.incomplete === true) || null;
      if (!interruptedStored) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(interruptedStored, "leaving mid-answer did not record the interrupted turn");
    await visit("#/ai", ".ai-tutor__connection--ready");
    await page.waitForFunction((count) => document.querySelectorAll(".ai-tutor__message--assistant").length > count, { timeout: 5_000 }, answersBefore);
    const roles = await page.$$eval(".ai-tutor__messages > .ai-tutor__message", (nodes) => nodes.map((node) => node.classList.contains("ai-tutor__message--user") ? "user" : "assistant"));
    assert.equal(roles.filter((role) => role === "user").length, roles.filter((role) => role === "assistant").length, `leaving mid-answer left an unanswered question: ${roles.join(",")}`);
    assert.match(await page.$eval(".ai-tutor__messages > .ai-tutor__message:last-child", (node) => node.textContent), /Stopped early/, "the interrupted answer was not marked incomplete");
    await setPrompt("Lifecycle follow-up: what does weight decay penalize?");
    const requestsBefore = calls.respond.length;
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(answersBefore + 2);
    const followUp = calls.respond[requestsBefore]?.body;
    assert.ok(followUp, "the follow-up request was not sent");
    assert.equal(JSON.stringify(followUp.history).includes("interrupted"), false, "an interrupted placeholder was sent to the model as memory");
    assert.equal(followUp.history.some((message) => message.content.includes(interruptedPrompt)), false, "an unanswered question was sent to the model as memory");

    // Flashcards: success is reflected on the button; duplicates are reported
    // as already in Review, never as a failure.
    await chooseMode(page, "Flashcards");
    await useSuggestion(page);
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(answersBefore + 3);
    await page.waitForSelector(".ai-tutor__flashcards", { timeout: 8_000 });
    const addCards = () => page.$$eval(".ai-tutor__flashcards", (nodes) => [...nodes.at(-1).querySelectorAll("button")].find((button) => /to review|in review/i.test(button.textContent))?.click());
    await addCards();
    await page.waitForSelector(".ai-tutor__draft-status.is-saved", { timeout: 8_000 });
    assert.match(await page.$$eval(".ai-tutor__flashcards", (nodes) => nodes.at(-1).querySelector(".ai-tutor__button--primary").textContent), /Added to Review/, "the add button did not reflect success");
    await addCards();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await page.$(".ai-tutor__draft-status.is-error"), null, "a repeated add reported a failure");
    await setPrompt("Create the same flashcards again.");
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(answersBefore + 4);
    await page.waitForFunction(() => document.querySelectorAll(".ai-tutor__flashcards").length >= 2, { timeout: 8_000 });
    await addCards();
    await page.waitForSelector(".ai-tutor__draft-status.is-exists", { timeout: 8_000 });
    assert.match(await page.$eval(".ai-tutor__draft-status.is-exists", (node) => node.textContent), /Already in Review/, "duplicate cards were not reported as already in Review");
    assert.equal(await page.$(".ai-tutor__draft-status.is-error"), null, "duplicate cards were reported as a failure");
    assert.equal((await readProfile(page)).reviewItems.filter((item) => (item.tags || []).includes("ai-draft")).length, flashcardData.cards.length, "duplicate flashcards were saved twice");

    // A configuration refresh keeps the armed one-request web permission.
    await chooseMode(page, "Explain");
    await clickByText(page, ".ai-tutor__source-modes button", "Library first");
    await withOptions(page, () => page.$eval(".ai-tutor__web-search input", (input) => input.click()));
    const configChecks = calls.config.length;
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 8_000 }).catch(async (error) => {
      error.message += `\nPage: ${await page.evaluate(() => `${location.hash} ${document.querySelector(".ai-tutor__connection")?.className || "no tutor"} ${document.body.innerText.slice(0, 600)}`)}\nRuntime errors: ${runtimeErrors.join(" | ") || "none"}`;
      throw error;
    });
    await clickByText(page, ".ai-tutor__connection button", "Refresh");
    await page.waitForFunction(() => document.querySelector(".ai-tutor__connection--ready"), { timeout: 8_000 });
    assert.ok(calls.config.length > configChecks, "Refresh did not recheck the server");
    await withOptions(page, async () => {
      assert.equal(await page.$eval(".ai-tutor__web-search input", (input) => input.checked), true, "a configuration refresh silently withdrew the learner's web permission");
      await page.$eval(".ai-tutor__web-search input", (input) => input.click());
    });

    // The engine choice is remembered across route changes.
    await page.$eval('[data-ai-engine-option="phone-local"]', (button) => button.click());
    await page.waitForFunction(() => document.querySelector(".ai-learning-studio")?.dataset.aiEngine === "phone-local");
    await visit("#/library", ".library-page");
    await visit("#/ai", ".ai-learning-studio");
    assert.equal(await page.$eval(".ai-learning-studio", (node) => node.dataset.aiEngine), "phone-local", "the engine choice reset on a route change");
    // Ask AI reaches On-device Lite too, and its composer stays in view while
    // the device panel above it finishes loading.
    await askAiFromLesson({ field: ".phone-tutor textarea", ready: ".phone-tutor textarea" });
    assert.match(await page.$eval(".phone-tutor textarea", (field) => field.value), /^Explain this excerpt from my lecture “[^”]+” in context:/, "Ask AI did not name the lecture in On-device Lite");
    await waitForRevealedField(".phone-tutor textarea", "Ask AI did not reveal and focus the On-device composer");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await waitForRevealedField(".phone-tutor textarea", "the On-device composer slid out of view after Ask AI");
    // Without a selection the question is about the lecture.
    await visit(`#/read/${encodeURIComponent(lessonId)}`, ".markdown-body p");
    const lessonTitle = await page.$eval(".markdown-body h1", (heading) => heading.textContent.trim());
    await clickByText(page, ".document-tools button", "Ask AI");
    await page.waitForSelector(".phone-tutor textarea", { timeout: 15_000 });
    await page.waitForFunction((text) => document.querySelector(".phone-tutor textarea").value === text, { timeout: 5_000 }, `Explain the main ideas of the lecture “${lessonTitle}”.`)
      .catch(async () => assert.fail(`Ask AI without a selection left “${await page.$eval(".phone-tutor textarea", (field) => field.value)}” in On-device Lite`));
    await page.$eval('[data-ai-engine-option="mac-local"]', (button) => button.click());
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
  } finally {
    await lifecycleContext.close();
  }

  // Keyboard and screen-reader flow (issue #56): focus never falls to <body>
  // after Generate, completion, Stop or Clear; progress is announced once per
  // phase in one persistent region and the elapsed counter is not live; wide
  // tables and equations are keyboard-scrollable; the grounding radiogroup
  // moves with arrow keys; answers never extend the page with blank space;
  // Clear uses an in-app dialog that traps and restores focus.
  const keyboardContext = await browser.createBrowserContext();
  try {
    const page = await keyboardContext.newPage();
    await page.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    attachDiagnostics(page, "tutor-keyboard");
    await page.evaluateOnNewDocument(() => {
      try { localStorage.setItem("lumen.ai.local-disclosure-ack.v1", "acknowledged"); } catch { /* consent can still be given in the UI */ }
    });
    await installSlowStream(page);
    const wideAnswer =(citation) => `## Wide evidence\n\nRepeated holdout inspection leaks information. [${citation}]\n\n| Signal | Risk | Mitigation that is deliberately long | Owner |\n| --- | --- | --- | --- |\n| Repeated inspection | Optimistic estimate | Freeze every choice before the final look | Evaluation lead |\n\n$$\n\\hat{w} = \\arg\\min_w \\sum_{i=1}^{n}(y_i - x_i^T w)^2 + \\lambda \\lVert w \\rVert_2^2 + \\gamma \\lVert w \\rVert_1 + \\text{a deliberately long tail term}\n$$\n\nDone.`;
    await installAiMocks(page, () => secureConfig, { responseDelayMs: 900, answerText: wideAnswer });
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    const setPrompt = (value) => page.$eval(".ai-tutor__composer textarea", (field, text) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);
    const activeElement = () => page.evaluate(() => {
      const node = document.activeElement;
      return { tag: node?.tagName || "", className: String(node?.className || ""), text: node?.textContent?.replace(/\s+/g, " ").trim().slice(0, 60) || "", label: node?.getAttribute?.("aria-label") || "" };
    });
    const announcement = () => page.$eval(".ai-tutor > p.visually-hidden[role='status']", (node) => node.textContent.trim());

    // On a touch screen Return stays a new line; Send is the button. No
    // keyboard hint is shown there.
    assert.equal(await page.$(".ai-tutor__key-hint"), null, "a phone showed the keyboard hint");
    await setPrompt("Phone line");
    await page.$eval(".ai-tutor__composer textarea", (field) => { field.focus(); field.setSelectionRange(field.value.length, field.value.length); });
    await page.keyboard.press("Enter");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await page.$eval(".ai-tutor__composer textarea", (field) => field.value), "Phone line\n", "Return did not start a new line on a phone");
    assert.equal(await page.$(".ai-tutor__message--streaming"), null, "Return sent the question on a phone");

    await setPrompt("Keyboard check: why does repeated holdout inspection leak information?");
    await page.$eval(sendSelector, (button) => button.focus());
    await page.keyboard.press("Enter");
    await page.waitForSelector(".ai-tutor__message--streaming", { timeout: 5_000 });
    await page.waitForFunction(() => /Stop generating/.test(document.activeElement?.textContent || ""), { timeout: 3_000 }).catch(() => assert.fail("Generate did not move focus to Stop"));
    assert.equal(await page.$eval(".ai-tutor__stream-status", (node) => node.getAttribute("role") || node.getAttribute("aria-live")), null, "the elapsed-time line is still a live region");
    assert.equal(await page.$eval(".ai-tutor__stream-status small", (node) => node.getAttribute("aria-hidden")), "true", "the elapsed seconds are exposed to screen readers");
    assert.equal(await page.$$eval(".ai-tutor__message--streaming [aria-live], .ai-tutor__message--streaming [role='status']", (nodes) => nodes.length), 0, "a live region remained inside the busy streaming answer");
    assert.equal(await page.$eval(".ai-tutor__message--streaming", (node) => node.getAttribute("aria-busy")), "true");
    await page.waitForFunction(() => !document.querySelector(".ai-tutor__message--streaming") && document.querySelector(".ai-tutor__message--assistant"), { timeout: 10_000 });
    await page.waitForFunction(() => document.activeElement?.matches?.(".ai-tutor__message--assistant[data-message-id]"), { timeout: 3_000 }).catch(async () => assert.fail(`completion left focus on ${JSON.stringify(await activeElement())}`));
    assert.match(await announcement(), /answer ready/i, "completion was not announced");

    // Wide content: focusable, named scroll regions; KaTeX's hidden MathML is
    // not an extra invisible Tab stop; the page gains no blank scroll area.
    const regions = await page.$$eval(".ai-tutor__message--assistant .ai-tutor__scroll", (nodes) => nodes.map((node) => ({ tabindex: node.getAttribute("tabindex"), role: node.getAttribute("role"), label: node.getAttribute("aria-label"), overflows: node.scrollWidth > node.clientWidth })));
    assert.deepEqual(regions.map((region) => region.label), ["Table, scrolls sideways", "Equation, scrolls sideways"], `wide table/equation regions were not named: ${JSON.stringify(regions)}`);
    assert.ok(regions.every((region) => region.overflows && region.tabindex === "0" && region.role === "group"), `overflowing regions were not keyboard-scrollable: ${JSON.stringify(regions)}`);
    assert.deepEqual(await page.$$eval(".ai-tutor .katex-mathml math", (nodes) => [...new Set(nodes.map((node) => getComputedStyle(node).overflowX))]), ["visible"], "KaTeX's hidden MathML copy became a focusable scroller");
    const extent = await page.evaluate(() => ({ document: document.documentElement.scrollHeight, app: Math.ceil(document.querySelector(".app-main").getBoundingClientRect().bottom + scrollY) }));
    assert.ok(extent.document <= extent.app + 2, `the conversation extended the page with blank space: ${JSON.stringify(extent)}`);
    const rows = await page.$$eval(".ai-tutor__message-actions", (nodes) => nodes.map((node) => node.scrollWidth - node.clientWidth));
    assert.ok(rows.every((overflow) => overflow <= 1), `answer actions were hidden in a sideways scroller: ${rows}`);
    const chips = await page.$$eval(".ai-tutor__message-meta > span", (nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().height)));
    assert.ok(chips.every((height) => height <= 24), `message meta chips broke mid-word: ${chips}`);

    // Grounding radiogroup: one Tab stop; arrows move and select. The
    // finished answer's smooth reveal settles before the pointer click.
    await settleScroll(page);
    await page.click(".ai-tutor__source-panel-toggle");
    await page.waitForSelector(".ai-tutor__context.is-open", { timeout: 3_000 });
    assert.equal(await page.$$eval(".ai-tutor__source-modes [role='radio']", (nodes) => nodes.filter((node) => node.tabIndex === 0).length), 1, "the grounding radiogroup has more than one Tab stop");
    await page.$eval(".ai-tutor__source-modes [aria-checked='true']", (node) => node.focus());
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.$eval(".ai-tutor__source-modes [aria-checked='true'] strong", (node) => node.textContent), "Current lesson", "ArrowDown did not select the next grounding scope");
    assert.equal((await activeElement()).text.startsWith("Current lesson"), true, "ArrowDown did not move focus with the selection");
    await page.keyboard.press("Home");
    assert.equal(await page.$eval(".ai-tutor__source-modes [aria-checked='true'] strong", (node) => node.textContent), "Library first", "Home did not select the first grounding scope");

    // A learner who scrolls the page away while an answer streams is not
    // pulled back, during or after it (TFEAT-08). "Jump to latest" is offered
    // meanwhile, and "Answer ready" once it lands out of view.
    await setPrompt("Keyboard check: stream this answer slowly.");
    // The answer completes only once "Jump to latest" has been read: its
    // 1.5 s of text once ended inside the windows below (#138).
    await page.evaluate(() => {
      window.__lumenAuditRelease = {};
      window.__lumenAuditSlowStream = { paragraphs: 40, holdComplete: true };
    });
    await page.$eval(sendSelector, (button) => button.click());
    await page.waitForFunction(() => /characters received/.test(document.querySelector(".ai-tutor__stream-actions")?.textContent || ""), { timeout: 8_000 });
    // The learner scrolls the page back to the top (a wheel gesture, then the
    // scroll itself; emulated touch viewports ignore synthetic wheel scrolling).
    await page.evaluate(() => {
      window.dispatchEvent(new WheelEvent("wheel", { deltaY: -600 }));
      window.scrollTo({ top: 0, behavior: "instant" });
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    const scrolledTo = await page.evaluate(() => scrollY);
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.ok(await page.evaluate(() => scrollY) <= scrolledTo + 2, "streaming pulled the page back after the learner scrolled away");
    const pillText = () => page.$eval(".ai-tutor__jump", (node) => node.textContent.trim()).catch(() => "");
    // The window above only proves nothing pulled the page back; the pill
    // itself is awaited, not assumed to have rendered within it (#138).
    await page.waitForFunction(() => document.querySelector(".ai-tutor__jump")?.textContent.trim() === "Jump to latest" || !document.querySelector(".ai-tutor__message--streaming"), { timeout: 10_000 }).catch(() => {});
    assert.equal(await pillText(), "Jump to latest", "no Jump to latest was offered while the learner read elsewhere");
    assert.deepEqual(await page.$eval(".ai-tutor__jump", (node) => ({ role: node.getAttribute("role"), live: node.getAttribute("aria-live"), tall: node.getBoundingClientRect().height >= 44 })), { role: null, live: null, tall: true }, "the jump pill was a live region or too small to tap");
    await page.evaluate(() => { window.__lumenAuditRelease.complete = true; });
    await page.waitForFunction(() => !document.querySelector(".ai-tutor__message--streaming"), { timeout: 15_000 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.ok(await page.evaluate(() => scrollY) <= scrolledTo + 2, "completion scrolled a learner who had scrolled away");
    await page.waitForFunction(() => document.querySelector(".ai-tutor__jump")?.textContent.trim() === "Answer ready", { timeout: 5_000 }).catch(() => {});
    assert.equal(await pillText(), "Answer ready", "a finished answer out of view was not offered");
    // From the keyboard, the pill takes focus to the new answer.
    await page.$eval(".ai-tutor__jump", (button) => button.focus());
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement?.matches?.(".ai-tutor__message--assistant[data-message-id]") && document.activeElement === [...document.querySelectorAll(".ai-tutor__message--assistant[data-message-id]")].at(-1), { timeout: 3_000 }).catch(async () => assert.fail(`Answer ready did not focus the new answer: ${JSON.stringify(await activeElement())}`));
    assert.equal(await page.$(".ai-tutor__jump"), null, "the pill stayed after it was used");
    await settleScroll(page);
    const answerTop = await page.evaluate(() => document.activeElement.getBoundingClientRect().top);
    assert.ok(answerTop >= 0 && answerTop < 852 * 0.66, `Answer ready did not bring the answer's start into view: ${answerTop}`);

    // Phones scroll the page (issue #57): while an answer streams its end
    // stays just above the docked composer. A learner who scrolls up stays
    // there; "Jump to latest" brings the end back, at once under reduced
    // motion, and following resumes.
    const endGap = () => page.evaluate(() => Math.round(document.querySelector(".ai-tutor__composer").getBoundingClientRect().top - document.querySelector(".ai-tutor__conversation-end").getBoundingClientRect().bottom));
    // Following trails each new delta by one frame, so "kept in view" means
    // the end returns just above the composer, not that every sample is.
    const waitForEndAboveComposer = (message) => page.waitForFunction(() => {
      const gap = document.querySelector(".ai-tutor__composer").getBoundingClientRect().top - document.querySelector(".ai-tutor__conversation-end").getBoundingClientRect().bottom;
      return gap >= -2 && gap <= 60;
    }, { timeout: 2_000, polling: "raf" }).catch(async () => assert.fail(`${message}: ${await endGap()}`));
    await setPrompt("Keyboard check: stream a long answer on a phone.");
    // Held open, with text still arriving, until following has been
    // checked: under load 110 paragraphs could end first (#138).
    await page.evaluate(() => {
      window.__lumenAuditRelease = {};
      window.__lumenAuditSlowStream = { paragraphs: 110, holdComplete: true, drip: true };
    });
    await page.$eval(sendSelector, (button) => button.click());
    await page.waitForFunction(() => /characters received/.test(document.querySelector(".ai-tutor__stream-actions")?.textContent || "") && document.querySelector(".ai-tutor__message--streaming").getBoundingClientRect().height > 900, { timeout: 8_000 });
    await waitForEndAboveComposer("the streaming answer's end was not kept just above the composer");
    await page.evaluate(() => {
      window.dispatchEvent(new WheelEvent("wheel", { deltaY: -500 }));
      window.scrollBy({ top: -500, behavior: "instant" });
    });
    await page.waitForFunction(() => document.querySelector(".ai-tutor__jump")?.textContent.includes("Jump to latest"), { timeout: 3_000 }).catch(() => assert.fail("no Jump to latest after scrolling up mid-stream"));
    const readingAt = await page.evaluate(() => scrollY);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.ok(await page.evaluate(() => scrollY) <= readingAt + 2, "new text pulled the page back down after the learner scrolled up");
    await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
    await page.click(".ai-tutor__jump");
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    // Under reduced motion the jump is instant: two frames later the end is
    // at most one new delta below the composer, not a smooth scroll away.
    const jumpedGap = await endGap();
    assert.ok(jumpedGap >= -200 && jumpedGap <= 60, `Jump to latest did not bring the end above the composer at once: ${jumpedGap}`);
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("ai-tutor__message--streaming")), true, "Jump to latest left focus behind");
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.ok(await page.$(".ai-tutor__message--streaming"), "the long stream finished before following could be checked");
    await waitForEndAboveComposer("following did not resume after Jump to latest");
    assert.equal(await page.$(".ai-tutor__jump"), null, "Jump to latest came back while following");
    await page.evaluate(() => { window.__lumenAuditRelease.complete = true; });
    await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);
    await page.waitForFunction(() => !document.querySelector(".ai-tutor__message--streaming"), { timeout: 15_000 });

    // Wider screens keep the conversation's own scroller (phones scroll the
    // page). Inside it, a learner who scrolls back up while text streams
    // stays there; scrolling back to the end resumes following. Touch and
    // mobile emulation stay on, so the page is not reloaded.
    await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    await setPrompt("Keyboard check: stream a longer answer.");
    // Held open, with text still arriving, until both checks below have
    // run: a stream that ended first left nothing to stay put against or
    // to follow, so the checks passed without testing anything (#138).
    await page.evaluate(() => {
      window.__lumenAuditRelease = {};
      window.__lumenAuditSlowStream = { paragraphs: 110, holdComplete: true, drip: true };
    });
    await page.$eval(sendSelector, (button) => button.click());
    await page.waitForFunction(() => {
      const surface = document.querySelector(".ai-tutor__conversation");
      return /characters received/.test(document.querySelector(".ai-tutor__stream-actions")?.textContent || "") && surface.scrollHeight > surface.clientHeight + 300;
    }, { timeout: 8_000 });
    await page.$eval(".ai-tutor__conversation", (surface) => { surface.scrollTop = 0; });
    // The window bounds "stays there" while text keeps arriving; the pill
    // is awaited after it, not assumed to have rendered within it (#138).
    await new Promise((resolve) => setTimeout(resolve, 700));
    await page.waitForFunction(() => document.querySelector(".ai-tutor__jump")?.textContent.includes("Jump to latest"), { timeout: 5_000 }).catch(() => {});
    const readBack = await page.$eval(".ai-tutor__conversation", (surface) => ({ top: surface.scrollTop, streaming: Boolean(document.querySelector(".ai-tutor__message--streaming")), pill: document.querySelector(".ai-tutor__jump")?.textContent.trim() || "" }));
    assert.equal(readBack.streaming, true, "the long stream finished before the scroll-back check could run");
    assert.ok(readBack.top < 60, `streaming pulled the conversation back down after the learner scrolled up: ${JSON.stringify(readBack)}`);
    assert.equal(readBack.pill, "Jump to latest", "the conversation scroller offered no Jump to latest");
    // Following is judged once the answer has grown by twice the tolerance
    // below since the learner came back, so a scroller that stayed put
    // would be left that far behind; not after a guessed half second in
    // which little text may have arrived (#138).
    const heightAtEnd = await page.$eval(".ai-tutor__conversation", (surface) => {
      surface.scrollTop = surface.scrollHeight;
      return surface.scrollHeight;
    });
    const grew = await page.waitForFunction((before) => document.querySelector(".ai-tutor__conversation").scrollHeight >= before + 320, { timeout: 10_000 }, heightAtEnd).then(() => true, () => false);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const resumed = await page.$eval(".ai-tutor__conversation", (surface) => ({ gap: surface.scrollHeight - surface.scrollTop - surface.clientHeight, streaming: Boolean(document.querySelector(".ai-tutor__message--streaming")) }));
    assert.ok(grew && resumed.streaming, `the long stream stopped growing before following could be checked: ${JSON.stringify(resumed)}`);
    assert.ok(resumed.gap < 160, `scrolling back to the end did not resume following: ${JSON.stringify(resumed)}`);
    await page.evaluate(() => { window.__lumenAuditRelease.complete = true; });
    await page.waitForFunction(() => !document.querySelector(".ai-tutor__message--streaming"), { timeout: 15_000 });
    await page.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });

    // A learner's own Stop is a neutral note that receives focus. The answer
    // streams slowly so the Stop cannot race its completion on a busy host.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await setPrompt("Keyboard check: stop this one.");
    // Held open until Stop ends it, so Stop never races the completion.
    await page.evaluate(() => {
      window.__lumenAuditRelease = {};
      window.__lumenAuditSlowStream = { paragraphs: 40, holdComplete: true };
    });
    await page.$eval(sendSelector, (button) => button.focus());
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => /Stop generating/.test(document.activeElement?.textContent || ""), { timeout: 3_000 });
    await page.keyboard.press("Enter");
    await page.waitForSelector(".ai-tutor__request-note", { timeout: 5_000 });
    // Stop turns back into Send as the request ends; that same activation
    // must not then submit the question again.
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(await page.$(".ai-tutor__message--streaming"), null, "Stop sent the stopped question again");
    assert.ok(await page.$(".ai-tutor__request-note"), "Stop sent the stopped question again");
    assert.equal(await page.$(".ai-tutor__request-error"), null, "a learner's own Stop was shown as an error");
    assert.equal(await page.$eval(".ai-tutor__request-note", (node) => node.getAttribute("role")), null, "the Stop note was an assertive alert");
    assert.equal((await activeElement()).className.includes("ai-tutor__request-note"), true, "Stop left focus on <body>");
    assert.match(await announcement(), /Generation stopped/);
    // A phase from the stopped request must not be announced after it.
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.match(await announcement(), /Generation stopped/, "a stale phase replaced the stop announcement");

    // New topic (which clears) asks in an in-app dialog: focus starts on
    // Cancel, Tab stays among its three choices, Escape restores focus to
    // New topic, confirming clears and focuses the tutor heading.
    await page.$eval(".ai-tutor__new-topic", (button) => button.focus());
    await page.keyboard.press("Enter");
    await page.waitForSelector(".tutor-dialog[role='alertdialog'][aria-modal='true']", { timeout: 3_000 });
    assert.equal((await activeElement()).text, "Cancel", "the confirmation did not focus its safe choice");
    assert.deepEqual(await page.$$eval(".tutor-dialog button", (nodes) => nodes.map((node) => node.textContent)), ["Cancel", "Export, then clear", "Clear conversation"]);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.equal((await activeElement()).text, "Cancel", "Tab escaped the confirmation dialog");
    await page.keyboard.type("?");
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await page.$(".shortcuts-dialog"), null, "“?” opened the shortcut sheet under the New topic dialog");
    assert.equal((await activeElement()).text, "Cancel", "“?” moved focus out of the New topic dialog");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".tutor-dialog", { hidden: true });
    assert.equal((await activeElement()).text, "New topic", "cancelling did not return focus to New topic");
    assert.ok((await page.$$(".ai-tutor__message")).length > 0, "cancelling the confirmation cleared the conversation");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".tutor-dialog");
    await clickByText(page, ".tutor-dialog button", "Clear conversation");
    await page.waitForFunction(() => !document.querySelector(".ai-tutor__message"), { timeout: 5_000 });
    assert.equal((await activeElement()).tag, "H2", "Clear left focus on <body>");
    await waitForStoredHistory(page, "empty");
  } finally {
    await keyboardContext.close();
  }

  // Phone-first layout (issue #57): the docked composer keeps the question
  // box and Send in view, above the bottom navigation, on first load, with a
  // long draft, while an answer streams and after it; the page never scrolls
  // sideways; below 981px the page is the only vertical scroller.
  const layoutViewports = [
    { name: "phone", width: 393, height: 852, isMobile: true, hasTouch: true },
    { name: "small-phone", width: 320, height: 640, isMobile: true, hasTouch: true },
    { name: "phone-se", width: 375, height: 667, isMobile: true, hasTouch: true },
    { name: "tablet", width: 820, height: 1180, isMobile: true, hasTouch: true },
    { name: "desktop", width: 1280, height: 800, isMobile: false, hasTouch: false },
  ];
  for (const viewport of layoutViewports) {
    const layoutContext = await browser.createBrowserContext();
    try {
      const page = await layoutContext.newPage();
      await page.setViewport({ ...viewport, deviceScaleFactor: 1 });
      attachDiagnostics(page, `layout-${viewport.name}`);
      await page.evaluateOnNewDocument(() => {
        try { localStorage.setItem("lumen.ai.local-disclosure-ack.v1", "acknowledged"); } catch { /* consent can still be given in the UI */ }
      });
      await installAiMocks(page, () => secureConfig, { responseDelayMs: 1_200 });
      await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
      await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
      const setLayoutPrompt = (value) => page.$eval(".ai-tutor__composer textarea", (field, text) => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, text);
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }, value);
      const checkLayout = async (state) => {
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const layout = await page.evaluate(() => {
          const box = (selector) => document.querySelector(selector)?.getBoundingClientRect();
          const span = (rect) => [Math.round(rect.top), Math.round(rect.bottom)];
          const nav = document.querySelector(".bottom-nav");
          const conversation = document.querySelector(".ai-tutor__conversation");
          return {
            field: span(box(".ai-tutor__composer textarea")),
            send: span(box(".ai-tutor__send")),
            navTop: Math.round(nav && getComputedStyle(nav).display !== "none" ? nav.getBoundingClientRect().top : innerHeight),
            topbar: Math.round(Math.max(0, box(".app-topbar")?.bottom ?? 0)),
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth,
            narrow: matchMedia("(max-width: 980px)").matches,
            nestedScroll: conversation.scrollHeight - conversation.clientHeight,
            reason: (() => {
              const node = document.querySelector(".ai-tutor__disabled-reason");
              const rect = node.getBoundingClientRect();
              return { text: node.textContent, drawn: rect.height > 1 && rect.width > 1, span: span(rect), linked: document.querySelector(".ai-tutor__send").getAttribute("aria-describedby")?.split(" ").includes(node.id) === true };
            })(),
          };
        });
        const inView = ([top, bottom]) => top >= layout.topbar - 1 && bottom <= layout.navTop + 1;
        assert.ok(inView(layout.field) && inView(layout.send), `${viewport.name} ${state}: the question box or Send left the visible area: ${JSON.stringify(layout)}`);
        assert.equal(layout.scrollWidth, layout.innerWidth, `${viewport.name} ${state}: the page scrolls sideways`);
        if (layout.narrow) assert.ok(layout.nestedScroll <= 1, `${viewport.name} ${state}: the conversation became a nested scroller: ${JSON.stringify(layout)}`);
        return layout;
      };
      await checkLayout("first load");
      // Suggested starts (TFEAT-04) on a fresh profile stay inside the page
      // and, at its bottom, clear of the docked composer.
      await page.waitForSelector(".ai-tutor__starter", { timeout: 5_000 });
      const starterFit = await page.evaluate(() => {
        const inside = [...document.querySelectorAll(".ai-tutor__starter")].every((node) => {
          const rect = node.getBoundingClientRect();
          return rect.left >= -1 && rect.right <= innerWidth + 1 && rect.height >= 48;
        });
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
        const last = [...document.querySelectorAll(".ai-tutor__starter")].at(-1).getBoundingClientRect();
        const dock = document.querySelector(".ai-tutor__composer");
        const dockTop = getComputedStyle(dock).position === "sticky" ? dock.getBoundingClientRect().top : Number.POSITIVE_INFINITY;
        window.scrollTo({ top: 0, behavior: "instant" });
        return { inside, clearOfDock: last.bottom <= dockTop + 1 };
      });
      assert.deepEqual(starterFit, { inside: true, clearOfDock: true }, `${viewport.name}: suggested starts overflowed or sat behind the docked composer`);
      await setLayoutPrompt(Array.from({ length: 8 }, (_, line) => `Line ${line + 1} of a long draft about ridge and lasso penalties.`).join("\n"));
      await checkLayout("long draft");
      await setLayoutPrompt("Layout check: why does repeated holdout inspection leak information?");
      // A double tap on Send must not land on the Stop it turns into. The
      // app ignores a Stop tap within 500 ms of the request starting. Two
      // page.click calls are two sets of round trips, which a loaded runner
      // spaced past that guard, so the second tap was a real Stop (#138).
      // Both taps' mouse events go out together, as a learner's do.
      const sendTarget = await page.$eval(".ai-tutor__send", (button) => {
        button.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
        const box = button.getBoundingClientRect();
        return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      });
      const tapSession = await page.createCDPSession();
      try {
        await tapSession.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...sendTarget });
        await Promise.all([1, 2].flatMap((clickCount) => ["mousePressed", "mouseReleased"].map((type) => tapSession.send("Input.dispatchMouseEvent", { type, ...sendTarget, button: "left", clickCount }))));
      } finally {
        await tapSession.detach();
      }
      await page.waitForSelector(".ai-tutor__message--streaming", { timeout: 5_000 });
      await checkLayout("streaming");
      await page.waitForFunction(() => !document.querySelector(".ai-tutor__message--streaming") && document.querySelector(".ai-tutor__message--assistant"), { timeout: 10_000 });
      assert.equal(await page.$(".ai-tutor__request-note"), null, `${viewport.name}: a double tap on Send stopped the answer`);
      // An empty box needs no visible reason line in the dock (the
      // placeholder and the dimmed Send say it), but Send still names it.
      const emptyBox = await checkLayout("answer");
      assert.match(emptyBox.reason.text, /Enter a learning request/, `${viewport.name}: the empty box lost its disabled reason`);
      assert.deepEqual([emptyBox.reason.drawn, emptyBox.reason.linked], [false, true], `${viewport.name}: the empty-box reason was drawn in the dock or unlinked from Send: ${JSON.stringify(emptyBox.reason)}`);
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      await checkLayout("answer, page top");
      // A reason the learner must act on stays visible, above the navigation.
      await setLayoutPrompt("Too long. ".repeat(600));
      const tooLong = await checkLayout("prompt too long");
      assert.match(tooLong.reason.text, /Shorten the prompt|reduce it below/, `${viewport.name}: an over-long prompt gave no reason: ${JSON.stringify(tooLong.reason)}`);
      assert.ok(tooLong.reason.drawn && tooLong.reason.linked && tooLong.reason.span[1] <= tooLong.navTop + 1, `${viewport.name}: the over-long prompt's reason was hidden, unlinked or under the navigation: ${JSON.stringify(tooLong)}`);
      // A Socratic session's strip (TFEAT-05) joins the dock without pushing
      // the answer box or Send out of view.
      await setLayoutPrompt("Teach me holdout evaluation one question at a time.");
      await chooseMode(page, "Socratic");
      await page.$eval(".ai-tutor__send", (button) => button.click());
      await page.waitForFunction(() => document.querySelectorAll(".ai-tutor__message--assistant:not(.ai-tutor__message--streaming)").length >= 2 && !document.querySelector(".ai-tutor__message--streaming"), { timeout: 10_000 });
      await page.waitForSelector(".ai-tutor__composer .ai-tutor__session", { timeout: 5_000 });
      const sessionLayout = await checkLayout("socratic session");
      const stripSpan = await page.$eval(".ai-tutor__session", (node) => [Math.round(node.getBoundingClientRect().top), Math.round(node.getBoundingClientRect().bottom)]);
      assert.ok(stripSpan[0] >= sessionLayout.topbar - 1 && stripSpan[1] <= sessionLayout.navTop + 1, `${viewport.name}: the session strip left the visible area: ${JSON.stringify({ stripSpan, sessionLayout })}`);
    } finally {
      await layoutContext.close();
    }
  }

  // Large text (#57 review): at 200% text on a 320px phone a dock holding a
  // Socratic session's strip would be taller than the room above the bottom
  // navigation and hide the whole tutor, header included; it stays in the
  // page flow then, and docks again at normal size. A long draft below the
  // top of the tutor never undocks it, so typing does not move the box.
  const largeTextContext = await browser.createBrowserContext();
  try {
    const page = await largeTextContext.newPage();
    await page.setViewport({ width: 320, height: 640, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    attachDiagnostics(page, "large-text");
    await page.evaluateOnNewDocument(() => {
      try { localStorage.setItem("lumen.ai.local-disclosure-ack.v1", "acknowledged"); } catch { /* consent can still be given in the UI */ }
    });
    await installAiMocks(page, () => secureConfig);
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    await chooseMode(page, "Socratic");
    await setComposerPrompt(page, "Teach me ridge regression one question at a time.");
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(page, 1);
    await page.waitForSelector(".ai-tutor__composer .ai-tutor__session", { timeout: 5_000 });
    // The dock is re-measured a frame after the composer resizes.
    const dockBecomes = (position, message) => page.waitForFunction((expected) => getComputedStyle(document.querySelector(".ai-tutor__composer")).position === expected, { timeout: 3_000 }, position).catch(() => assert.fail(message));
    const settleFrames = () => page.evaluate(() => new Promise((resolve) => { let frames = 6; const tick = () => (frames -= 1) ? requestAnimationFrame(tick) : resolve(); requestAnimationFrame(tick); }));
    await settleFrames();
    await dockBecomes("sticky", "the composer was not docked at normal text size");
    await setComposerPrompt(page, Array.from({ length: 8 }, (_, index) => `Line ${index + 1} of a long answer about ridge penalties.`).join("\n"));
    await settleFrames();
    await dockBecomes("sticky", "typing a long draft undocked the composer");
    await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    await dockBecomes("relative", "at 200% text the composer stayed docked over the tutor");
    await settleFrames();
    assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--ai-composer-space")), "0px", "an undocked composer still reserved dock space");
    await page.evaluate(() => { window.scrollTo(0, document.querySelector(".ai-tutor__header").getBoundingClientRect().top + window.scrollY - 70); });
    assert.equal(await page.evaluate(() => document.querySelector(".ai-tutor__composer").getBoundingClientRect().top > document.querySelector(".ai-tutor__message--assistant").getBoundingClientRect().bottom), true, "at 200% text the composer covered the conversation");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320, "200% text scrolled the page sideways");
    await page.evaluate(() => { document.documentElement.style.fontSize = ""; });
    await dockBecomes("sticky", "the composer did not dock again at normal text size");
  } finally {
    await largeTextContext.close();
  }

  // Keyboard sending with a mouse or trackpad (TFEAT-10): Enter sends and
  // Shift+Enter starts a new line; Code review keeps Enter for code and
  // sends with Cmd/Ctrl+Enter; Enter never sends while an input method is
  // composing; Up arrow brings back the last question; Esc stops a running
  // answer, but first closes the options sheet.
  const desktopKeysContext = await browser.createBrowserContext();
  try {
    const page = await desktopKeysContext.newPage();
    await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
    attachDiagnostics(page, "tutor-desktop-keys");
    await page.evaluateOnNewDocument(() => {
      try { localStorage.setItem("lumen.ai.local-disclosure-ack.v1", "acknowledged"); } catch { /* consent can still be given in the UI */ }
    });
    await installSlowStream(page);
    const calls = await installAiMocks(page, () => secureConfig);
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    const field = ".ai-tutor__composer textarea";
    const setKeysPrompt = (value) => page.$eval(field, (node, text) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(node, text);
      node.dispatchEvent(new Event("input", { bubbles: true }));
      node.focus();
      node.setSelectionRange(text.length, text.length);
    }, value);
    const fieldValue = () => page.$eval(field, (node) => node.value);
    const waitForAnswerCount = (count) => page.waitForFunction((expected) => document.querySelectorAll(".ai-tutor__message--assistant:not(.ai-tutor__message--streaming)").length >= expected
      && !document.querySelector(".ai-tutor__message--streaming"), { timeout: 10_000 }, count);
    const pressWith = async (modifier, key) => {
      await page.keyboard.down(modifier);
      await page.keyboard.press(key);
      await page.keyboard.up(modifier);
    };

    // The shortcuts sheet ("?") lists the tutor's keys.
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.type("?");
    await page.waitForSelector(".shortcuts-dialog", { timeout: 5_000 });
    const tutorShortcuts = await page.$$eval(".shortcuts-dialog .shortcut-group", (groups) => groups.find((group) => group.querySelector("h3")?.textContent === "AI tutor")?.textContent || "");
    assert.match(tutorShortcuts, /Shift \+ Enter[\s\S]*⌘\/Ctrl \+ Enter[\s\S]*Esc[\s\S]*Stop the answer/, "the shortcuts sheet did not list the AI tutor keys");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".shortcuts-dialog", { hidden: true, timeout: 5_000 });

    assert.equal(await page.$eval(".ai-tutor__key-hint", (node) => node.textContent), "Enter to send · Shift+Enter for a new line", "the keyboard hint was missing on a desktop");
    assert.equal(await page.$eval(field, (node) => node.getAttribute("aria-describedby").split(" ").includes(document.querySelector(".ai-tutor__key-hint").id)), true, "the keyboard hint was not linked to the question box");

    await setKeysPrompt("Keyboard send: why does repeated holdout inspection leak information?");
    await page.keyboard.press("Enter");
    await waitForAnswerCount(1);
    assert.equal(calls.respond.length, 1, "Enter did not send exactly once");
    assert.equal(await page.evaluate((selector) => document.activeElement === document.querySelector(selector), field), true, "a keyboard send moved focus out of the question box");

    // Enter with a question that cannot be sent yet sends nothing and says
    // why in the dock, even where the reason is not drawn under the box.
    await page.click(".ai-tutor__options-toggle");
    await page.waitForSelector(".tutor-sheet", { timeout: 5_000 });
    await clickByText(page, ".tutor-sheet button", "Review again");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".tutor-sheet", { hidden: true, timeout: 5_000 });
    await page.waitForSelector(".ai-tutor__consent-card", { timeout: 5_000 });
    await setKeysPrompt("Keyboard send before the permission is ticked");
    await page.keyboard.press("Enter");
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(calls.respond.length, 1, "Enter sent the question before the local-model permission");
    assert.equal(await fieldValue(), "Keyboard send before the permission is ticked", "Enter typed a new line instead of explaining why nothing was sent");
    assert.match(await page.$eval(".ai-tutor__composer-notice", (node) => node.textContent), /acknowledge the local-model disclosure/i, "Enter gave no reason when nothing could be sent");
    await page.click(".ai-tutor__consent input");

    await setKeysPrompt("Line one");
    await pressWith("Shift", "Enter");
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(await fieldValue(), "Line one\n", "Shift+Enter did not start a new line");
    assert.equal(calls.respond.length, 1, "Shift+Enter sent the question");

    await chooseMode(page, "Code review");
    assert.match(await page.$eval(".ai-tutor__key-hint", (node) => node.textContent), /^(⌘|Ctrl\+)Enter to send · Enter for a new line$/, "the Code review hint did not name the send shortcut");
    await setKeysPrompt("Review this snippet:");
    await page.keyboard.press("Enter");
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(await fieldValue(), "Review this snippet:\n", "Enter did not start a new line in Code review");
    assert.equal(calls.respond.length, 1, "Enter sent the question in Code review");
    await page.keyboard.type("total = sum(values)");
    await pressWith("Meta", "Enter");
    await waitForAnswerCount(2);
    assert.equal(calls.respond.length, 2, "Cmd+Enter did not send in Code review");
    assert.equal(calls.respond[1].body.task, "code_review");

    await chooseMode(page, "Explain");
    await setKeysPrompt("Composing text");
    await page.$eval(field, (node) => node.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, isComposing: true })));
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(calls.respond.length, 2, "Enter sent the question while an input method was composing");

    await setKeysPrompt("");
    await page.keyboard.press("ArrowUp");
    assert.equal(await fieldValue(), "Review this snippet:\ntotal = sum(values)", "Up arrow did not bring back the last question");
    assert.equal(await activeMode(page), "Code review", "Up arrow did not restore the last question's mode");
    await chooseMode(page, "Explain");

    await setKeysPrompt("Keyboard stop: stream this one.");
    // Held open until Escape ends it: whether Escape in the sheet left the
    // answer running must not depend on how fast 2.3 s of text arrives.
    await page.evaluate(() => {
      window.__lumenAuditRelease = {};
      window.__lumenAuditSlowStream = { paragraphs: 60, holdComplete: true };
    });
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => /characters received/.test(document.querySelector(".ai-tutor__stream-actions")?.textContent || ""), { timeout: 8_000 });
    await page.$eval(".ai-tutor__options-toggle", (button) => button.click());
    await page.waitForSelector(".tutor-sheet", { timeout: 5_000 });
    await page.keyboard.press("Escape");
    await page.waitForSelector(".tutor-sheet", { hidden: true, timeout: 5_000 });
    assert.ok(await page.$(".ai-tutor__message--streaming"), "Escape in the options sheet stopped the answer");
    await page.$eval(field, (node) => node.focus());
    await page.keyboard.press("Escape");
    await page.waitForSelector(".ai-tutor__request-note", { timeout: 5_000 });
    assert.equal(await page.$(".ai-tutor__message--streaming"), null, "Escape did not stop the answer");
    assert.match(await page.$$eval(".ai-tutor__message--assistant", (nodes) => nodes.at(-1).textContent), /Stopped early/, "the stopped answer was not marked as stopped early");
    assert.match(await page.$eval(".ai-tutor > p.visually-hidden[role='status']", (node) => node.textContent), /Generation stopped/, "Escape's stop was not announced");

    // Grounded answers show staged progress (TVU-18): the steps follow the
    // library retrieval and the stream's phase events, the passages in use
    // appear once found, and each step, not each second, is announced once.
    await page.evaluate(() => {
      window.__lumenAuditAnnouncements = [];
      const region = document.querySelector(".ai-tutor > p.visually-hidden[role='status']");
      new MutationObserver(() => window.__lumenAuditAnnouncements.push(region.textContent.trim())).observe(region, { childList: true, characterData: true, subtree: true });
    });
    await setKeysPrompt("Progress check: explain the bias-variance trade-off from my notes.");
    await page.evaluate(() => {
      window.__lumenAuditRelease = {};
      window.__lumenAuditSlowStream = {
        paragraphs: 8,
        phaseDelayMs: 700,
        phases: [
          ["preparing", "Preparing the bounded local-model request."],
          ["generating", "Generating the answer with the local model."],
          ["validating", "Checking completion and grounding before finalizing the answer."],
        ],
        // Each step below is read before the stream moves past it, not
        // within the 700 ms before the next phase (#138).
        holdAfter: ["generating", "validating"],
      };
    });
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => /^Found \d+ passages?/.test(document.querySelector(".ai-tutor__progress li.is-done")?.textContent || "")
      && document.querySelector(".ai-tutor__progress li.is-active")?.textContent.includes("Drafting the answer"), { timeout: 8_000 }).catch(async () => assert.fail(`the steps did not move from finding passages to drafting: ${await page.$eval(".ai-tutor__message--streaming", (node) => node.textContent).catch(() => "no streaming answer")}`));
    assert.ok((await page.$$(".ai-tutor__progress-sources li")).length >= 1, "the passages in use were not shown while waiting");
    assert.match(await page.$eval(".ai-tutor__progress-sources li", (node) => node.textContent), /^\[S\d+\] \S/, "a source chip did not show its label and title");
    assert.equal(await page.$$eval(".ai-tutor__message--streaming [aria-live], .ai-tutor__message--streaming [role='status']", (nodes) => nodes.length), 0, "the progress steps became a live region inside the busy answer");
    const waitingCopy = await page.$eval(".ai-tutor__message--streaming", (node) => node.textContent);
    assert.doesNotMatch(waitingCopy, /Preparing your answer and checking sources/, "a waiting line repeated the progress steps");
    assert.doesNotMatch(waitingCopy, /egress/i, "the waiting state used pipeline jargon");
    await page.evaluate(() => { window.__lumenAuditRelease.generating = true; });
    await page.waitForFunction(() => document.querySelector(".ai-tutor__progress li.is-active")?.textContent.includes("Checking citations"), { timeout: 8_000 }).catch(() => assert.fail("the validating phase did not activate Checking citations"));
    await page.evaluate(() => { window.__lumenAuditRelease.validating = true; });
    await page.waitForFunction(() => !document.querySelector(".ai-tutor__message--streaming"), { timeout: 15_000 });
    const progressAnnouncements = [...new Set(await page.evaluate(() => window.__lumenAuditAnnouncements))].filter(Boolean);
    assert.ok(progressAnnouncements.some((text) => /^Found \d+ passages?\. Drafting the answer…$/.test(text)), `drafting was not announced: ${JSON.stringify(progressAnnouncements)}`);
    assert.ok(progressAnnouncements.includes("Checking citations…"), `checking was not announced: ${JSON.stringify(progressAnnouncements)}`);
    assert.equal(progressAnnouncements.some((text) => /Preparing the bounded|Generating the answer with/.test(text)), false, `stage messages were announced alongside the steps: ${JSON.stringify(progressAnnouncements)}`);
    assert.ok(progressAnnouncements.length <= 5, `progress was announced too often: ${JSON.stringify(progressAnnouncements)}`);
  } finally {
    await desktopKeysContext.close();
  }

  // Checking citations (issue #82). Live, the server reported validating in
  // the same read as the held answer and its completion, and the step never
  // drew. Here the integrated server's own stream arrives in one piece; the
  // step must be on screen, announced once, from that validating event.
  const scriptedServer = await startScriptedServer();
  const checkingScenario = await newIsolatedPage("checking-step", { mocks: { streamFrom: scriptedServer.stream } });
  try {
    const { page, calls } = checkingScenario;
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    await page.evaluate(() => {
      // One sample per drawn frame: what the step list showed, and the stage
      // line under it (the server's own phase message).
      window.__lumenAuditFrames = [];
      window.__lumenAuditAnnouncements = [];
      const region = document.querySelector(".ai-tutor > p.visually-hidden[role='status']");
      new MutationObserver(() => window.__lumenAuditAnnouncements.push(region.textContent.trim())).observe(region, { childList: true, characterData: true, subtree: true });
      const sample = () => {
        const streaming = document.querySelector(".ai-tutor__message--streaming");
        window.__lumenAuditFrames.push(streaming ? {
          active: streaming.querySelector(".ai-tutor__progress li.is-active")?.textContent.replace(/, in progress$/, "") || "",
          stage: streaming.querySelector(".ai-tutor__stream-status span")?.textContent || "",
        } : { done: document.querySelectorAll(".ai-tutor__message--assistant").length > 0 });
        if (window.__lumenAuditFrames.length < 4_000) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await setComposerPrompt(page, "Why must a final holdout stay untouched until the end?");
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(page, 1);
    const sent = calls.respond.at(-1).body;
    assert.ok(sent.contextCitations.length > 0, "the checking scenario attached no library passage");
    const replayed = await scriptedServer.stream(sent);
    const phases = replayed.body.trim().split("\n").map((line) => JSON.parse(line)).filter((event) => event.type === "phase");
    const validating = phases.find((event) => event.phase === "validating");
    assert.ok(validating, `the server's stream had no validating phase: ${JSON.stringify(phases)}`);
    const frames = await page.evaluate(() => window.__lumenAuditFrames);
    const checking = frames.findIndex((frame) => frame.active === "Checking citations");
    assert.ok(checking >= 0, `Checking citations was never on screen: ${JSON.stringify([...new Set(frames.map((frame) => frame.active ?? "done"))])}`);
    assert.equal(frames[checking].stage, validating.message, "the Checking step did not come from the server's validating event");
    assert.ok(frames.slice(checking).filter((frame) => frame.active === "Checking citations").length >= 2, "Checking citations was drawn for a single frame only");
    assert.equal(frames.slice(0, checking).some((frame) => frame.done), false, "the answer finished before Checking citations was shown");
    const announced = (await page.evaluate(() => window.__lumenAuditAnnouncements)).filter(Boolean);
    assert.equal(announced.filter((text) => text === "Checking citations…").length, 1, `Checking citations was not announced exactly once: ${JSON.stringify(announced)}`);
    assert.match(await page.$$eval(".ai-tutor__message--assistant", (nodes) => nodes.at(-1).textContent), /A final holdout stays untouched/, "the server's answer did not render");
  } finally {
    await checkingScenario.context.close();
    await scriptedServer.close();
  }

  // One-tap follow-ups (TFEAT-02): one group, under the newest complete
  // answer only. A chip sends a visible question in a listed mode with only
  // the answer it follows as memory (up to 3,000 characters of it, not the
  // composer's quarter of the budget), retrieves with that answer's topic,
  // never uses the web, and moves focus to the new answer. When it cannot
  // start, its question lands in the box with the reason; nothing is sent.
  const longAnswer = `## Ridge regression\n\n${"Ridge adds an L2 penalty that shrinks every weight toward zero and trades a little bias for lower variance. ".repeat(43)}`.slice(0, 4_600);
  const followUpsScenario = await newIsolatedPage("follow-ups", {
    mocks: { answerText: (citation, body) => (body.prompt.startsWith("Why does ridge") ? `${longAnswer} [${citation}]` : `## Simpler\n\nRidge keeps weights small. [${citation}]`) },
  });
  try {
    const { page, calls } = followUpsScenario;
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    assert.equal(await page.$(".ai-tutor__follow-ups"), null, "follow-ups appeared before any answer");
    await setComposerPrompt(page, "Why does ridge regression shrink the weights?");
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(page, 1);
    const firstRequest = calls.respond.at(-1).body;
    const contextTitles = (body) => String(body.context).split("\n").filter((line) => /^\[S\d+\] /.test(line)).map((line) => line.replace(/^\[S\d+\] /, "").split(" — ")[0]);
    assert.ok(contextTitles(firstRequest).length > 0, "the first answer attached no library passage");
    // The topic cue names the first attached passage's lesson, not a count.
    const passageHeaders = String(firstRequest.context).split("\n").filter((line) => /^\[S\d+\] /.test(line)).map((line) => line.replace(/^\[S\d+\] /, ""));
    const moreCue = passageHeaders.length > 1 ? ` (+${passageHeaders.length - 1} related passage${passageHeaders.length === 2 ? "" : "s"})` : "";
    const topicCue = firstRequest.documentTitle.endsWith(moreCue) ? firstRequest.documentTitle.slice(0, firstRequest.documentTitle.length - moreCue.length) : "";
    assert.ok(topicCue && passageHeaders[0].startsWith(topicCue), `a Library-first request did not name its topic: ${firstRequest.documentTitle} for ${passageHeaders[0]}`);
    assert.deepEqual(await page.$$eval(".ai-tutor__message", (nodes) => nodes.map((node) => Boolean(node.querySelector(".ai-tutor__follow-ups")))), [false, true], "follow-ups were not on the newest answer alone");
    assert.deepEqual(await page.$$eval(".ai-tutor__follow-ups button", (nodes) => nodes.map((node) => node.textContent)), ["Simpler", "Give an example", "Go deeper", "Quiz me on this", "Make flashcards", "Check my understanding"]);
    assert.equal(await page.$eval(".ai-tutor__follow-ups", (node) => node.getAttribute("role") === "group" && node.getAttribute("aria-label")), "Follow up on this answer");
    const chipLayout = await page.evaluate(() => ({
      heights: [...document.querySelectorAll(".ai-tutor__follow-ups button, .ai-tutor__message-actions button")].map((node) => Math.round(node.getBoundingClientRect().height)),
      rows: new Set([...document.querySelectorAll(".ai-tutor__follow-ups button")].map((node) => Math.round(node.getBoundingClientRect().top))).size,
      inActions: Boolean(document.querySelector(".ai-tutor__message-actions .ai-tutor__follow-ups")),
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth,
    }));
    assert.equal(chipLayout.heights.every((height) => height >= 44), true, `follow-up or action targets under 44px on a phone: ${chipLayout.heights}`);
    assert.ok(chipLayout.rows <= 3, `six follow-ups took ${chipLayout.rows} rows on a 393px phone`);
    assert.equal(chipLayout.inActions, false, "follow-ups joined the message actions row");
    assert.equal(chipLayout.scrollWidth, chipLayout.innerWidth, "follow-ups made the phone page scroll sideways");

    await clickByText(page, ".ai-tutor__follow-ups button", "Simpler");
    await waitForAnswers(page, 2);
    const simpler = calls.respond.at(-1).body;
    assert.equal(simpler.task, "explain", "Simpler did not use the Explain mode");
    assert.equal(simpler.webSearch, false, "a follow-up used the web");
    assert.match(simpler.prompt, /^Explain your previous answer more simply/);
    assert.deepEqual(simpler.history.map((message) => message.role), ["user", "assistant"], "a follow-up did not remember exactly the answer it follows");
    assert.equal(simpler.history[0].content, "Why does ridge regression shrink the weights?");
    assert.ok(simpler.history[1].content.length > 1_093 && simpler.history[1].content.length <= 3_000, `the followed answer was cut to ${simpler.history[1].content.length} characters`);
    assert.equal(/\[S\d+\]/.test(simpler.history[1].content), false, "the remembered answer kept another request's citation labels");
    assert.equal(simpler.conversationSummary, "", "a follow-up sent older conversation memory");
    assert.ok(contextTitles(simpler).includes(contextTitles(firstRequest)[0]), `the follow-up did not retrieve the answer's lesson: ${JSON.stringify(contextTitles(simpler))}`);
    assert.match(await page.$$eval(".ai-tutor__message--user .ai-tutor__user-prompt", (nodes) => nodes.at(-1).textContent), /^Explain your previous answer more simply/, "the follow-up was not shown as a visible question");
    assert.equal(await page.evaluate(() => document.activeElement?.dataset?.messageId === [...document.querySelectorAll(".ai-tutor__message--assistant")].at(-1)?.dataset.messageId), true, "focus did not move to the follow-up's answer");
    assert.deepEqual(await page.$$eval(".ai-tutor__message--assistant", (nodes) => nodes.map((node) => Boolean(node.querySelector(".ai-tutor__follow-ups")))), [false, true], "follow-ups stayed on an older answer");

    await clickByText(page, ".ai-tutor__follow-ups button", "Quiz me on this");
    await page.waitForSelector(".ai-tutor__message--assistant:last-of-type .ai-tutor__quiz", { timeout: 10_000 });
    await waitForAnswers(page, 3);
    const quizFollowUp = calls.respond.at(-1).body;
    assert.equal(quizFollowUp.task, "quiz");
    assert.equal(quizFollowUp.responseFormat, "structured");
    assert.equal(quizFollowUp.webSearch, false);
    assert.equal(quizFollowUp.history.length, 2, "Quiz me on this did not remember only the answer it follows");
    // A follow-up of a follow-up searches with the learner's question behind
    // the chain (#57 review: live, "Check my understanding" after "Give an
    // example" searched with the chip's wording and drifted to another chapter).
    assert.equal(quizFollowUp.history[0].content, simpler.prompt.split("\n\n")[0], "a chained follow-up did not remember the chip question its answer replied to");
    assert.deepEqual(contextTitles(quizFollowUp).slice(0, 3), contextTitles(simpler).slice(0, 3), `a chained follow-up searched a different topic: ${JSON.stringify(contextTitles(quizFollowUp))}`);
    assert.deepEqual(await page.$$eval(".ai-tutor__follow-ups button", (nodes) => nodes.map((node) => node.textContent)), ["Harder quiz", "Explain the answers"], "a quiz did not offer its own follow-ups");

    // Without the local-model permission the chip's question waits in the
    // box, in its mode, with the reason; nothing is sent.
    await openOptions(page);
    await clickByText(page, ".tutor-sheet button", "Review again");
    await closeOptions(page);
    const sentBefore = calls.respond.length;
    await clickByText(page, ".ai-tutor__follow-ups button", "Harder quiz");
    await page.waitForFunction(() => document.activeElement === document.querySelector(".ai-tutor__composer textarea"), { timeout: 5_000 });
    assert.equal(calls.respond.length, sentBefore, "a follow-up was sent without the local-model permission");
    assert.match(await page.$eval(".ai-tutor__composer textarea", (field) => field.value), /^Create 2 harder multiple-choice questions/);
    assert.equal(await activeMode(page), "Quiz", "the waiting follow-up lost its mode");
    assert.match(await page.$eval(".ai-tutor__composer-notice", (node) => node.textContent), /in the question box\. Tick the local-model permission/);
  } finally {
    await followUpsScenario.context.close();
  }

  // Suggested starts (TFEAT-04): built from the learner's own data, never
  // naming the roadmap on a fresh profile. A tap sets the mode and the
  // question, focuses the box and sends nothing; a draft the learner wrote
  // is replaced only on request. Phones show four full-width rows, wider
  // screens six in two columns.
  const documents = Array.isArray(contentIndex) ? contentIndex : contentIndex.documents;
  const starterChapter = documents.find((document) => document.partNumber === 1 && !document.isIndex);
  const startersScenario = await newIsolatedPage("starters");
  try {
    const { page, calls } = startersScenario;
    // This browser has no speech engine: answers offer no Listen.
    await page.evaluateOnNewDocument(() => {
      delete Window.prototype.speechSynthesis;
      delete window.speechSynthesis;
    });
    const starterLabels = () => page.$$eval(".ai-tutor__starter", (nodes) => nodes.map((node) => [node.querySelector(".ai-tutor__starter-mode").textContent, node.querySelector(".ai-tutor__starter-title").textContent]));
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    await page.waitForSelector(".ai-tutor__starter", { timeout: 5_000 });
    const freshStarters = await starterLabels();
    assert.ok(freshStarters.length >= 1 && freshStarters.length <= 4, `a fresh phone showed ${freshStarters.length} starters`);
    assert.equal(freshStarters.some(([, label]) => /roadmap|navigator|audit/i.test(label)), false, `a fresh profile's starters named the roadmap: ${JSON.stringify(freshStarters)}`);
    assert.deepEqual(freshStarters[0], ["Explain", `Explain the key ideas of ${starterChapter.title}`], "a fresh profile did not start from the first lesson in the plan");
    assert.equal(await page.$eval(".ai-tutor__starters", (node) => node.getAttribute("role") === "group" && document.getElementById(node.getAttribute("aria-labelledby"))?.textContent), "Suggested starts");

    const lapsedCard = { ...createReviewItem({ type: "basic", front: "What does the ridge penalty add to the loss?", back: "The squared L2 norm of the weights.", documentId: starterChapter.id, tags: [] }), lapses: 3 };
    await patchStoredProfile(page, {
      recent: [starterChapter.id],
      lastDocumentId: starterChapter.id,
      mistakes: [
        createMistake({ prompt: "Why does lasso produce sparse weights while ridge does not?", expected: "The L1 penalty has corners at zero.", documentId: starterChapter.id }),
        createMistake({ prompt: "What is leakage in cross-validation?", expected: "Preprocessing fitted on every fold.", documentId: "" }),
      ],
      reviewItems: [lapsedCard],
    });
    await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    await page.waitForFunction(() => document.querySelectorAll(".ai-tutor__starter").length === 4, { timeout: 5_000 });
    const seeded = await starterLabels();
    assert.deepEqual(seeded.map(([mode]) => mode), ["Explain", "Explain", "Quiz", "Explain"], `starter modes: ${JSON.stringify(seeded)}`);
    assert.equal(seeded[0][1], "I keep missing: Why does lasso produce sparse weights while ridge does not?", "the lesson's open mistake was not the first starter");
    assert.equal(seeded[1][1], "Help me remember: What does the ridge penalty add to the loss?", "the lapsed card was not offered");
    assert.match(seeded[2][1], /^Quiz me on /);
    assert.equal(seeded[3][1], `Explain the key ideas of ${starterChapter.title}`);
    const starterLayout = await page.evaluate(() => ({
      heights: [...document.querySelectorAll(".ai-tutor__starter")].map((node) => Math.round(node.getBoundingClientRect().height)),
      columns: new Set([...document.querySelectorAll(".ai-tutor__starter")].map((node) => Math.round(node.getBoundingClientRect().left))).size,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth,
    }));
    assert.equal(starterLayout.heights.every((height) => height >= 48), true, `starter rows under 48px: ${starterLayout.heights}`);
    assert.equal(starterLayout.columns, 1, "phone starters were not full-width rows");
    assert.equal(starterLayout.scrollWidth, starterLayout.innerWidth, "starters made the phone page scroll sideways");

    await clickByText(page, ".ai-tutor__starter", "I keep missing");
    await page.waitForFunction(() => document.activeElement === document.querySelector(".ai-tutor__composer textarea"), { timeout: 5_000 });
    assert.equal(await activeMode(page), "Explain");
    const mistakePrompt = await page.$eval(".ai-tutor__composer textarea", (field) => field.value);
    assert.match(mistakePrompt, /“Why does lasso produce sparse weights while ridge does not\?”\. The correct answer is: “The L1 penalty has corners at zero\.”/);
    await clickByText(page, ".ai-tutor__starter", "Quiz me on");
    assert.equal(await activeMode(page), "Quiz", "a quiz starter did not switch the mode");
    assert.equal(await page.$(".ai-tutor__starter-confirm"), null, "replacing one starter with another asked about a draft");
    assert.equal(calls.respond.length, 0, "a starter sent a request");

    await setComposerPrompt(page, "My own question about ridge penalties");
    await clickByText(page, ".ai-tutor__starter", "Explain the key ideas");
    await page.waitForSelector(".ai-tutor__starter-confirm", { timeout: 5_000 });
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Keep my draft", "the draft question did not offer the safe choice first");
    await clickByText(page, ".ai-tutor__starter-confirm button", "Keep my draft");
    assert.equal(await page.$eval(".ai-tutor__composer textarea", (field) => field.value), "My own question about ridge penalties", "Keep my draft replaced the draft");
    assert.equal(await page.$(".ai-tutor__starter-confirm"), null);
    await clickByText(page, ".ai-tutor__starter", "Explain the key ideas");
    await page.waitForSelector(".ai-tutor__starter-confirm", { timeout: 5_000 });
    await clickByText(page, ".ai-tutor__starter-confirm button", "Replace draft");
    assert.equal(await page.$eval(".ai-tutor__composer textarea", (field) => field.value), `Explain the key ideas of the lesson “${starterChapter.title}” with a short example and one common mistake.`);
    assert.equal(await activeMode(page), "Explain");
    assert.equal(calls.respond.length, 0, "choosing starters sent a request");
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(page, 1);
    assert.ok(String(calls.respond[0].body.context).includes(starterChapter.title), "the starter's lesson was not retrieved for it");
    assert.equal(await page.$(".ai-tutor__starters"), null, "starters stayed after the conversation began");
    assert.equal(await page.$(".ai-tutor__listen"), null, "Listen was offered without a speech engine");

    // Clearing the conversation brings the starters back; wider screens
    // show six in two columns.
    await page.$eval(".ai-tutor__new-topic", (button) => button.click());
    await clickByText(page, ".tutor-dialog button", "Clear conversation");
    await page.waitForSelector(".ai-tutor__starter", { timeout: 5_000 });
    await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
    await page.waitForFunction(() => document.querySelectorAll(".ai-tutor__starter").length === 6, { timeout: 5_000 });
    assert.equal(await page.evaluate(() => new Set([...document.querySelectorAll(".ai-tutor__starter")].map((node) => Math.round(node.getBoundingClientRect().left))).size), 2, "desktop starters were not in two columns");
  } finally {
    await startersScenario.context.close();
  }

  // Quiz follow-through (TFEAT-01). Answers, confidence and checks survive
  // leaving #/ai; the score is shown and announced once; "Explain my
  // mistake" sends a Fast answer_feedback check without the web, history or
  // the quiz's citation labels, even with the Quiz mode selected, and its
  // result hides the score and strengths; an invalid result is never kept;
  // misses are saved to the mistake notebook once, confident misses first;
  // a new quiz targets the weak spots; Regenerate never leaves the composer
  // in the hidden answer-check mode.
  const threeQuestionQuiz = {
    title: "Parameters and hyperparameters",
    instructions: "Choose the best answer.",
    questions: [
      { id: "q1", prompt: "Which of these is learned during training? [S1]", options: ["The learning rate", "The weights", "The batch size"], correctIndex: 1, explanation: "Weights are fitted by gradient descent; the others are chosen before training. [S1]", difficulty: "beginner" },
      { id: "q2", prompt: "What does ridge add to the loss?", options: ["An L2 penalty", "An L1 penalty"], correctIndex: 0, explanation: "Ridge adds a squared L2 penalty.", difficulty: "intermediate" },
      { id: "q3", prompt: "Which split must stay untouched until the end?", options: ["Validation", "Test"], correctIndex: 1, explanation: "The test split gives the final estimate.", difficulty: "beginner" },
    ],
  };
  let feedbackReply = "valid";
  const quizScenario = await newIsolatedPage("quiz-follow-through", {
    mocks: {
      quiz: threeQuestionQuiz,
      feedback: (body) => {
        const citation = String(body.context).match(/^\[(S\d+)\]/)?.[1] || "S1";
        const valid = { score: 10, correct: false, feedback: `The learning rate is chosen before training and never updated by gradient descent. [${citation}]`, strengths: ["STRENGTH-TEXT"], gaps: ["Parameters are fitted from data; hyperparameters are set by you."], improvedAnswer: `The weights are learned; the learning rate is a hyperparameter. [${citation}]`, nextQuestion: "Is the number of layers a parameter or a hyperparameter?" };
        if (feedbackReply === "disputed") return { ...valid, correct: true };
        return feedbackReply === "invalid" ? { ...valid, verdict: "extra key" } : valid;
      },
    },
  });
  try {
    const { page, calls } = quizScenario;
    const watchAnnouncements = () => page.evaluate(() => {
      window.__lumenAuditAnnouncements = [];
      const region = document.querySelector(".ai-tutor > p.visually-hidden[role='status']");
      new MutationObserver(() => window.__lumenAuditAnnouncements.push(region.textContent.trim())).observe(region, { childList: true, characterData: true, subtree: true });
    });
    const questionAction = (questionIndex, label) => page.$$eval(".ai-tutor__quiz-question", (nodes, [index, text]) => {
      const button = [...nodes[index].querySelectorAll("button")].find((node) => node.textContent.trim() === text);
      button?.click();
      return Boolean(button);
    }, [questionIndex, label]);
    const choose = (questionIndex, optionIndex) => page.$$eval(".ai-tutor__quiz-question", (nodes, [index, option]) => nodes[index].querySelectorAll(".ai-tutor__quiz-options input")[option].click(), [questionIndex, optionIndex]);
    const storedMistakes = async () => (await readProfile(page)).mistakes;
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    await chooseMode(page, "Quiz");
    await setComposerPrompt(page, "Quiz me on parameters versus hyperparameters.");
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(page, 1);
    await page.waitForSelector(".ai-tutor__quiz-question", { timeout: 5_000 });
    await watchAnnouncements();
    await choose(0, 0);
    assert.deepEqual(await page.$eval(".ai-tutor__quiz-question .ai-tutor__confidence", (node) => ({
      legend: node.querySelector("legend").textContent,
      options: [...node.querySelectorAll("label")].map((label) => [label.textContent, label.querySelector("input").type, Math.round(label.getBoundingClientRect().height) >= 44]),
    })), { legend: "How sure are you?", options: [["Guessing", "radio", true], ["Fairly sure", "radio", true], ["Certain", "radio", true]] }, "confidence was not a native radio group of 44px choices before Check answer");
    await page.$$eval(".ai-tutor__quiz-question", (nodes) => nodes[0].querySelectorAll(".ai-tutor__confidence input")[2].click());
    assert.equal(await questionAction(0, "Check answer"), true);
    assert.equal(await page.$(".ai-tutor__quiz-summary"), null, "the score appeared before every question was checked");
    await choose(1, 0);
    await questionAction(1, "Check answer");
    await choose(2, 0);
    await questionAction(2, "Check answer");
    await page.waitForSelector(".ai-tutor__quiz-summary", { timeout: 5_000 });
    assert.equal(await page.$eval(".ai-tutor__quiz-summary h5", (node) => node.textContent), "1 of 3 correct");
    assert.deepEqual(await page.$$eval(".ai-tutor__quiz-misses li", (nodes) => nodes.map((node) => node.textContent)), ["Question 1You were certain", "Question 3"], "the confident miss was not listed first and marked");
    assert.match(await page.$eval(".ai-tutor__quiz-summary", (node) => node.textContent), /You were certain about one answer you missed/);
    assert.deepEqual((await page.evaluate(() => window.__lumenAuditAnnouncements)).filter((text) => text.startsWith("Quiz complete")), ["Quiz complete: 1 of 3 correct. You were certain about 1 of the answers you missed."], "the score was not announced exactly once");
    assert.equal(await page.$(".ai-tutor__quiz-summary [role='status'], .ai-tutor__quiz-summary[aria-live]"), null, "the score card was its own live region");
    assert.match(await page.$$eval(".ai-tutor__quiz-feedback", (nodes) => nodes[0].textContent), /You were certain/);

    // Leaving #/ai keeps what was chosen and checked, and the score is not
    // announced again.
    await page.evaluate(() => { window.location.hash = "#/home"; });
    await page.waitForSelector(".ai-tutor", { hidden: true, timeout: 10_000 });
    await page.evaluate(() => { window.location.hash = "#/ai"; });
    await page.waitForSelector(".ai-tutor__quiz-summary", { timeout: 10_000 });
    await watchAnnouncements();
    assert.deepEqual(await page.$$eval(".ai-tutor__quiz-question", (nodes) => nodes.map((node) => [
      [...node.querySelectorAll(".ai-tutor__quiz-options input")].findIndex((input) => input.checked),
      Boolean(node.querySelector(".ai-tutor__quiz-feedback")),
    ])), [[0, true], [0, true], [0, true]], "quiz answers or checks were lost when the learner left #/ai");
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(await page.evaluate(() => window.__lumenAuditAnnouncements.filter((text) => text.startsWith("Quiz complete"))), [], "the score was announced again after returning");

    // Explain my mistake, with the Quiz mode still selected in the composer.
    assert.equal(await activeMode(page), "Quiz");
    const beforeCheck = calls.respond.length;
    assert.equal(await questionAction(0, "Explain my mistake"), true, "a wrong answer offered no Explain my mistake");
    await waitForAnswers(page, 2);
    assert.equal(calls.respond.length, beforeCheck + 1);
    const check = calls.respond.at(-1).body;
    assert.equal(check.task, "answer_feedback", "the Library-first refit changed the answer check's task");
    assert.equal(check.responseFormat, "structured");
    assert.equal(check.responseProfile, "fast");
    assert.equal(check.webSearch, false);
    assert.equal(check.history.length, 0, "the answer check sent conversation history");
    assert.match(check.prompt, /My answer: A\. The learning rate\nAnswer key: B\. The weights\nKey explanation: Weights are fitted/);
    assert.equal(/\[S\d+\]/.test(check.prompt), false, "the quiz's citation labels were copied into the answer check");
    assert.match(await page.$$eval(".ai-tutor__message--user .ai-tutor__user-prompt", (nodes) => nodes.at(-1).textContent), /^Quiz question: Which of these is learned during training\?/, "the answer check was not a visible question");
    const feedbackCard = await page.$eval(".ai-tutor__feedback", (node) => ({
      headings: [...node.querySelectorAll("h4, h5")].map((heading) => heading.textContent),
      text: node.textContent,
      citations: [...node.querySelectorAll("button.ai-tutor__citation")].length,
    }));
    assert.deepEqual(feedbackCard.headings, ["Why that answer missed", "Why", "What was missing", "Correct reasoning", "Check yourself"]);
    assert.equal(/STRENGTH-TEXT|\b10\b|score/i.test(feedbackCard.text), false, "the answer check showed its score or strengths");
    assert.ok(feedbackCard.citations >= 1, "the answer check's supplied citation did not render as a control");
    assert.equal(await page.evaluate(() => document.activeElement === [...document.querySelectorAll(".ai-tutor__message--assistant")].at(-1)), true, "focus did not move to the answer check");
    assert.equal(await page.$$eval(".ai-tutor__quiz-question", (nodes) => [...nodes[0].querySelectorAll("button")].map((node) => node.textContent).includes("See the explanation")), true);
    // Regenerate reopens the check as an Explain question, never the hidden mode.
    await page.$$eval(".ai-tutor__message--assistant", (nodes) => [...nodes.at(-1).querySelectorAll(".ai-tutor__message-actions button")].find((node) => node.textContent.includes("Edit & regenerate")).click());
    assert.equal(await activeMode(page), "Explain", "Regenerate left the composer in the answer-check mode");
    assert.match(await page.$eval(".ai-tutor__composer textarea", (field) => field.value), /^Quiz question: /);
    await page.$$eval(".ai-tutor__feedback button", (nodes) => nodes.find((node) => node.textContent.includes("Answer this")).click());
    await page.waitForFunction(() => document.activeElement === document.querySelector(".ai-tutor__composer textarea"), { timeout: 5_000 });
    assert.equal(await activeMode(page), "Socratic");
    const answerCheckDraft = await page.$eval(".ai-tutor__composer textarea", (field) => field.value);
    assert.match(answerCheckDraft, /Is the number of layers a parameter or a hyperparameter\?\n\nMy answer: $/);
    // Issue #82: the learner's answer to the check's own question is assessed.
    assert.equal(socraticTurnFraming({ prompt: `${answerCheckDraft}A hyperparameter.`, history: [] }), "answer", "an answer to the check's question would not be assessed");
    await setComposerPrompt(page, "");

    // An answer check that breaks its schema is shown as an error and kept
    // nowhere.
    feedbackReply = "invalid";
    await questionAction(2, "Explain my mistake");
    await page.waitForSelector(".ai-tutor__request-error", { timeout: 10_000 });
    assert.match(await page.$eval(".ai-tutor__request-error", (node) => node.textContent), /failed local safety validation/);
    assert.equal(await page.$$eval(".ai-tutor__feedback", (nodes) => nodes.length), 1, "an invalid answer check was shown as a result");
    await waitForStoredHistory(page, 5);
    const storedChecks = (await readProfile(page)).aiTutorHistory.filter((message) => message.role === "assistant" && message.mode === "feedback");
    assert.equal(storedChecks.length, 1, "an invalid answer check was saved to history");
    feedbackReply = "valid";

    // Save misses: once, confident first, linked to the quiz's lesson.
    assert.deepEqual(await storedMistakes(), [], "a quiz logged a mistake without being asked");
    await clickByText(page, ".ai-tutor__quiz-summary button", "Save misses for review");
    await page.waitForFunction(() => document.querySelector(".ai-tutor__quiz-summary .ai-tutor__draft-status")?.textContent.includes("Saved 2 misses"), { timeout: 5_000 });
    assert.match(await page.$eval(".ai-tutor__quiz-summary", (node) => node.textContent), /Saved for review/);
    await page.waitForFunction(() => new Promise((resolve) => {
      const request = indexedDB.open("lumen-ai-notes", 1);
      request.onsuccess = () => {
        const get = request.result.transaction("study-data", "readonly").objectStore("study-data").get("profile");
        get.onsuccess = () => resolve((get.result?.mistakes || []).length === 2);
        get.onerror = () => resolve(false);
      };
      request.onerror = () => resolve(false);
    }), { timeout: 8_000 });
    const saved = await storedMistakes();
    assert.deepEqual(saved.map((mistake) => [mistake.prompt, mistake.response, mistake.category, mistake.occurrences]), [
      ["Which of these is learned during training?", "A. The learning rate", "misconception", 1],
      ["Which split must stay untouched until the end?", "A. Validation", "misconception", 1],
    ], "misses were not saved confident-first without citation labels");
    assert.match(saved[0].expected, /^B\. The weights\n\nWeights are fitted by gradient descent; the others are chosen before training\.$/);
    assert.deepEqual(saved[0].tags, ["ai-quiz", "ai-draft", "confident-miss"]);
    assert.ok(saved.every((mistake) => mistake.documentId), "saved misses were not linked to the quiz's lesson");
    await clickByText(page, ".ai-tutor__quiz-summary button", "Saved for review");
    await page.waitForFunction(() => document.querySelector(".ai-tutor__quiz-summary .ai-tutor__draft-status")?.textContent.includes("already in your mistake notebook"), { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual((await storedMistakes()).map((mistake) => mistake.occurrences), [1, 1], "a second Save changed the notebook");

    // An answer check that sides with the learner says so beside the key
    // instead of overruling it, and never claims an already saved miss was
    // left out of the notebook.
    feedbackReply = "disputed";
    await questionAction(2, "Explain my mistake");
    await waitForAnswers(page, 3);
    feedbackReply = "valid";
    assert.match(await page.$$eval(".ai-tutor__feedback", (nodes) => nodes.at(-1).textContent), /second look disagrees with the quiz key/, "a check that sided with the learner did not say so");
    const disputeNote = await page.$$eval(".ai-tutor__quiz-question", (nodes) => nodes[2].querySelector(".ai-tutor__quiz-dispute")?.textContent || "");
    assert.match(disputeNote, /disagreed with this key/, "the disputed quiz question had no note");
    assert.doesNotMatch(disputeNote, /not saved/, "the dispute note denied a miss that was already in the notebook");
    assert.match(disputeNote, /saved to your mistake notebook before the check/);

    // New quiz on my weak spots names the missed concepts.
    await clickByText(page, ".ai-tutor__quiz-summary button", "New quiz on my weak spots");
    await waitForAnswers(page, 4);
    const weakSpots = calls.respond.at(-1).body;
    assert.equal(weakSpots.task, "quiz");
    assert.equal(weakSpots.webSearch, false);
    assert.equal(weakSpots.history.length, 0);
    assert.match(weakSpots.prompt, /ideas I got wrong in my last quiz:\n- Which of these is learned during training\?\n- Which split must stay untouched until the end\?/);
    const quizTargets = await page.$$eval(".ai-tutor__quiz-summary button, .ai-tutor__quiz-feedback button", (nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().height)).filter((height) => height > 0));
    assert.equal(quizTargets.every((height) => height >= 44), true, `quiz follow-through targets under 44px: ${quizTargets}`);

    // The notebook shows the saved misses.
    await page.evaluate(() => { window.location.hash = "#/review"; });
    await page.waitForFunction(() => document.querySelectorAll(".mistake-card").length === 2, { timeout: 10_000 }).catch(() => assert.fail("the saved quiz misses were not in the mistake notebook"));
    assert.match(await page.$eval(".mistake-card", (node) => node.textContent), /Which of these is learned during training\?/, "the confident miss was not first in the mistake notebook");
  } finally {
    await quizScenario.context.close();
  }

  // Listen (TFEAT-09): a completed prose answer is read by the app's speech
  // engine, headings as sections, without code, diagrams, math or citation
  // labels; Pause/Resume and Stop follow it; a new question and leaving the
  // tutor stop it.
  const listenScenario = await newIsolatedPage("listen");
  try {
    const { page } = listenScenario;
    await page.evaluateOnNewDocument(() => {
      window.__lumenSpeechLog = [];
      class TestUtterance {
        constructor(text) { this.text = text; this.rate = 1; this.pitch = 1; this.volume = 1; this.lang = ""; this.voice = null; }
      }
      const synthesis = {
        current: null,
        paused: false,
        speaking: false,
        getVoices: () => [{ name: "Samantha", lang: "en-US", voiceURI: "samantha-en-us", default: true, localService: true }],
        speak(utterance) { this.current = utterance; this.paused = false; this.speaking = true; window.__lumenSpeechLog.push(["speak", utterance.text]); utterance.onstart?.(); },
        cancel() { this.current = null; this.paused = false; this.speaking = false; window.__lumenSpeechLog.push(["cancel"]); },
        pause() { this.paused = true; this.current?.onpause?.(); },
        resume() { this.paused = false; this.current?.onresume?.(); },
        addEventListener() {},
        removeEventListener() {},
      };
      Object.defineProperty(window, "SpeechSynthesisUtterance", { configurable: true, value: TestUtterance });
      Object.defineProperty(window, "speechSynthesis", { configurable: true, value: synthesis });
    });
    const listenButtons = () => page.$$eval(".ai-tutor__message--assistant", (nodes) => [...nodes.at(-1).querySelectorAll(".ai-tutor__listen, .ai-tutor__listen-stop")].map((node) => node.textContent.trim()));
    const cancels = () => page.evaluate(() => window.__lumenSpeechLog.filter(([type]) => type === "cancel").length);
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    await setComposerPrompt(page, "Why does repeated holdout inspection leak information?");
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(page, 1);
    assert.deepEqual(await listenButtons(), ["Listen to this answer"], "a completed answer offered no Listen");
    assert.ok(await page.$eval(".ai-tutor__listen", (node) => node.getBoundingClientRect().height >= 44), "Listen was under 44px on a phone");
    await page.$eval(".ai-tutor__listen", (button) => button.click());
    await page.waitForFunction(() => document.querySelector(".ai-tutor__listen")?.textContent.includes("Pause"), { timeout: 3_000 });
    assert.deepEqual(await listenButtons(), ["Pause reading this answer", "Stop reading"]);
    assert.match(await page.evaluate(() => window.__lumenSpeechLog.find(([type]) => type === "speak")?.[1]), /^Holdout evaluation\. A final holdout/, "reading did not start at the answer's first heading");
    await page.$eval(".ai-tutor__listen", (button) => button.click());
    await page.waitForFunction(() => document.querySelector(".ai-tutor__listen")?.textContent.includes("Resume"), { timeout: 3_000 });
    assert.equal(await page.evaluate(() => speechSynthesis.paused), true, "Pause did not pause the speech engine");
    await page.$eval(".ai-tutor__listen", (button) => button.click());
    await page.waitForFunction(() => document.querySelector(".ai-tutor__listen")?.textContent.includes("Pause"), { timeout: 3_000 });
    // Let the engine read to the end: the whole answer, in order.
    const spoken = await page.evaluate(async () => {
      for (let step = 0; step < 60 && speechSynthesis.current; step += 1) {
        speechSynthesis.current.onend?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      return window.__lumenSpeechLog.filter(([type]) => type === "speak").map(([, text]) => text).join(" ");
    });
    assert.match(spoken, /^Holdout evaluation\. A final holdout remains useful only when development decisions cannot adapt to it\./);
    assert.match(spoken, /The mean loss is equation\./);
    assert.match(spoken, /Code example shown on screen\./);
    assert.match(spoken, /Diagram shown on screen\./);
    assert.equal(/\[[SW]\d+\]|\$|evaluate\(frozen_model|flowchart|\\frac/.test(spoken), false, `code, math or citation labels were read aloud: ${spoken}`);
    await page.waitForFunction(() => document.querySelector(".ai-tutor__listen")?.textContent.includes("Listen"), { timeout: 3_000 });
    // Stop, then a new question, then leaving the tutor: each stops reading.
    await page.$eval(".ai-tutor__listen", (button) => button.click());
    await page.waitForSelector(".ai-tutor__listen-stop", { timeout: 3_000 });
    let before = await cancels();
    await page.$eval(".ai-tutor__listen-stop", (button) => button.click());
    await page.waitForFunction(() => document.querySelector(".ai-tutor__listen")?.textContent.includes("Listen"), { timeout: 3_000 });
    assert.ok(await cancels() > before, "Stop did not cancel speech");
    await page.$eval(".ai-tutor__listen", (button) => button.click());
    await page.waitForSelector(".ai-tutor__listen-stop", { timeout: 3_000 });
    before = await cancels();
    await setComposerPrompt(page, "And what about cross-validation?");
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(page, 2);
    assert.ok(await cancels() > before, "a new question did not stop the answer being read");
    assert.equal(await page.$(".ai-tutor__listen-stop"), null);
    // A reading the speech engine stops by itself says why, under the answer.
    await page.$$eval(".ai-tutor__listen", (nodes) => nodes.at(-1).click());
    await page.waitForSelector(".ai-tutor__listen-stop", { timeout: 3_000 });
    await page.evaluate(() => speechSynthesis.current?.onerror?.({ error: "synthesis-failed" }));
    await page.waitForFunction(() => {
      const note = [...document.querySelectorAll(".ai-tutor__message--assistant")].at(-1)?.querySelector(".ai-tutor__copy-status.is-visible");
      return Boolean(note?.textContent.trim()) && note.getBoundingClientRect().height > 1;
    }, { timeout: 3_000 }).catch(() => assert.fail("a reading that failed part-way did not say why"));
    assert.deepEqual(await listenButtons(), ["Listen to this answer"], "a failed reading left Pause and Stop behind");
    await page.$$eval(".ai-tutor__listen", (nodes) => nodes.at(-1).click());
    await page.waitForSelector(".ai-tutor__listen-stop", { timeout: 3_000 });
    before = await cancels();
    await page.evaluate(() => { window.location.hash = "#/home"; });
    await page.waitForSelector(".ai-tutor", { hidden: true, timeout: 10_000 });
    assert.ok(await cancels() > before, "leaving the tutor did not stop the answer being read");
  } finally {
    await listenScenario.context.close();
  }

  // New topic and the three-hour break (TFEAT-13, interim). Turns before a
  // break of more than three hours are neither sent nor summarised; a
  // divider and the privacy panel say so. New topic can export the whole
  // conversation before clearing it.
  const topicScenario = await newIsolatedPage("new-topic");
  try {
    const { page, calls } = topicScenario;
    const turn = (id, role, content, minutesAgo) => ({ id, role, content, mode: "explain", createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(), requestId: null, data: null, citationSources: [], webSources: [], responseProfile: "balanced" });
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    await patchStoredProfile(page, { aiTutorHistory: [
      turn("old-q", "user", "Yesterday: how does linear regression work?", 360),
      turn("old-a", "assistant", "Linear regression fits a line by least squares.", 359),
      turn("new-q", "user", "Today: what is attention in transformers?", 12),
      turn("new-a", "assistant", "Attention weighs tokens by relevance.", 11),
    ] });
    await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    await page.waitForSelector(".ai-tutor__context-break", { timeout: 5_000 });
    assert.deepEqual(await page.$eval(".ai-tutor__context-break", (node) => ({
      text: node.querySelector("strong").textContent,
      before: node.previousElementSibling?.dataset.messageId,
      after: node.nextElementSibling?.dataset.messageId,
    })), { text: "Earlier turns are not sent to the model", before: "old-a", after: "new-q" }, "the break divider was not between the two sittings");
    await withOptions(page, async () => {
      await page.click(".ai-tutor__privacy-toggle");
      assert.match(await page.$eval(".ai-tutor__privacy-body", (node) => node.textContent.replace(/\s+/g, " ")), /2 recent conversation messages \(maximum 12\); 2 earlier messages from before a break of more than 3 hours are not sent/);
    });
    await setComposerPrompt(page, "And how does multi-head attention differ?");
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(page, 3);
    const afterBreak = calls.respond.at(-1).body;
    assert.deepEqual(afterBreak.history.map((message) => message.content), ["Today: what is attention in transformers?", "Attention weighs tokens by relevance."], "turns before the break were sent");
    assert.equal(afterBreak.conversationSummary, "", "turns before the break were summarised");

    // After a long break the next question starts fresh; the divider sits
    // at the end until it is asked. Patch only once the app has stored the
    // answer above, or its save (or the reload's flush) can land over the
    // patch (#138).
    await waitForStoredHistory(page, 6);
    await patchStoredProfile(page, { aiTutorHistory: [
      turn("old-q", "user", "Yesterday: how does linear regression work?", 300),
      turn("old-a", "assistant", "Linear regression fits a line by least squares.", 299),
    ] });
    await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__context-break", { timeout: 10_000 });
    assert.equal(await page.$eval(".ai-tutor__context-break", (node) => node.previousElementSibling?.dataset.messageId && !node.nextElementSibling?.dataset.messageId), true, "a stale conversation did not end with the break divider");
    // A follow-up would send the stale answer as its memory, against the
    // divider's promise, so the answer before the break offers none.
    assert.equal(await page.$(".ai-tutor__follow-ups"), null, "an answer from before the break offered follow-ups");
    await setComposerPrompt(page, "What is dropout?");
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(page, 2);
    assert.equal(calls.respond.at(-1).body.history.length, 0, "a question after a long break carried the old conversation");

    // New topic → Export, then clear: the whole conversation is saved as
    // Markdown, then cleared, and the suggested starts return.
    await page.evaluate(() => {
      window.__lumenAuditDownloads = [];
      URL.createObjectURL = (blob) => { window.__lumenAuditDownloads.push(blob); return "blob:lumen-audit"; };
      URL.revokeObjectURL = () => {};
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function auditClick() { if (!this.download) click.call(this); };
    });
    await page.$eval(".ai-tutor__new-topic", (button) => button.click());
    await page.waitForSelector(".tutor-dialog", { timeout: 3_000 });
    assert.equal(await page.$eval(".tutor-dialog h2", (node) => node.textContent), "Start a new topic?");
    await clickByText(page, ".tutor-dialog button", "Export, then clear");
    await page.waitForFunction(() => window.__lumenAuditDownloads.length === 1 && !document.querySelector(".ai-tutor__message"), { timeout: 5_000 });
    const exported = await page.evaluate(() => window.__lumenAuditDownloads[0].text());
    assert.match(exported, /^# Lumen AI Tutor conversation/);
    assert.match(exported, /Yesterday: how does linear regression work\?[\s\S]*What is dropout\?/, "the export did not hold the whole conversation");
    await waitForStoredHistory(page, "empty");
    await page.waitForSelector(".ai-tutor__starter", { timeout: 5_000 });
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), "H2", "New topic left focus on <body>");
    assert.equal(await page.$(".ai-tutor__context-break"), null);
  } finally {
    await topicScenario.context.close();
  }

  // Socratic and Interview sessions (TFEAT-05). A strip in the docked
  // composer counts the tutor's questions and offers a hint, a reveal and a
  // wrap-up; while a question waits, the box is where the learner answers.
  // Hints and reveals retrieve with the tutor's last question and never use
  // the web; Wrap up recaps the session's own turns without library text or
  // an older summary. Choosing another mode leaves the session, and
  // "Check my understanding" starts one. Nothing is graded.
  const sessionScenario = await newIsolatedPage("socratic-session", {
    mocks: {
      answerText: (citation, body) => {
        if (body.task === "summarize") return "## Session recap\n\n**Right:** the penalty shrinks the weights.\n\n**Missed:** why that lowers variance.";
        if (body.prompt.startsWith("Reveal the answer")) return `## The answer\n\nAs λ grows, ridge shrinks every weight toward zero, trading a little bias for lower variance. [${citation}]`;
        if (body.task === "explain") return `## Ridge regression\n\nRidge adds an L2 penalty to the loss, so large weights cost more. [${citation}]`;
        if (body.prompt.startsWith(HINT_PROMPT)) return `Think about what the penalty does to a large weight. What happens to it as λ grows? [${citation}]`;
        return `Let's check. What happens to the ridge regression weights as the penalty λ grows? [${citation}]`;
      },
    },
  });
  try {
    const { page, calls } = sessionScenario;
    const strip = () => page.evaluate(() => {
      const node = document.querySelector(".ai-tutor__composer .ai-tutor__session");
      return node ? {
        status: node.querySelector(".ai-tutor__session-status").textContent.replace(/\s+/g, " ").trim(),
        actions: [...node.querySelectorAll("button")].map((button) => button.textContent.trim()),
        suggested: [...node.querySelectorAll("button.is-suggested")].map((button) => button.textContent.trim()),
        named: node.getAttribute("role") === "group" && document.getElementById(node.getAttribute("aria-labelledby"))?.textContent.length > 0,
        live: Boolean(node.closest("[aria-live]") || node.querySelector("[aria-live], [role='status']")),
      } : null;
    });
    const composerCopy = () => page.evaluate(() => ({
      placeholder: document.querySelector(".ai-tutor__composer textarea").placeholder,
      send: document.querySelector(".ai-tutor__send .ai-tutor__send-label").textContent,
    }));
    const clickStrip = (label) => clickByText(page, ".ai-tutor__session-actions button", label);
    const lastAnswerFocused = () => page.evaluate(() => document.activeElement === [...document.querySelectorAll(".ai-tutor__message--assistant")].at(-1));
    const contextTitles = (body) => String(body.context).split("\n").filter((line) => /^\[S\d+\] /.test(line)).map((line) => line.replace(/^\[S\d+\] /, "").split(" — ")[0]);
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    await setComposerPrompt(page, "Why does ridge regression shrink the weights?");
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(page, 1);
    const first = calls.respond.at(-1).body;
    assert.equal(await strip(), null, "an Explain answer showed a session strip");

    // "Check my understanding" asks a question, so the composer follows it
    // into Socratic and the session begins.
    await settleScroll(page);
    await clickByText(page, ".ai-tutor__follow-ups button", "Check my understanding");
    await waitForAnswers(page, 2);
    assert.equal(await activeMode(page), "Socratic", "a Socratic follow-up left the composer in Explain");
    // Phones use short labels so the three actions share one row.
    assert.deepEqual(await strip(), { status: "Socratic session · question 1", actions: ["Hint", "I’m stuck", "Wrap up"], suggested: [], named: true, live: false }, "the session strip did not appear after the tutor's question");
    assert.equal(await page.$(".ai-tutor__follow-ups"), null, "a tutor question offered answer follow-ups next to the session strip");
    assert.deepEqual(await composerCopy(), { placeholder: "Type your answer…", send: "Send answer" }, "the question box did not become the answer box");
    await setComposerPrompt(page, "They get smaller.");
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(page, 3);
    assert.equal(calls.respond.at(-1).body.task, "socratic", "the learner's answer left the session's task");
    // Issue #82: only the learner's own reply is framed as an answer.
    assert.equal(socraticTurnFraming(calls.respond.at(-2).body), "open", "Check my understanding was framed as an answer to assess");
    assert.equal(socraticTurnFraming(calls.respond.at(-1).body), "answer", "the learner's reply was not framed as an answer");
    assert.equal((await strip()).status, "Socratic session · question 2");
    const stripLayout = await page.evaluate(() => {
      const nav = document.querySelector(".bottom-nav");
      const navTop = nav && getComputedStyle(nav).display !== "none" ? nav.getBoundingClientRect().top : innerHeight;
      const buttons = [...document.querySelectorAll(".ai-tutor__session-actions button")].map((node) => node.getBoundingClientRect());
      const send = document.querySelector(".ai-tutor__send").getBoundingClientRect();
      return {
        heights: buttons.map((rect) => Math.round(rect.height)),
        inView: buttons.every((rect) => rect.top >= 0 && rect.bottom <= navTop + 1) && send.bottom <= navTop + 1,
        rows: new Set(buttons.map((rect) => Math.round(rect.top))).size,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth,
      };
    });
    assert.ok(stripLayout.heights.every((height) => height >= 44), `session actions under 44px on a phone: ${stripLayout.heights}`);
    assert.equal(stripLayout.inView, true, "the session strip or Send sat under the bottom navigation");
    assert.equal(stripLayout.rows, 1, `three session actions took ${stripLayout.rows} rows on a 393px phone`);
    assert.equal(stripLayout.scrollWidth, stripLayout.innerWidth, "the session strip made the phone page scroll sideways");

    // A hint: Socratic, the session as memory, retrieved with the tutor's
    // last question and its lesson, no web. It is not a new question.
    await clickStrip("Hint");
    await waitForAnswers(page, 4);
    const hint = calls.respond.at(-1).body;
    assert.equal(hint.task, "socratic");
    assert.equal(hint.prompt.startsWith(HINT_PROMPT), true);
    assert.equal(socraticTurnFraming(hint), "hint", "the server would not frame the Hint action as a hint request (issue #82)");
    assert.equal(hint.webSearch, false, "a hint used the web");
    assert.ok(hint.history.length >= 4, `a hint forgot the session: ${hint.history.length} messages`);
    assert.match(hint.history.at(-1).content, /What happens to the ridge regression weights/, "the hint's memory did not end with the question it is about");
    assert.equal(hint.history.some((message) => /\[[SW]\d+\]/.test(message.content)), false, "a hint remembered another request's citation labels");
    assert.ok(contextTitles(hint).includes(contextTitles(first)[0]), `the hint did not retrieve the session's lesson: ${JSON.stringify(contextTitles(hint))}`);
    assert.equal(await lastAnswerFocused(), true, "focus did not move to the hint");
    assert.equal((await strip()).status, "Socratic session · question 2", "a hint counted as a new question");

    // I'm stuck: an Explain answer that stays in the session, marked as a
    // reveal; the strip then offers the next question instead of a hint.
    await clickStrip("I’m stuck");
    await waitForAnswers(page, 5);
    const reveal = calls.respond.at(-1).body;
    assert.equal(reveal.task, "explain", "I'm stuck did not ask for an explanation");
    assert.equal(reveal.webSearch, false);
    assert.equal(reveal.prompt.startsWith("Reveal the answer to your last question and explain it step by step."), true);
    assert.ok(reveal.history.length >= 4 && !reveal.history.some((message) => /\[[SW]\d+\]/.test(message.content)), "a reveal forgot the session or kept its citation labels");
    assert.deepEqual(await strip(), { status: "Socratic session · question 2 · Answer revealed", actions: ["Next question", "Wrap up"], suggested: [], named: true, live: false }, "the strip did not note the reveal");
    assert.match(await page.$$eval(".ai-tutor__message--assistant .ai-tutor__message-meta", (nodes) => nodes.at(-1).textContent), /Answer revealed/, "the revealed answer was not labelled");
    // An empty box's placeholder is the mode's suggested question (#93).
    assert.deepEqual(await composerCopy(), { placeholder: SOCRATIC_START_PROMPT, send: "Generate Socratic" }, "the box still asked for an answer after the reveal");

    // Another mode leaves the session; coming back shows it again.
    await chooseMode(page, "Explain");
    assert.equal(await strip(), null, "the strip stayed after choosing Explain");
    assert.equal((await composerCopy()).send, "Generate Explain");
    await chooseMode(page, "Socratic");
    assert.ok(await strip(), "the strip did not return with Socratic");
    await setComposerPrompt(page, "");

    await clickStrip("Next question");
    await waitForAnswers(page, 6);
    assert.equal(calls.respond.at(-1).body.task, "socratic");
    assert.equal(calls.respond.at(-1).body.prompt.startsWith(NEXT_QUESTION_PROMPT), true);
    assert.equal(socraticTurnFraming(calls.respond.at(-1).body), "open", "Next question was framed as an answer after the reveal");
    const long = await strip();
    assert.equal(long.status, "Socratic session · question 3 · time to wrap up", "a ten-message session did not suggest Wrap up");
    assert.deepEqual(long.suggested, ["Wrap up"]);

    // Wrap up: a summary of the session's own turns, no library text.
    await clickStrip("Wrap up");
    await waitForAnswers(page, 7);
    const wrap = calls.respond.at(-1).body;
    assert.equal(wrap.task, "summarize");
    assert.equal(wrap.prompt.startsWith("Recap this practice session: what I got right in my own answers, what I missed or needed revealed, and 3 things to review."), true);
    assert.equal(wrap.context, "", "Wrap up sent library text");
    assert.deepEqual(wrap.contextCitations, []);
    assert.equal(wrap.webSearch, false);
    assert.equal(wrap.conversationSummary, "", "Wrap up sent an older summary");
    assert.equal(wrap.history.length, 10, `Wrap up did not remember the whole session: ${wrap.history.length} messages`);
    assert.equal(wrap.history[0].content.startsWith("Ask me one question that checks"), true, "Wrap up's memory began before the session");
    assert.equal(wrap.history.some((message) => /\[[SW]\d+\]/.test(message.content)), false, "Wrap up sent citation labels with no evidence to resolve them");
    assert.equal(await strip(), null, "the strip stayed after Wrap up");
    const recap = await page.$$eval(".ai-tutor__message--assistant", (nodes) => ({
      meta: nodes.at(-1).querySelector(".ai-tutor__message-meta").textContent,
      actions: [...nodes.at(-1).querySelectorAll(".ai-tutor__message-actions button, .ai-tutor__follow-ups button")].map((node) => node.textContent.trim()),
    }));
    assert.match(recap.meta, /Session recap/, "the recap was not labelled");
    assert.ok(recap.actions.includes("Save to notes") && recap.actions.includes("Make flashcards"), `the recap offered no Save to notes or Make flashcards: ${recap.actions}`);
    assert.deepEqual(await composerCopy(), { placeholder: SOCRATIC_START_PROMPT, send: "Generate Socratic" });
  } finally {
    await sessionScenario.context.close();
  }

  // Interview practice from the authored bank (TFEAT-06). Questions missed
  // before come first; only the question is on the page until grading; the
  // model answer and rubric travel as one supplied reference, never the
  // library or the web, and never clipped; the result shows the authored
  // rubric as a checklist, no score, and the reference answer only on
  // request; the learner's verdict files the miss like a timed round's.
  const practiceRound = buildTrackRound(interviewBank, { trackId: "mle", limit: 12 }).cards.map((card) => card.id);
  const bankQuestions = new Map(normalizeTrackBank(interviewBank).questions.map((question) => [question.id, question]));
  const weakQuestion = bankQuestions.get(practiceRound.at(-1));
  const practiceScenario = await newIsolatedPage("interview-practice", {
    mocks: {
      feedback: (body) => {
        const citation = String(body.context).match(/^\[(S\d+)\]/)?.[1] || "S1";
        return { score: 92, correct: true, feedback: `You named the main risk and one mitigation. [${citation}]`, strengths: ["Named the main failure mode"], gaps: ["Rank the risks by severity", "Say how you would verify the fix"], improvedAnswer: `Start from the worst risk, then verify the fix with a held-out check. [${citation}]`, nextQuestion: "MODEL-NEXT-QUESTION" };
      },
    },
  });
  try {
    const { page, calls } = practiceScenario;
    const practiceCard = () => page.evaluate(() => {
      const card = document.querySelector(".ai-tutor__practice");
      return card ? {
        heading: card.querySelector("h3").textContent,
        prompt: card.querySelector(".ai-tutor__practice-prompt")?.textContent || "",
        buttons: [...card.querySelectorAll("button")].map((button) => [button.textContent.trim(), button.disabled]),
        reason: card.querySelector(".ai-tutor__practice-reason")?.textContent || "",
      } : null;
    });
    const setPracticeAnswer = (value) => page.$eval(".ai-tutor__practice textarea", (field, text) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    // A timed track round's miss of the question, as InterviewRound logs it.
    await patchStoredProfile(page, { mistakes: [createMistake({ prompt: weakQuestion.prompt, expected: weakQuestion.modelAnswer, reviewItemId: weakQuestion.id, documentId: weakQuestion.documentId, category: "interview", tags: ["interview-track", "mle", weakQuestion.roundType, "interview"] })] });
    await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    assert.equal(await page.$(".ai-tutor__practice"), null, "practice appeared outside Interview mode");
    await chooseMode(page, "Interview");
    await page.waitForSelector(".ai-tutor__practice button", { timeout: 10_000 });
    assert.deepEqual(await practiceCard(), { heading: "Practice an authored question", prompt: "", buttons: [["Next question", false]], reason: "" });
    assert.ok(await page.$$eval(".ai-tutor__practice-track option", (options) => options.length) >= 8, "the track picker did not list the authored tracks");
    await clickByText(page, ".ai-tutor__practice button", "Next question");
    await page.waitForSelector(".ai-tutor__practice textarea", { timeout: 5_000 });
    const asked = await practiceCard();
    assert.equal(asked.heading, "Practice question");
    assert.equal(asked.prompt, weakQuestion.prompt, "the question missed before did not come first");
    assert.equal(await page.evaluate(() => document.activeElement === document.querySelector(".ai-tutor__practice h3")), true, "the new question did not take focus");
    assert.equal(await page.evaluate((text) => document.body.innerHTML.includes(text), weakQuestion.modelAnswer.slice(0, 60)), false, "the model answer was in the page before grading");
    assert.equal(await page.$eval(".ai-tutor__composer textarea", (field) => field.value), "", "the Interview default stayed in the docked box while practising");
    assert.equal(calls.respond.length, 0, "choosing a practice question sent a request");
    const practiceTargets = await page.$$eval(".ai-tutor__practice button, .ai-tutor__practice select", (nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().height)));
    assert.ok(practiceTargets.every((height) => height >= 44), `practice controls under 44px on a phone: ${practiceTargets}`);
    await assertThemedSelects(page, "Mac tutor practice");

    // An answer that would crowd out the rubric is blocked, with the reason.
    await setPracticeAnswer("✓".repeat(2_400));
    await page.waitForFunction(() => document.querySelector(".ai-tutor__practice-reason")?.textContent, { timeout: 5_000 });
    const crowded = await practiceCard();
    assert.equal(crowded.reason, "Shorten your answer so the rubric can be included.");
    assert.deepEqual(crowded.buttons.find(([label]) => label === "Grade against rubric"), ["Grade against rubric", true], "an answer that clips the rubric could be graded");
    const answer = "I would name the main failure mode first and add a check before rollout.";
    await setPracticeAnswer(answer);
    await page.waitForFunction(() => !document.querySelector(".ai-tutor__practice-reason"), { timeout: 5_000 });
    await clickByText(page, ".ai-tutor__practice button", "Grade against rubric");
    await waitForAnswers(page, 1);
    assert.equal(calls.respond.length, 1, "the blocked answer was sent");
    const graded = calls.respond[0].body;
    assert.equal(graded.task, "answer_feedback");
    assert.equal(graded.responseFormat, "structured");
    assert.equal(graded.webSearch, false, "grading used the web");
    assert.deepEqual(graded.history, [], "grading sent conversation history");
    assert.equal(graded.contextCitations.length, 1, "grading sent more than its reference");
    assert.match(graded.context, new RegExp(`^\\[S${graded.contextCitations[0]}\\] Interview reference: ${weakQuestion.id} — `), "the reference was not the one supplied source");
    assert.ok(graded.context.includes(weakQuestion.rubric.at(-1)) && graded.context.includes(weakQuestion.modelAnswer.slice(-60)), "the reference was not sent whole");
    assert.equal(graded.documentTitle, `Interview reference: ${weakQuestion.id}`);
    assert.ok(graded.prompt.includes(`Interview question: ${weakQuestion.prompt}\n\nMy answer: ${answer}`), "the grading question did not carry the question and answer");
    assert.equal(await page.evaluate(() => document.activeElement === [...document.querySelectorAll(".ai-tutor__message--assistant")].at(-1)), true, "focus did not move to the feedback");
    const result = await page.$eval(".ai-tutor__rubric-result", (node) => ({
      legend: node.querySelector(".ai-tutor__rubric legend")?.textContent,
      points: [...node.querySelectorAll(".ai-tutor__rubric label")].map((label) => [label.textContent, label.querySelector("input").type, Math.round(label.getBoundingClientRect().height) >= 44]),
      headings: [...node.querySelectorAll("h5")].map((heading) => heading.textContent),
      caption: node.querySelector(".ai-tutor__rubric-caption")?.textContent,
      text: node.textContent,
      citations: node.querySelectorAll("button.ai-tutor__citation").length,
    }));
    assert.equal(result.legend, "Rubric");
    assert.deepEqual(result.points, weakQuestion.rubric.map((bullet) => [bullet, "checkbox", true]), "the authored rubric was not a checklist of 44px points");
    assert.deepEqual(result.headings, ["You may have missed", "What you covered", "Feedback", "Next question"]);
    assert.equal(result.caption, "AI feedback can be generous; trust the rubric.");
    assert.equal(/\b92\b|score|MODEL-NEXT-QUESTION/i.test(result.text), false, "the result showed the model's score or its own next question");
    assert.equal(result.text.includes(weakQuestion.modelAnswer.slice(0, 60)), false, "the reference answer was shown before it was asked for");
    assert.ok(result.citations >= 1, "the reference citation did not render as a control");
    await page.$eval(".ai-tutor__rubric-toggle", (button) => button.click());
    assert.equal(await page.$eval(".ai-tutor__rubric-reference", (node) => node.textContent.includes("Reference answer") && node.textContent.includes("A stronger version of your answer")), true, "Show reference answer did not reveal both answers");
    assert.equal(await page.evaluate((text) => document.querySelector(".ai-tutor__rubric-reference").textContent.includes(text), weakQuestion.modelAnswer.slice(0, 60)), true);
    assert.equal((await practiceCard()).heading, "Practice an authored question", "the graded question stayed in the card");

    // The ticks and the rubric view survive a reload.
    await page.$$eval(".ai-tutor__rubric input", (inputs) => inputs[0].click());
    await waitForStoredHistory(page, 2);
    await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__rubric input", { timeout: 10_000 });
    assert.deepEqual(await page.$$eval(".ai-tutor__rubric input", (inputs) => inputs.map((input) => input.checked)), weakQuestion.rubric.map((_, index) => index === 0), "a reload lost the rubric view or its ticks");

    // Missed points: merged with the timed round's miss of the question.
    await clickByText(page, ".ai-tutor__rubric-outcome button", "Missed points, log to mistake notebook");
    await page.waitForFunction(() => document.querySelector(".ai-tutor__rubric-result [role='status']")?.textContent.includes("mistake notebook"), { timeout: 5_000 });
    await page.waitForFunction(() => new Promise((resolve) => {
      const request = indexedDB.open("lumen-ai-notes", 1);
      request.onsuccess = () => {
        const get = request.result.transaction("study-data", "readonly").objectStore("study-data").get("profile");
        get.onsuccess = () => resolve(get.result?.mistakes?.[0]?.occurrences === 2);
        get.onerror = () => resolve(false);
      };
      request.onerror = () => resolve(false);
    }), { timeout: 8_000 });
    const logged = (await readProfile(page)).mistakes;
    assert.equal(logged.length, 1, "a practice miss did not merge with the question's earlier miss");
    assert.deepEqual([logged[0].reviewItemId, logged[0].response, logged[0].documentId], [weakQuestion.id, answer, weakQuestion.documentId]);
    assert.ok(["interview-track", "mle", weakQuestion.roundType, "interview"].every((tag) => logged[0].tags.includes(tag)), `the miss lost its track tags: ${logged[0].tags}`);
    assert.equal(await page.$$eval(".ai-tutor__rubric-outcome button", (buttons) => buttons.every((button) => button.getAttribute("aria-disabled") === "true")), true, "the verdict could be given twice");

    // An authored follow-up is answered to the interviewer; the next bank
    // question skips the one just practised.
    await clickByText(page, ".ai-tutor__rubric-next button", "Answer this");
    await page.waitForFunction(() => document.activeElement === document.querySelector(".ai-tutor__composer textarea"), { timeout: 5_000 });
    assert.equal(await activeMode(page), "Interview");
    assert.equal(await page.$eval(".ai-tutor__composer textarea", (field) => field.value), `Interview follow-up: ${weakQuestion.followUps[0]}\n\nMy answer: `);
    await setComposerPrompt(page, "");
    await clickByText(page, ".ai-tutor__practice button", "Next question");
    await page.waitForSelector(".ai-tutor__practice textarea", { timeout: 5_000 });
    assert.notEqual((await practiceCard()).prompt, weakQuestion.prompt, "the practised question came straight back");
    assert.equal(calls.respond.length, 1);

    // Edit & reuse, Edit & regenerate and Up-arrow bring a graded answer back
    // to the practice card under its question, in Interview mode: its grading
    // question names a reference only the card supplies, so it never lands in
    // the question box (where it would be sent without that reference).
    const reopened = async (label) => {
      await page.waitForFunction(() => document.activeElement === document.querySelector(".ai-tutor__practice textarea"), { timeout: 5_000 }).catch(() => assert.fail(`${label} did not focus the practice answer`));
      assert.equal(await activeMode(page), "Interview", `${label} left Interview mode`);
      assert.equal((await practiceCard()).prompt, weakQuestion.prompt, `${label} did not bring back the graded question`);
      assert.equal(await page.$eval(".ai-tutor__practice textarea", (field) => field.value), answer, `${label} did not bring back the graded answer`);
      assert.doesNotMatch(await page.$eval(".ai-tutor__composer textarea", (field) => field.value), /Grade my answer/, `${label} put the grading question in the question box`);
      assert.match(await page.$eval(".ai-tutor__composer-notice", (node) => node.textContent), /back in the practice card/);
    };
    await chooseMode(page, "Explain");
    await setComposerPrompt(page, "");
    await clickByText(page, ".ai-tutor__message--user .ai-tutor__message-actions button", "Edit & reuse");
    await reopened("Edit & reuse");
    await setPracticeAnswer("");
    await chooseMode(page, "Explain");
    await clickByText(page, ".ai-tutor__message--assistant .ai-tutor__message-actions button", "Edit & regenerate");
    await reopened("Edit & regenerate");
    await setPracticeAnswer("");
    await setComposerPrompt(page, "");
    await page.$eval(".ai-tutor__composer textarea", (field) => { field.focus(); field.setSelectionRange(0, 0); });
    await page.keyboard.press("ArrowUp");
    await reopened("Up arrow");
    assert.equal(calls.respond.length, 1, "reopening a graded answer sent a request");
  } finally {
    await practiceScenario.context.close();
  }

  // "Work through with tutor" (TFEAT-07). A mistake-notebook entry opens the
  // tutor in Socratic with its question, expected answer and the learner's
  // answer in the box, focused and in view, and sends nothing. The insert is
  // applied once; a draft the learner wrote is replaced only on request; a
  // finished readiness check's misses open as one Explain question; neither
  // bridge exists while AI features are off.
  const bridgeScenario = await newIsolatedPage("mistake-bridge");
  try {
    const { page, calls } = bridgeScenario;
    const mistake = createMistake({ prompt: "Why does lasso produce sparse weights while ridge does not?", expected: "The L1 penalty has corners at zero, so the optimum often lands on an axis.", response: "Because lasso squares the weights.", documentId: starterChapter.id });
    const request = mistakeTutorRequest(mistake);
    const composerState = () => page.evaluate(() => {
      const field = document.querySelector(".ai-tutor__composer textarea");
      const rect = field.getBoundingClientRect();
      const nav = document.querySelector(".bottom-nav");
      const navTop = nav && getComputedStyle(nav).display !== "none" ? nav.getBoundingClientRect().top : innerHeight;
      return {
        route: location.hash,
        value: field.value,
        focused: document.activeElement === field,
        inView: rect.top >= (document.querySelector(".app-topbar")?.getBoundingClientRect().bottom ?? 0) - 1 && rect.bottom <= navTop + 1,
        notice: document.querySelector(".ai-tutor__composer-notice")?.textContent || "",
      };
    });
    const openBridge = async () => {
      await page.evaluate(() => { location.hash = "#/review"; });
      await page.waitForSelector(".mistake-card", { timeout: 10_000 });
      await clickByText(page, ".mistake-card button", "Work through with tutor");
      await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    };
    await page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    await patchStoredProfile(page, { mistakes: [mistake] });
    await page.evaluate(() => { location.hash = "#/review"; });
    await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".mistake-card", { timeout: 10_000 });
    assert.ok(await page.$$eval(".mistake-card button", (nodes) => nodes.find((node) => node.textContent.includes("Work through with tutor"))?.getBoundingClientRect().height >= 44), "the bridge was missing or under 44px on a phone");
    await clickByText(page, ".mistake-card button", "Work through with tutor");
    await page.waitForFunction((text) => document.querySelector(".ai-tutor__composer textarea")?.value === text, { timeout: 10_000 }, request.prompt);
    await page.waitForFunction(() => document.activeElement === document.querySelector(".ai-tutor__composer textarea"), { timeout: 5_000 });
    const opened = await composerState();
    assert.deepEqual(opened, { route: "#/ai", value: request.prompt, focused: true, inView: true, notice: "From mistake notebook: “Why does lasso produce sparse weights while ridge does not?” Review the question, then send." }, "the mistake did not open as a reviewed, focused question");
    assert.match(opened.value, /Expected answer: The L1 penalty[\s\S]*My answer: Because lasso squares the weights\.$/);
    assert.equal(await activeMode(page), "Socratic", "the mistake did not open in Socratic");
    assert.equal(calls.respond.length, 0, "the bridge sent a request");

    // Consumed once: leaving and returning keeps what the learner typed.
    await setComposerPrompt(page, "My own draft about dropout.");
    await page.evaluate(() => { location.hash = "#/home"; });
    await page.waitForSelector(".ai-tutor", { hidden: true, timeout: 10_000 });
    await page.evaluate(() => { location.hash = "#/ai"; });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await composerState()).value, "My own draft about dropout.", "the bridge's question came back after a remount");
    assert.equal(await page.$(".ai-tutor__prefill-confirm"), null);

    // A draft is kept unless the learner replaces it.
    await openBridge();
    await page.waitForSelector(".ai-tutor__prefill-confirm", { timeout: 5_000 });
    await page.waitForFunction(() => document.activeElement?.textContent === "Keep my draft", { timeout: 5_000 });
    assert.equal((await composerState()).value, "My own draft about dropout.", "the bridge overwrote a draft");
    await clickByText(page, ".ai-tutor__prefill-confirm button", "Keep my draft");
    assert.equal(await page.$(".ai-tutor__prefill-confirm"), null);
    assert.equal((await composerState()).value, "My own draft about dropout.");
    await openBridge();
    await page.waitForSelector(".ai-tutor__prefill-confirm", { timeout: 5_000 });
    await clickByText(page, ".ai-tutor__prefill-confirm button", "Replace draft");
    await page.waitForFunction(() => document.activeElement === document.querySelector(".ai-tutor__composer textarea"), { timeout: 5_000 });
    assert.equal((await composerState()).value, request.prompt, "Replace draft did not apply the mistake");
    assert.equal(calls.respond.length, 0);
    // Sent as placed, it retrieves with the mistake's own topic, not the
    // instructions around it, and favours the mistake's lesson.
    await page.$eval(sendSelector, (button) => button.click());
    await waitForAnswers(page, 1);
    const workedThrough = calls.respond.at(-1).body;
    assert.equal(workedThrough.task, "socratic");
    assert.equal(workedThrough.prompt.startsWith(request.prompt), true);
    assert.equal(socraticTurnFraming(workedThrough), "diagnose", "a worked-through mistake would not start with a diagnostic question (issue #82)");
    assert.equal(workedThrough.webSearch, false);
    assert.match(workedThrough.context, /Regularization|Regression/, `the mistake's topic was not retrieved: ${workedThrough.documentTitle}`);
    await setComposerPrompt(page, "");

    // A readiness check's misses open as one Explain question.
    const sentBeforeCheck = calls.respond.length;
    await page.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open("lumen-ai-notes", 1);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const transaction = open.result.transaction("study-data", "readwrite");
        const store = transaction.objectStore("study-data");
        const get = store.get("profile");
        get.onsuccess = () => {
          const profile = get.result;
          const stamp = new Date().toISOString();
          profile.reviewItems = [...profile.reviewItems, ...["chain rule", "learning rate", "batch normalization"].map((answer, index) => ({
            id: `bridge-cloze-${index}`, type: "cloze", front: `Deep learning fact ${index}: the {{${answer}}} matters.`, back: answer,
            documentId: "notes/part-07-deep-learning/01-neural-networks-and-backprop.md", tags: [], suspended: false, archived: false, buriedOnDay: "",
            dueAt: stamp, intervalDays: 1, ease: 2.5, repetitions: 1, reviewCount: 1, lapses: 0, createdAt: stamp, updatedAt: stamp, lastReviewedAt: stamp,
          }))];
          store.put(profile, "profile");
        };
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
      };
    }));
    await page.evaluate(() => { location.hash = "#/home"; });
    await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".mastery-grid", { timeout: 10_000 });
    await page.evaluate(() => [...document.querySelectorAll(".mastery-row")].find((node) => node.querySelector(".mastery-part")?.textContent === "07")?.querySelector(".mastery-check")?.click());
    await page.waitForSelector(".assessment-dialog", { timeout: 5_000 });
    await clickByText(page, ".assessment-dialog button", "Start");
    for (let index = 0; index < 3; index += 1) {
      await page.waitForSelector(".assessment-cloze input", { timeout: 5_000 });
      await page.$eval(".assessment-cloze input", (input, text) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }, `wrong ${index}`);
      await clickByText(page, ".assessment-cloze button", "Submit answer");
    }
    await page.waitForSelector(".assessment-tutor", { timeout: 5_000 });
    await page.$eval(".assessment-tutor", (button) => button.click());
    await page.waitForFunction(() => document.querySelector(".ai-tutor__composer textarea")?.value.startsWith("Explain the questions I missed in my readiness check"), { timeout: 10_000 });
    await page.waitForFunction(() => document.activeElement === document.querySelector(".ai-tutor__composer textarea"), { timeout: 5_000 });
    const misses = await composerState();
    assert.equal(misses.route, "#/ai");
    assert.equal(await page.$(".assessment-dialog"), null, "the readiness check stayed open over the tutor");
    assert.equal(await activeMode(page), "Explain");
    assert.equal((misses.value.match(/^\d\. /gm) || []).length, 3, "the misses were not listed");
    assert.match(misses.value, /Expected: chain rule[\s\S]*I answered: wrong 0/);
    assert.equal(misses.value.includes("{{"), false, "a cloze answer leaked through its blank");
    assert.equal(calls.respond.length, sentBeforeCheck, "the readiness-check bridge sent a request");

    // Ask AI on a lecture without a selection prepares a question about the
    // whole lecture, through the same bridge: its name and its text, no send.
    const sentBeforeLecture = calls.respond.length;
    await setComposerPrompt(page, "");
    const openLectureToAsk = async (lecture = starterChapter) => {
      await page.evaluate((route) => { location.hash = route; }, `#/read/${encodeURIComponent(lecture.id)}`);
      await page.waitForFunction((title) => document.querySelector(".reader-view .markdown-body h1")?.textContent.trim() === title, { timeout: 10_000 }, lecture.title);
    };
    const askAboutLecture = async (lecture = starterChapter) => {
      await openLectureToAsk(lecture);
      await clickByText(page, ".document-tools button", "Ask AI");
      await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    };
    const lectureQuestion = `Explain the main ideas of the lecture “${starterChapter.title}”.`;
    await askAboutLecture();
    await page.waitForFunction((text) => document.querySelector(".ai-tutor__composer textarea")?.value === text, { timeout: 10_000 }, lectureQuestion);
    await page.waitForFunction(() => document.activeElement === document.querySelector(".ai-tutor__composer textarea"), { timeout: 5_000 });
    assert.deepEqual(await composerState(), { route: "#/ai", value: lectureQuestion, focused: true, inView: true, notice: `From your lecture: “${starterChapter.title}”. Review the question, then send.` }, "Ask AI without a selection did not open as a reviewed, focused question");
    assert.equal(await activeMode(page), "Explain");
    const lectureDraft = "My own draft about priors.";
    await setComposerPrompt(page, lectureDraft);
    await askAboutLecture();
    await page.waitForSelector(".ai-tutor__prefill-confirm", { timeout: 5_000 });
    assert.equal((await composerState()).value, lectureDraft, "Ask AI without a selection overwrote a draft");
    await clickByText(page, ".ai-tutor__prefill-confirm button", "Keep my draft");
    assert.equal((await composerState()).value, lectureDraft);
    await askAboutLecture();
    await page.waitForSelector(".ai-tutor__prefill-confirm", { timeout: 5_000 });
    await clickByText(page, ".ai-tutor__prefill-confirm button", "Replace draft");
    assert.equal((await composerState()).value, lectureQuestion, "Replace draft did not apply the lecture's question");
    // Nobody has changed that question, so another lecture's takes its place,
    // and so does an excerpt: neither is called the learner's own.
    const nextChapter = documents.find((document) => document.partNumber === 1 && !document.isIndex && document.id !== starterChapter.id);
    await askAboutLecture(nextChapter);
    await page.waitForFunction((title) => document.querySelector(".ai-tutor__composer textarea")?.value === `Explain the main ideas of the lecture “${title}”.`, { timeout: 5_000 }, nextChapter.title)
      .catch(() => assert.fail("an unchanged question about another lecture was kept as the learner's own"));
    assert.equal(await page.$(".ai-tutor__prefill-confirm"), null, "an unchanged question about another lecture asked to be replaced");
    await openLectureToAsk();
    await page.evaluate(() => {
      const paragraph = [...document.querySelectorAll(".reader-view .markdown-body p")].find((node) => node.textContent.trim().length > 80);
      paragraph.scrollIntoView({ block: "center", behavior: "instant" });
      getSelection().selectAllChildren(paragraph);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await page.waitForSelector(".selection-toolbar", { timeout: 5_000 });
    await clickByText(page, ".selection-toolbar button", "Ask AI");
    await page.waitForFunction(() => document.querySelector(".ai-tutor__composer textarea")?.value.includes("Explain this excerpt"), { timeout: 10_000 });
    const excerptState = await composerState();
    assert.match(excerptState.value, /^Explain this excerpt from my lecture/, "an excerpt went below an unchanged question about a lecture");
    assert.doesNotMatch(excerptState.notice, /Your unsent question was kept/, "an unchanged question about a lecture was called the learner's own");
    await setComposerPrompt(page, "");
    await askAboutLecture();
    await page.waitForFunction((text) => document.querySelector(".ai-tutor__composer textarea")?.value === text, { timeout: 10_000 }, lectureQuestion);
    assert.equal(calls.respond.length, sentBeforeLecture, "Ask AI without a selection sent a request");
    await page.$eval(sendSelector, (button) => button.click());
    await page.waitForFunction(() => !document.querySelector(".ai-tutor__message--streaming") && document.querySelector(".ai-tutor__composer textarea")?.value === "", { timeout: 15_000 });
    assert.ok(calls.respond.at(-1).body.context.includes(starterChapter.title), "the question about a lecture was sent without that lecture");

    // Staying with unsaved edits keeps the reader, and the question that was
    // not asked doesn't come up in the tutor later.
    await page.evaluate((route) => { location.hash = route; }, `#/read/${encodeURIComponent(starterChapter.id)}`);
    await page.waitForSelector(".reader-view .markdown-body h1", { timeout: 10_000 });
    await clickByText(page, ".document-tools button", "Actions");
    await clickByText(page, ".reader-action-grid button", "Edit copy");
    await page.waitForSelector(".markdown-editor");
    await page.type(".markdown-editor", "Unsaved words.");
    page.once("dialog", (dialog) => dialog.dismiss());
    await clickByText(page, ".document-tools button", "Ask AI");
    assert.ok(await page.$(".markdown-editor"), "declining to leave closed the editor");
    page.once("dialog", (dialog) => dialog.accept());
    await clickByText(page, ".editor-toolbar button", "Close editor");
    await page.waitForSelector(".markdown-editor", { hidden: true });
    await page.evaluate(() => { location.hash = "#/ai"; });
    await page.waitForSelector(".ai-tutor__connection--ready", { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await composerState()).value, "", "a question the learner declined to leave for came up later");

    // AI features off: no bridge on the notebook or the check result.
    const stored = await readProfile(page);
    await patchStoredProfile(page, { settings: { ...stored.settings, aiFeaturesEnabled: false } });
    await page.evaluate(() => { location.hash = "#/review"; });
    await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".mistake-card", { timeout: 10_000 });
    assert.equal(await page.$$eval(".mistake-card button", (nodes) => nodes.some((node) => node.textContent.includes("Work through with tutor"))), false, "the bridge showed with AI features off");
  } finally {
    await bridgeScenario.context.close();
  }

  let modelOnline = false;
  const recovery = await newAuditPage("service-recovers", () => modelOnline ? secureConfig : {
    ...secureConfig, service: { ...secureConfig.service, reachable: false },
  }, { responseDelayMs: 1_500 });
  await recovery.page.goto(`${baseUrl}#/ai`, { waitUntil: "networkidle2" });
  await recovery.page.waitForSelector(".ai-tutor__connection--error");
  modelOnline = true;
  await recovery.page.waitForSelector(".ai-tutor__connection--ready", { timeout: 16_000 });
  assert.ok(recovery.calls.config.length >= 2, "Ollama recovery did not automatically refresh the stale configuration");
  assert.equal(await recovery.page.$(".ai-tutor__privacy-body"), null, "a returning learner sees repeated disclosure text");
  await recovery.page.$eval(".ai-tutor__composer textarea", (field) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "Explain test leakage briefly.");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  if (await recovery.page.$(".ai-tutor__consent input")) await recovery.page.click(".ai-tutor__consent input");
  await recovery.page.locator(sendSelector).click();
  await recovery.page.waitForSelector(".ai-tutor__message--streaming");
  assert.equal(await recovery.page.$$eval("[data-ai-engine-option]", (nodes) => nodes.every((node) => node.disabled)), true, "Mac generation did not lock the engine picker");
  await recovery.page.$eval('[data-ai-engine-option="phone-local"]', (button) => button.click());
  assert.equal(await recovery.page.$eval(".ai-learning-studio", (node) => node.dataset.aiEngine), "mac-local");
  await recovery.page.waitForSelector(".ai-tutor__message--streaming", { hidden: true });
  assert.equal(recovery.calls.respond.length, 1, "engine controls interrupted or duplicated the request");
  assert.equal(await recovery.page.$$eval("[data-ai-engine-option]", (nodes) => nodes.every((node) => !node.disabled)), true);
  await recovery.page.close();

  assert.deepEqual(runtimeErrors, [], `runtime errors: ${runtimeErrors.join(" | ")}`);
  console.log("AI UI audit passed: the chat window fit at wide, phone, landscape, 200% text, fallback and first-visit sizes with following on Send and the keyboard dock, a library search tool not yet on the device named in the stage, canonical fitted request bytes, request-contract handshake and version-skew fail-closed guidance, thinking-gated Deep profile, learner pairing gate with typed rejection, remembered local disclosure, one-request web authorization/retry, visible web states, sanitized evidence links, grounded citations including the exact personal-note deep link, model-authored HTML shown as text with no forged citation control, remote images shown as links that load nothing, same-host links as text, the saved answer and AI flashcards inert in the Notebook, the review dialog preview and the review deck, validated quiz, answer-to-note clipping, bounded persistence/clear, single-tab history integrity, tutor lifecycle, keyboard focus and announcements, the docked composer at five viewports, the request options sheet, jump to latest and answer ready, keyboard sending and Esc stop, staged grounded progress, the docked composer at five viewports, the request options sheet, jump to latest and answer ready, keyboard sending and Esc stop, staged grounded progress, one-tap follow-ups, suggested starts, quiz follow-through with answer checks and mistake saving, Listen, New topic with export and the three-hour context break, the docked composer at five viewports, the request options sheet, jump to latest and answer ready, keyboard sending and Esc stop, staged grounded progress, one-tap follow-ups, suggested starts, quiz follow-through with answer checks and mistake saving, Listen, New topic with export and the three-hour context break, Socratic sessions with hint, reveal and wrap-up, the docked composer at five viewports, the request options sheet, jump to latest and answer ready, keyboard sending and Esc stop, staged grounded progress, one-tap follow-ups, suggested starts, quiz follow-through with answer checks and mistake saving, Listen, New topic with export and the three-hour context break, Socratic sessions with hint, reveal and wrap-up, rubric-graded interview practice, the docked composer at five viewports, the request options sheet, jump to latest and answer ready, keyboard sending and Esc stop, staged grounded progress, one-tap follow-ups, suggested starts, quiz follow-through with answer checks and mistake saving, Listen, New topic with export and the three-hour context break, Socratic sessions with hint, reveal and wrap-up, rubric-graded interview practice, Work-through-with-tutor bridges from the mistake notebook and readiness checks, and fail-closed states verified without a real model or search call.");
} catch (error) {
  if (error !== selectedCasesOnly) throw error;
} finally {
  await browser?.close();
  await rm(profileDirectory, { recursive: true, force: true });
}
