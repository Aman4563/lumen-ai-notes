import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";
import { createServer } from "vite";
import { mistakeTutorRequest } from "../src/lib/tutorBridge.js";
import { settled, waitForTheme } from "./audit_waits.mjs";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
// axe-core, for the contrast of a Lite conversation in every theme.
const axeSource = await readFile(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const profileDirectory = await mkdtemp(join(tmpdir(), "lumen-phone-ai-ui-profile-"));
const runtimeErrors = [];
let browser;
let vite;

const clickByText = async (page, selector, text) => {
  const clicked = await page.$$eval(selector, (nodes, expected) => {
    const target = nodes.find((node) => node.textContent.replace(/\s+/g, " ").trim().includes(expected));
    target?.click();
    return Boolean(target);
  }, text);
  assert.ok(clicked, `could not find ${selector} containing “${text}”`);
};

// Phones pick the mode from a native select; wider screens show chips.
const openDownloadOffer = (page) => page.$$eval(".phone-local-ai-offer:not([open]) > summary", (nodes) => nodes[0]?.click());

const chooseMode = async (page, label) => {
  if (await page.$(".phone-tutor__mode-select select")) {
    const value = await page.$$eval(".phone-tutor__mode-select option", (options, text) => options.find((option) => option.textContent.trim() === text)?.value || "", label);
    assert.ok(value, `the On-device mode select has no “${label}” option`);
    await page.select(".phone-tutor__mode-select select", value);
    return;
  }
  await clickByText(page, ".phone-tutor__mode-tabs button", label);
};

const activeMode = (page) => page.evaluate(() => {
  const select = document.querySelector(".phone-tutor__mode-select select");
  return (select ? select.selectedOptions[0]?.textContent : document.querySelector(".phone-tutor__mode-tabs button[aria-pressed='true']")?.textContent)?.trim() || "";
});

// The sheet slides in for 200ms. Its controls are measured once it has:
// mid-slide under load a 44px button once read 43.99997px. The wait used to
// give up silently after 2 s; now it lasts until the sheet is still (#138).
const sheetSettled = (page) => settled(page, "the Options sheet", { selector: ".tutor-sheet__scrim" });

// Depth, Answer length and the web fallback live in the Options sheet
// (#94): one tap opens it, Done closes it.
const withOptions = async (page, action) => {
  await page.click(".phone-tutor__options");
  await page.waitForSelector(".tutor-sheet .phone-tutor__search-toggle input");
  await sheetSettled(page);
  const result = await action();
  await page.click(".tutor-sheet__done");
  await page.waitForSelector(".tutor-sheet", { hidden: true });
  return result;
};
const toggleWebFallback = (page) => withOptions(page, () => page.click(".phone-tutor__search-toggle input"));

// The box starts empty (#94); "Use suggestion" puts the mode's question,
// shown as the box's placeholder, in it and then goes.
const useSuggestion = async (page) => {
  const placeholder = await page.$eval(".phone-tutor__composer textarea", (field) => field.placeholder);
  await clickByText(page, ".phone-tutor__composer-meta button", "Use suggestion");
  await page.waitForFunction(() => document.querySelector(".phone-tutor__composer textarea")?.value.length > 0);
  const value = await page.$eval(".phone-tutor__composer textarea", (field) => field.value);
  assert.ok(placeholder.length > 20 && value === placeholder, `Use suggestion did not put the mode's suggested question in the box: ${JSON.stringify({ placeholder, value })}`);
  assert.equal(await page.$$eval(".phone-tutor__composer-meta button", (nodes) => nodes.some((node) => node.textContent.includes("Use suggestion"))), false, "Use suggestion stayed after filling the box");
};

const touchSize = (page, selector) => page.$$eval(selector, (nodes) => nodes.filter((node) => {
  const style = getComputedStyle(node);
  const rect = node.getBoundingClientRect();
  return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
}).map((node) => {
  const rect = node.getBoundingClientRect();
  return { tag: node.tagName.toLowerCase(), type: node.getAttribute("type") || "", name: node.getAttribute("aria-label") || node.textContent.replace(/\s+/g, " ").trim(), width: rect.width, height: rect.height };
}));

// Chat window fit for On-device Lite (#94): the docked question box, the
// Options sheet, the engine card and the conversation against the top bar,
// the bottom navigation and the viewport. The first open (no model yet) is
// checked in the app itself (LUMEN_URL when set); a loaded model and a
// conversation from earlier in the session in the fixture, inside the app's
// shell. Failures are collected so one run names every defect.
// LUMEN_PHONE_AI_UI_CASES=chat-fit runs only these.
const liteGeometry = () => {
  const box = (node) => {
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    return { top: Math.round(rect.top), bottom: Math.round(rect.bottom), height: Math.round(rect.height) };
  };
  const nav = document.querySelector(".bottom-nav");
  const navShown = Boolean(nav) && getComputedStyle(nav).display !== "none";
  const composer = document.querySelector(".phone-tutor__composer");
  const page = document.querySelector(".ai-page");
  return {
    viewport: [innerWidth, innerHeight],
    scrollY: Math.round(scrollY),
    maxScroll: document.documentElement.scrollHeight - innerHeight,
    sideways: document.documentElement.scrollWidth > innerWidth + 1,
    topbar: Math.round(Math.max(0, document.querySelector(".app-topbar")?.getBoundingClientRect().bottom ?? 0)),
    navTop: Math.round(navShown ? nav.getBoundingClientRect().top : innerHeight),
    navHidden: navShown && getComputedStyle(nav).visibility === "hidden",
    composer: { ...box(composer), position: getComputedStyle(composer).position },
    field: box(composer.querySelector("textarea")),
    send: box(composer.querySelector("button[type='submit']")),
    options: box(document.querySelector(".phone-tutor__options")),
    welcome: box(document.querySelector(".phone-tutor__welcome")),
    welcomeText: box(document.querySelector(".phone-tutor__welcome")?.lastElementChild),
    question: box([...document.querySelectorAll(".phone-tutor__message.is-user")].at(-1)),
    end: box(document.querySelector(".phone-tutor__conversation-end")),
    jump: box(document.querySelector(".phone-tutor__jump")),
    card: box(document.querySelector(".phone-local-ai")),
    manage: box(document.querySelector(".phone-local-ai-more > summary")),
    cardDetailsShown: [...document.querySelectorAll(".phone-local-ai-facts, .phone-local-ai-privacy")].some((node) => node.checkVisibility()),
    // The engine card's controls in Tab order, by where they are drawn.
    cardOrder: [...document.querySelectorAll(".phone-local-ai :is(summary, input, button, select, a[href])")].filter((node) => !node.disabled && node.checkVisibility()).map((node) => Math.round(node.getBoundingClientRect().top)),
    page: page ? { overflow: page.scrollHeight - page.clientHeight, anchor: getComputedStyle(page).overflowAnchor } : null,
    conversation: box(document.querySelector(".phone-tutor__conversation")),
    // The tutor's text and controls drawn under the question box.
    covered: (() => {
      const dock = composer.getBoundingClientRect();
      return [...document.querySelectorAll(".phone-tutor *")].filter((node) => !composer.contains(node) && !node.closest(".phone-tutor__jump") && (!node.children.length || node.matches("button, select, summary, label, a")) && node.checkVisibility()).filter((node) => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.bottom > dock.top + 1 && rect.top < dock.bottom - 1 && rect.right > dock.left + 1 && rect.left < dock.right - 1;
      }).map((node) => `${node.tagName.toLowerCase()} “${node.textContent.replace(/\s+/g, " ").trim().slice(0, 24)}”`);
    })(),
  };
};

const liteChatFitOnly = Symbol("only the On-device Lite chat window fit checks");
const auditLiteChatFit = async ({ appUrl, fixtureUrl }) => {
  const failures = [];
  const expect = (ok, message, detail) => { if (!ok) failures.push(`${message}: ${JSON.stringify(detail)}`); };
  const settle = (page) => page.evaluate(() => new Promise((resolve) => {
    let frames = 0;
    let last = "";
    const started = performance.now();
    const tick = () => {
      const key = `${Math.round(scrollY)}:${document.documentElement.scrollHeight}:${Math.round(document.querySelector(".phone-tutor__composer")?.getBoundingClientRect().top ?? 0)}`;
      frames = key === last ? frames + 1 : 0;
      last = key;
      if (frames >= 6 || performance.now() - started > 3_000) resolve();
      else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }));
  const geometry = async (page) => { await settle(page); return page.evaluate(liteGeometry); };
  const inView = (g, rect) => Boolean(rect) && rect.top >= g.topbar - 1 && rect.bottom <= Math.min(g.navTop, g.viewport[1]) + 1;
  // Docked at or above the navigation; on a page taller than the screen, just
  // above it (the dock keeps an 8px gap) rather than risen off it.
  const docked = (g, { rests = true } = {}) => g.composer.position === "sticky" && g.composer.bottom <= g.navTop && (!rests || g.navTop - g.composer.bottom <= 10);
  const toEnd = (page) => page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
  // Wide screens, nothing asked yet, at the top of the page: the question
  // box covers none of the tutor and waits in the page flow right under the
  // welcome, not below an empty conversation's reserved height.
  const waitsUnderWelcome = (g, name) => {
    expect(!g.covered.length, `${name}: the question box covers the tutor at the top of the page`, { covered: g.covered, composer: g.composer });
    expect(g.composer.position !== "sticky" && g.conversation && g.composer.top - g.conversation.bottom <= 24, `${name}: with nothing asked the question box is not in the page flow right under the welcome`, { composer: g.composer, conversation: g.conversation });
  };
  const open = async (label, url, viewport, { largeText = false, keyboard = false, blockResults = false } = {}) => {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    if (blockResults) {
      // The quiz, flashcard and plan views fail to download.
      await page.setRequestInterception(true);
      page.on("request", (request) => { if (request.url().includes("PhoneTutorResults")) void request.abort(); else void request.continue(); });
    }
    const phone = viewport.width < 981;
    await page.setViewport({ deviceScaleFactor: 1, isMobile: phone, hasTouch: phone, ...viewport });
    page.on("pageerror", (error) => runtimeErrors.push(`${label}: ${error.message}`));
    await page.evaluateOnNewDocument((large, fakeKeyboard) => {
      try { localStorage.setItem("lumen.ai.engine.v1", "phone-local"); } catch { /* the fixture needs no engine choice */ }
      // 200% text from the first paint, as a browser text-size setting gives.
      if (large) {
        const enlarge = new MutationObserver(() => {
          if (!document.documentElement) return;
          document.documentElement.style.fontSize = "200%";
          enlarge.disconnect();
        });
        enlarge.observe(document, { childList: true });
      }
      if (fakeKeyboard) {
        // Headless Chrome has no on-screen keyboard: a stand-in visual
        // viewport whose height the test shrinks as a keyboard would.
        const visual = new EventTarget();
        window.__lumenKeyboard = 0;
        Object.defineProperties(visual, {
          height: { get: () => innerHeight - window.__lumenKeyboard },
          width: { get: () => innerWidth },
          offsetTop: { get: () => 0 },
          offsetLeft: { get: () => 0 },
          scale: { get: () => 1 },
        });
        Object.defineProperty(window, "visualViewport", { configurable: true, get: () => visual });
      }
    }, largeText, keyboard);
    await page.goto(url, { waitUntil: "networkidle2", timeout: 45_000 });
    await page.waitForSelector(".phone-tutor__composer", { timeout: 20_000 });
    await page.waitForFunction(() => !/Checking/.test(document.querySelector(".phone-local-ai-badge")?.textContent || "Checking"), { timeout: 15_000 });
    return { context, page };
  };

  // First open, before the model is downloaded, in the app: on phones the
  // question box and Send are on screen, docked just above the navigation
  // and one line tall; the engine card keeps its details behind a
  // disclosure; Options opens in one tap on Depth, Answer length and the web
  // fallback; and at the page end the dock covers none of the conversation.
  // Wide screens keep a page that grows with the tutor rather than the Mac
  // tutor's column, and until the first question the box waits in it,
  // covering nothing, right under the welcome (docked, it cut the mode tabs
  // at 1280x720).
  const firstOpen = [
    ["320x568", { width: 320, height: 568 }],
    ["375x667", { width: 375, height: 667 }],
    ["393x852", { width: 393, height: 852 }],
    ["430x932", { width: 430, height: 932 }],
    ["393x852 at 200% text", { width: 393, height: 852 }, { largeText: true }],
    ["320x568 at 200% text", { width: 320, height: 568 }, { largeText: true }],
    ["1280x720", { width: 1280, height: 720 }],
  ];
  for (const [name, viewport, options = {}] of firstOpen) {
    const phone = viewport.width < 981;
    const { context, page } = await open(`lite-first-${name}`, `${appUrl}#/ai`, viewport, options);
    try {
      const g = await geometry(page);
      if (phone) expect(inView(g, g.field) && inView(g, g.send), `${name}: the question box or Send is off screen at first open`, { field: g.field, send: g.send, topbar: g.topbar, navTop: g.navTop });
      // A first-run card without the download approval (no WebGPU, as on
      // Linux CI) can leave a page no taller than the screen.
      if (phone) expect(docked(g, { rests: g.maxScroll > 1 }), `${name}: the question box is not docked just above the navigation`, { composer: g.composer, navTop: g.navTop });
      else waitsUnderWelcome(g, name);
      if (phone && !options.largeText) expect(g.composer.height <= 124, `${name}: the docked composer is taller than about 120px`, g.composer);
      expect(!g.cardDetailsShown, `${name}: the engine card shows its model facts and privacy notes at first open`, g.card);
      expect(g.cardOrder.every((top, index) => index === 0 || top >= g.cardOrder[index - 1] - 4), `${name}: Tab moves back up the engine card`, g.cardOrder);
      expect(!g.sideways, `${name}: the page scrolls sideways`, g.viewport);
      const cutNames = await page.$$eval(".ai-engine-picker__options strong", (names) => names.filter((node) => node.scrollWidth > node.clientWidth + 1 || node.getBoundingClientRect().right > node.closest("button").getBoundingClientRect().right).map((node) => node.textContent));
      expect(!cutNames.length, `${name}: the name of a tutor is cut`, cutNames);
      if (!phone) expect(g.page && g.page.overflow <= 1, `${name}: the tutor overflows a fixed-height page`, g.page);
      // On a wide screen Options is with the box, in the page flow.
      if (!phone) await toEnd(page);
      const reach = phone ? g : await geometry(page);
      expect(inView(reach, reach.options), `${name}: Options is off screen`, reach.options);
      if (reach.options) {
        await page.click(".phone-tutor__options");
        const sheet = await page.waitForSelector(".tutor-sheet", { timeout: 3_000 }).then(() => page.evaluate(async (wide) => {
          const panel = document.querySelector(".tutor-sheet");
          // Measured once the sheet has slid in.
          await Promise.all(panel.getAnimations().map((animation) => animation.finished.catch(() => {})));
          const controls = [...panel.querySelectorAll("select, button")];
          // A desktop's themed select is 40px (#92); 44px on phones and touch.
          const least = (node) => (wide && node.tagName === "SELECT" && !matchMedia("(pointer: coarse)").matches ? 40 : 44);
          return {
            labels: [...panel.querySelectorAll(".phone-tutor__composer-head label > span")].map((node) => node.textContent).join("|"),
            web: /current-web fallback/i.test(panel.querySelector(".phone-tutor__search-toggle")?.textContent || ""),
            small: controls.filter((node) => node.getBoundingClientRect().height < least(node)).map((node) => `${node.textContent.trim().slice(0, 20)} ${Math.round(node.getBoundingClientRect().height)}px`),
            outside: [...panel.querySelectorAll("select, .phone-tutor__search-toggle")].filter((node) => {
              const rect = node.getBoundingClientRect();
              return rect.top < 0 || rect.bottom > innerHeight + 1;
            }).length,
            spilled: [...panel.querySelectorAll(".tutor-sheet__body > *")].filter((node) => node.scrollHeight > node.clientHeight + 2).map((node) => node.textContent.trim().slice(0, 30)),
          };
        }, !phone), () => null);
        expect(sheet && sheet.labels === "Depth|Answer length" && sheet.web && !sheet.small.length && (options.largeText || !sheet.outside), `${name}: one tap on Options did not show Depth, Answer length and the web fallback in view at full size (44px; a desktop select 40px)`, sheet);
        expect(sheet && !sheet.spilled.length, `${name}: words in the Options sheet run out of their box, over the next ones`, sheet?.spilled);
        if (sheet) {
          await page.click(".tutor-sheet__done");
          await page.waitForSelector(".tutor-sheet", { hidden: true, timeout: 3_000 }).catch(() => {});
        }
      }
      await toEnd(page);
      const end = await geometry(page);
      expect(end.end.bottom <= end.composer.top + 1, `${name}: at the page end the conversation is under the dock`, { end: end.end, composer: end.composer });
      if (phone) expect(docked(end, { rests: end.maxScroll > 1 }), `${name}: at the page end the dock rose off the navigation or sank under it`, { composer: end.composer, navTop: end.navTop });
      else expect(inView(end, end.field) && inView(end, end.send), `${name}: at the page end the question box or Send is off screen`, { field: end.field, send: end.send });
    } catch (error) {
      failures.push(`${name}: ${error.message.split("\n")[0]}`);
    } finally {
      await context.close();
    }
  }

  // Loading the model collapses the engine card to one line with Manage;
  // the conversation starts clear of the dock; a question sent from the dock
  // shows above it; and Jump to latest floats above the dock.
  {
    const { context, page } = await open("lite-load", `${fixtureUrl}/__phone-ai-audit?shell`, { width: 393, height: 852 });
    try {
      await openDownloadOffer(page);
      await page.click(".phone-local-ai-consent input");
      await page.click(".phone-local-ai-actions .button.primary");
      await page.waitForFunction(() => document.querySelector(".phone-local-ai-badge")?.textContent.includes("Loaded"), { timeout: 10_000 });
      const g = await geometry(page);
      // One row: the heading's small line may wrap beside Manage.
      expect(g.card.height <= 100 && g.manage && /Manage/.test(await page.$eval(".phone-local-ai-more > summary", (node) => node.textContent)) && g.manage.bottom <= g.card.bottom, "393x852 loaded: the engine card did not collapse to one line with Manage", { card: g.card, manage: g.manage });
      // 27px spare here; a wider font may take some of it.
      expect(g.welcome && g.welcome.bottom <= g.composer.top + 40, "393x852 loaded: the dock covers the conversation at open", { welcome: g.welcome, composer: g.composer });
      expect(inView(g, g.field) && inView(g, g.send) && docked(g, { rests: false }) && g.composer.height <= 124, "393x852 loaded: the question box is not docked, one line and on screen", { composer: g.composer, field: g.field, send: g.send, navTop: g.navTop });
      if (g.manage) {
        await page.click(".phone-local-ai-more > summary");
        const manage = await page.$$eval(".phone-local-ai-more .phone-local-ai-actions button", (nodes) => nodes.map((node) => [node.textContent.trim(), node.getBoundingClientRect().height >= 44]));
        expect(JSON.stringify(manage) === JSON.stringify([["Release memory", true], ["Clear model files", true]]), "393x852 loaded: Manage did not offer Release memory and Clear model files at 44px", manage);
        await page.click(".phone-local-ai-more > summary");
      }
      // An older build without Use suggestion still holds the mode's question.
      if (await page.$eval(".phone-tutor__composer textarea", (field) => !field.value)) await useSuggestion(page);
      await page.evaluate(() => { window.__PHONE_AI_AUDIT__.slowNextGeneration = 60; });
      await page.click(".phone-tutor__composer button[type='submit']");
      await page.waitForSelector(".phone-tutor__message.is-user", { timeout: 5_000 });
      const sent = await page.evaluate(liteGeometry);
      expect(sent.question && sent.question.top >= sent.topbar - 1 && sent.question.bottom <= sent.composer.top + 1, "393x852 loaded: the question sent from the dock is not shown above it", { question: sent.question, composer: sent.composer });
      await page.waitForFunction(() => document.querySelector(".phone-tutor__message.is-streaming")?.getBoundingClientRect().height > 700, { timeout: 8_000 });
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      await page.waitForSelector(".phone-tutor__jump", { timeout: 3_000 }).catch(() => {});
      const back = await page.evaluate(liteGeometry);
      expect(back.jump && back.jump.top >= back.topbar && back.jump.bottom <= back.composer.top, "393x852 loaded: Jump to latest is not in view above the dock", { jump: back.jump, composer: back.composer, topbar: back.topbar });
      await page.waitForFunction(() => !document.querySelector(".phone-tutor__message.is-streaming"), { timeout: 15_000 });
    } catch (error) {
      failures.push(`393x852 loaded: ${error.message.split("\n")[0]}`);
    } finally {
      await context.close();
    }
  }

  // A conversation from earlier in this session opens at its latest turn,
  // just above the dock (in landscape, above the navigation), with scroll
  // anchoring off; at the page end the dock covers none of it.
  const latest = [
    ["393x852", { width: 393, height: 852 }],
    ["320x568", { width: 320, height: 568 }],
    ["393x852 at 200% text", { width: 393, height: 852 }, { largeText: true }],
    ["852x393", { width: 852, height: 393 }],
    ["1280x720", { width: 1280, height: 720 }],
    ["1280x609", { width: 1280, height: 609 }],
  ];
  for (const [name, viewport, options = {}] of latest) {
    const { context, page } = await open(`lite-latest-${name}`, `${fixtureUrl}/__phone-ai-audit?shell&loaded&history=5`, viewport, options);
    try {
      await page.waitForSelector(".phone-tutor__message.is-assistant", { timeout: 10_000 });
      const g = await geometry(page);
      const edge = g.composer.position === "sticky" ? Math.min(g.composer.top, g.navTop) : g.navTop;
      expect(g.scrollY > 0 && g.end.bottom <= edge + 1 && g.end.bottom >= edge - 120, `${name}: the conversation did not open at its latest turn above the dock`, { scrollY: g.scrollY, end: g.end, composer: g.composer, navTop: g.navTop });
      expect(g.page?.anchor === "none", `${name}: scroll anchoring can still move the page`, g.page);
      // A conversation docks the box on a wide screen too.
      if (viewport.width >= 981) expect(g.composer.position === "sticky", `${name}: with a conversation the question box is not docked`, g.composer);
      // An answer's actions wrap rather than widen the page into a zoom-out.
      expect(g.viewport[0] === viewport.width, `${name}: an answer's actions widen the page`, g.viewport);
      await toEnd(page);
      const end = await geometry(page);
      expect(end.end.bottom <= end.composer.top + 1 && inView(end, end.field) && inView(end, end.send), `${name}: at the page end the conversation is under the dock or the question box is off screen`, { end: end.end, composer: end.composer, field: end.field, navTop: end.navTop });
      if (viewport.width < 981 && viewport.height > 480) expect(docked(end), `${name}: at the page end the dock rose off the navigation or sank under it`, { composer: end.composer, navTop: end.navTop });
    } catch (error) {
      failures.push(`${name} latest turn: ${error.message.split("\n")[0]}`);
    } finally {
      await context.close();
    }
  }

  // Sending with Enter keeps focus in the box while the answer runs and
  // after it lands, and the answered question leaves the dock, which is one
  // line again.
  {
    const { context, page } = await open("lite-send", `${fixtureUrl}/__phone-ai-audit?shell&loaded`, { width: 393, height: 852 });
    try {
      await useSuggestion(page);
      await page.evaluate(() => { window.__PHONE_AI_AUDIT__.slowNextGeneration = 20; });
      // Enter sends through the form (only with a fine pointer; the same path).
      await page.$eval(".phone-tutor__composer textarea", (field) => { field.focus(); field.form.requestSubmit(); });
      await page.waitForSelector(".phone-tutor__message.is-streaming", { timeout: 5_000 });
      const running = await page.evaluate(() => document.activeElement?.tagName.toLowerCase() || "");
      await page.waitForFunction(() => !document.querySelector(".phone-tutor__message.is-streaming") && document.querySelector(".phone-tutor__message.is-assistant"), { timeout: 15_000 });
      const g = await geometry(page);
      const done = await page.evaluate(() => ({ focus: document.activeElement?.tagName.toLowerCase() || "", value: document.querySelector(".phone-tutor__composer textarea").value }));
      expect(running === "textarea" && done.focus === "textarea", "393x852: sending from the box dropped keyboard focus", { running, done: done.focus });
      expect(done.value === "" && g.composer.height <= 124, "393x852: the answered question stayed in the dock", { value: done.value, composer: g.composer });
    } catch (error) {
      failures.push(`393x852 send: ${error.message.split("\n")[0]}`);
    } finally {
      await context.close();
    }
  }

  // A long question at the top of the page at 200% text on a small phone,
  // where the tutor's top holds the dock: the dock stays off the navigation
  // while it is typed, once the box is left and the page is back at its top,
  // and when the question is put in the box without focus. (Only typing was
  // covered once: a kept question sat 29px behind the navigation.)
  const draft = Array.from({ length: 10 }, (_, line) => `Line ${line + 1} of a long question.`).join("\n");
  const placeDraft = (page, focus) => page.$eval(".phone-tutor__composer textarea", (field, text, focused) => {
    if (focused) field.focus({ preventScroll: true });
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, draft, focus);
  const offNavigation = (g, step) => expect(g.composer.position !== "sticky" || g.composer.bottom <= g.navTop, `320x568 at 200% text: a long question ${step} left the dock behind the navigation`, { composer: g.composer, navTop: g.navTop, scrollY: g.scrollY });
  {
    const { context, page } = await open("lite-draft", `${fixtureUrl}/__phone-ai-audit?shell&loaded`, { width: 320, height: 568 }, { largeText: true });
    try {
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      await placeDraft(page, true);
      offNavigation(await geometry(page), "typed at the page top");
      await page.$eval(".phone-tutor__composer textarea", (field) => field.blur());
      offNavigation(await geometry(page), "kept after leaving the box");
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      offNavigation(await geometry(page), "kept, back at the page top");
      // The box is still reachable, docked again, at the page end.
      await toEnd(page);
      const end = await geometry(page);
      expect(docked(end) && inView(end, end.field), "320x568 at 200% text: with a long question kept, the dock is not back above the navigation at the page end", { composer: end.composer, field: end.field, navTop: end.navTop });
    } catch (error) {
      failures.push(`320x568 at 200% text draft: ${error.message.split("\n")[0]}`);
    } finally {
      await context.close();
    }
  }
  {
    const { context, page } = await open("lite-draft-placed", `${fixtureUrl}/__phone-ai-audit?shell&loaded`, { width: 320, height: 568 }, { largeText: true });
    try {
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      await placeDraft(page, false);
      offNavigation(await geometry(page), "put in the box without focus");
    } catch (error) {
      failures.push(`320x568 at 200% text placed draft: ${error.message.split("\n")[0]}`);
    } finally {
      await context.close();
    }
  }

  // Wide screens, nothing asked yet, at the top of the page: the question
  // box covers none of the tutor and waits in the page flow right under the
  // welcome, and is on screen at the page end. The welcome and, on a first
  // run, the download approval and Download & load are above it. Docked, the
  // box once cut the welcome's heading (1225x671; 1280x609, the room a
  // 1280x720 screen leaves Chrome; 1024x640, 1280x640), covered Download &
  // load (1280x609, 1024x640, 1280x640) and cut the mode tabs (1280x720).
  const wideSizes = [["1024x768", { width: 1024, height: 768 }], ["1225x671", { width: 1225, height: 671 }], ["1280x720", { width: 1280, height: 720 }], ["1366x768", { width: 1366, height: 768 }], ["1440x900", { width: 1440, height: 900 }], ["1280x609", { width: 1280, height: 609 }], ["1024x640", { width: 1024, height: 640 }], ["1280x640", { width: 1280, height: 640 }]];
  for (const [name, viewport] of wideSizes) {
    for (const loaded of [true, false]) {
      const state = loaded ? "loaded" : "first run";
      const { context, page } = await open(`lite-wide-${name}-${loaded ? "loaded" : "first"}`, `${fixtureUrl}/__phone-ai-audit?shell${loaded ? "&loaded" : ""}`, viewport);
      try {
        const g = await geometry(page);
        const heading = await page.evaluate(() => {
          const node = document.querySelector(".phone-tutor__welcome h3");
          const rect = node?.getBoundingClientRect();
          return rect ? { top: Math.round(rect.top), bottom: Math.round(rect.bottom) } : null;
        });
        expect(g.welcomeText && heading, `${name} ${state}: no welcome`, { welcome: g.welcomeText });
        if (loaded) expect(g.welcomeText?.bottom <= g.composer.top + 1, `${name} loaded: the dock covers the welcome at the top of the page`, { heading, welcome: g.welcomeText, composer: g.composer });
        else {
          expect(heading && (g.welcomeText.bottom <= g.composer.top + 1 || heading.top >= g.composer.top - 1), `${name} first run: the dock cuts the welcome`, { heading, welcome: g.welcomeText, composer: g.composer });
        }
        waitsUnderWelcome(g, `${name} ${state}`);
        if (!loaded) {
          // The approval and the button come with a press on their line.
          await openDownloadOffer(page);
          await page.waitForSelector(".phone-local-ai-consent", { visible: true, timeout: 5_000 });
          const opened = await geometry(page);
          const approval = await page.evaluate(() => [".phone-local-ai-consent", ".phone-local-ai-actions .button.primary"].map((selector) => {
            const node = document.querySelector(selector);
            return node?.checkVisibility() ? Math.round(node.getBoundingClientRect().bottom) : null;
          }));
          expect(approval.every((bottom) => bottom !== null && bottom <= opened.composer.top + 1), `${name} first run: the dock covers the download approval or Download & load`, { approval, composer: opened.composer });
          waitsUnderWelcome(opened, `${name} first run with the offer open`);
        }
        await toEnd(page);
        const end = await geometry(page);
        expect(inView(end, end.field) && inView(end, end.send), `${name} ${state}: at the page end the question box or Send is off screen`, { field: end.field, send: end.send });
      } catch (error) {
        failures.push(`${name} ${state}: ${error.message.split("\n")[0]}`);
      } finally {
        await context.close();
      }
    }
  }

  // The first question docks the box on a wide screen: the question shows
  // above the dock, and so does the end of its answer at the page end.
  for (const [name, viewport] of [["1280x609", { width: 1280, height: 609 }], ["1440x900", { width: 1440, height: 900 }]]) {
    const { context, page } = await open(`lite-wide-send-${name}`, `${fixtureUrl}/__phone-ai-audit?shell&loaded`, viewport);
    try {
      await useSuggestion(page);
      await page.evaluate(() => { window.__PHONE_AI_AUDIT__.slowNextGeneration = 20; });
      await page.click(".phone-tutor__composer button[type='submit']");
      await page.waitForSelector(".phone-tutor__message.is-user", { timeout: 5_000 });
      const sent = await geometry(page);
      expect(sent.composer.position === "sticky" && sent.question && sent.question.top >= sent.topbar - 1 && sent.question.bottom <= sent.composer.top + 1, `${name}: the first question did not dock the box with the question above it`, { question: sent.question, composer: sent.composer });
      await page.waitForFunction(() => !document.querySelector(".phone-tutor__message.is-streaming") && document.querySelector(".phone-tutor__message.is-assistant"), { timeout: 15_000 });
      await toEnd(page);
      const end = await geometry(page);
      expect(end.composer.position === "sticky" && end.end.bottom <= end.composer.top + 1 && inView(end, end.field), `${name}: after the first answer the dock covers its end or the box is off screen`, { end: end.end, composer: end.composer, field: end.field });
    } catch (error) {
      failures.push(`${name} first question: ${error.message.split("\n")[0]}`);
    } finally {
      await context.close();
    }
  }

  // A conversation's text meets WCAG AA contrast in every theme, including
  // the mode label in the navy question bubbles.
  {
    const { context, page } = await open("lite-contrast", `${fixtureUrl}/__phone-ai-audit?shell&loaded&history=2`, { width: 393, height: 852 });
    try {
      await page.waitForSelector(".phone-tutor__message.is-user", { timeout: 10_000 });
      await page.evaluate(axeSource);
      for (const theme of ["paper", "dark", "contrast"]) {
        // Axe measures the new theme's settled colours, not a transition
        // (#138): a theme switch's transitions arrive in waves.
        await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
        const themed = await waitForTheme(page, theme);
        expect(themed.ok, `${theme} theme: the conversation's colours had not settled before axe ran`, themed.reason);
        const violations = await page.evaluate(async () => {
          const result = await window.axe.run(document.querySelector(".phone-tutor__conversation"), { runOnly: { type: "rule", values: ["color-contrast"] }, resultTypes: ["violations"] });
          return result.violations.flatMap((violation) => violation.nodes.map((node) => `${node.target.join(" ")}: ${(node.failureSummary || "").replace(/\s+/g, " ").slice(0, 160)}`));
        });
        expect(!violations.length, `${theme} theme: text in a Lite conversation is below AA contrast`, violations);
      }
    } catch (error) {
      failures.push(`conversation contrast: ${error.message.split("\n")[0]}`);
    } finally {
      await context.close();
    }
  }

  // A browser keeps a failed module download for the life of the page, so a
  // quiz, flashcard or plan view that could not load offers a reload that
  // works, not a retry that cannot.
  {
    const { context, page } = await open("lite-views", `${fixtureUrl}/__phone-ai-audit?shell&loaded`, { width: 393, height: 852 }, { blockResults: true });
    try {
      await chooseMode(page, "Flashcards");
      await useSuggestion(page);
      await page.click(".phone-tutor__composer button[type='submit']");
      await page.waitForFunction(() => /could not load/.test(document.querySelector(".phone-tutor__message.is-assistant .phone-tutor__empty")?.textContent || ""), { timeout: 10_000 });
      await page.evaluate(() => { window.__beforeReload = true; });
      const action = await page.$(".phone-tutor__message.is-assistant .phone-tutor__empty button");
      const [reloaded] = await Promise.all([page.waitForNavigation({ timeout: 5_000 }).then(() => true, () => false), action.click()]);
      expect(reloaded && !(await page.evaluate(() => window.__beforeReload === true)), "a view that could not load offers an action that cannot load it", { reloaded, label: await action.evaluate((node) => node.textContent).catch(() => "(page reloaded)") });
    } catch (error) {
      failures.push(`views: ${error.message.split("\n")[0]}`);
    } finally {
      await context.close();
    }
  }

  // The on-screen keyboard (a stand-in visual viewport): while the question
  // box has focus the dock rises above the keyboard and the navigation
  // hides; both come back on blur.
  {
    const { context, page } = await open("lite-keyboard", `${fixtureUrl}/__phone-ai-audit?shell&loaded`, { width: 393, height: 852 }, { keyboard: true });
    try {
      await page.$eval(".phone-tutor__composer textarea", (field) => field.focus());
      await page.evaluate(() => { window.__lumenKeyboard = 320; window.visualViewport.dispatchEvent(new Event("resize")); });
      const typing = await geometry(page);
      expect(typing.navHidden && Math.abs(typing.composer.bottom - (852 - 320 - 8)) <= 2, "the On-device dock did not rise above the keyboard or the navigation stayed", { composer: typing.composer, navHidden: typing.navHidden });
      await page.$eval(".phone-tutor__composer textarea", (field) => field.blur());
      await page.evaluate(() => { window.__lumenKeyboard = 0; window.visualViewport.dispatchEvent(new Event("resize")); });
      const done = await geometry(page);
      expect(!done.navHidden && docked(done, { rests: false }), "the On-device dock or the navigation did not come back after typing", { composer: done.composer, navTop: done.navTop, navHidden: done.navHidden });
    } catch (error) {
      failures.push(`keyboard: ${error.message.split("\n")[0]}`);
    } finally {
      await context.close();
    }
  }

  assert.deepEqual(failures, [], `On-device Lite chat window fit (#94):\n${failures.join("\n")}`);
};

// A question without a model finds passages in the lessons. The fixture shows
// every state with an engine that counts what it is asked to do; the app
// itself (LUMEN_URL when set) searches the real lessons.
// LUMEN_PHONE_AI_UI_CASES=without-model runs only these.
const withoutModelOnly = Symbol("only the checks without a model");
const FOUND = {
  passages: [
    { id: "bp-6", documentId: "notes/part-07/03-backpropagation.md", title: "Neural networks and backpropagation", section: "Neural networks and backpropagation › 6. Reverse-mode backpropagation", anchor: "6-reverse-mode-backpropagation", text: "## 6. Reverse-mode backpropagation\n\nOne backward pass gives ∂L/∂w<sub>1</sub> and every other slope. See [the chain rule](#5-chain-rule), [the loss](../part-05/01-loss.md#squared-error) or [a paper](https://example.org/backprop).\n\n| Step | Cost of the pass on a phone |\n| --- | --- |\n| Forward | one evaluation of every layer |\n| Backward | about the same again |\n\n```python\nloss.backward()\n```\n\n<math display=\"block\"><mi>δ</mi><mo>=</mo><mi>W</mi><mi>δ</mi></math>" },
    { id: "bp-1", documentId: "notes/part-07/03-backpropagation.md", title: "Neural networks and backpropagation", section: "Neural networks and backpropagation › 1. From linear model to multilayer network", anchor: "1-from-linear-model", text: "Stacking layers needs a nonlinear step between them, or the whole network is still one linear map." },
    { id: "rnn-4", documentId: "notes/part-08/01-sequences.md", title: "Sequence models", section: "Sequence models › Backpropagation through time (BPTT)", anchor: "backpropagation-through-time-bptt", text: "Unrolling the network over the steps turns it into a deep one that shares its weights." },
    { id: "note", documentId: "notes/part-09/02-attention.md", title: "Attention", section: "Personal note", anchor: "personal-note", text: "My reminder: <img src=x alt=\"\" onerror=\"window.__PASSAGE_XSS__ = true\"><script>window.__PASSAGE_XSS__ = true</script> queries ask, keys answer, values are what is read." },
  ],
  trace: { query: { terms: ["backpropagation"] }, corpus: { searchIndex: "ready" }, selection: { failedDocuments: [] } },
};
const NOTHING_FOUND = { passages: [], trace: { query: { terms: ["zzqxv"] }, corpus: { searchIndex: "ready" }, selection: { failedDocuments: [] } } };
const NOT_READABLE = { passages: [], trace: { query: { terms: ["zzqxv"] }, corpus: { searchIndex: "unavailable" }, selection: { failedDocuments: [] } } };
const auditWithoutModel = async ({ appUrl, fixtureUrl }) => {
  const field = ".phone-tutor__composer textarea";
  const button = ".phone-tutor__send";
  const turn = ".phone-tutor__message.is-passages";
  const phone = { width: 390, height: 844 };
  const scenario = async (label, run, { url = `${fixtureUrl}/__phone-ai-audit?shell`, viewport = phone, largeText = false, theme = "", found = FOUND, blocked = null, checking = false, gpu = null } = {}) => {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    try {
      const small = viewport.width < 981;
      await page.setViewport({ deviceScaleFactor: 1, isMobile: small, hasTouch: small, ...viewport });
      page.on("pageerror", (error) => runtimeErrors.push(`${label}: ${error.message}`));
      const sent = [];
      if (blocked) {
        await page.setBypassServiceWorker(true);
        await page.setRequestInterception(true);
      }
      page.on("request", (request) => {
        sent.push(request.url());
        if (!blocked) return;
        // "hold" leaves a request without an answer.
        const verdict = blocked(request.url());
        if (verdict === "hold") return;
        if (verdict) void request.abort("internetdisconnected");
        else void request.continue();
      });
      await page.evaluateOnNewDocument((large) => {
        try { localStorage.setItem("lumen.ai.engine.v1", "phone-local"); } catch { /* the fixture needs no engine choice */ }
        if (large) document.addEventListener("DOMContentLoaded", () => { document.documentElement.style.fontSize = "200%"; });
      }, largeText);
      if (gpu !== null) await page.evaluateOnNewDocument((hasGpu) => {
        Object.defineProperty(navigator, "gpu", { configurable: true, value: hasGpu ? { requestAdapter: async () => ({ limits: { maxStorageBufferBindingSize: 2 ** 31 }, features: new Set() }) } : undefined });
      }, gpu);
      await page.goto(url, { waitUntil: "networkidle2", timeout: 45_000 });
      await page.waitForSelector(".phone-tutor__composer", { timeout: 20_000 });
      if (!checking) await page.waitForFunction(() => !/Checking/.test(document.querySelector(".phone-local-ai-badge")?.textContent || "Checking"), { timeout: 15_000 });
      if (theme) {
        await page.evaluate((name) => { document.documentElement.dataset.theme = name; }, theme);
        await settled(page, `the ${theme} theme switch`);
      }
      await page.evaluate((result) => { if (window.__PHONE_AI_AUDIT__) window.__PHONE_AI_AUDIT__.found = result; }, found);
      await run(page, sent);
    } catch (error) {
      error.message = `${label}: ${error.message}`;
      throw error;
    } finally {
      await context.close();
    }
  };
  const engine = (page, read) => page.evaluate(`(${read})(window.__PHONE_AI_AUDIT__)`);
  const type = (page, text) => page.$eval(field, (node, value) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(node, value);
    node.dispatchEvent(new Event("input", { bubbles: true }));
  }, text);
  const ask = async (page, text) => {
    await type(page, text);
    await page.click(button);
  };
  const state = (page) => page.evaluate(() => {
    const row = document.querySelector(".phone-tutor__request-state");
    return row ? { words: row.querySelector("span").textContent, button: row.querySelector("button")?.textContent.trim() || "" } : null;
  });
  const waitForWords = (page, words) => page.waitForFunction((expected) => document.querySelector(".phone-tutor__request-state span")?.textContent === expected, { timeout: 10_000 }, words)
    .catch(async () => assert.fail(`the page never said “${words}”, but ${JSON.stringify(await state(page))}`));
  const landed = (page) => page.waitForSelector(turn, { timeout: 15_000 });
  const LOAD_FAILED = "Your lessons couldn't be loaded. Reload to try again.";
  const NOT_SAVED = "Your lessons aren't all saved on this device yet. Reconnect, then reload.";
  const boxText = (page) => page.$eval(field, (node) => node.value);
  const focusIsOn = (page, words, message) => page.waitForFunction((expected) => document.activeElement !== document.body && document.activeElement.textContent.trim() === expected, { timeout: 3_000 }, words).catch(() => assert.fail(message));
  // Reload in the message draws the page anew; the unsent question stays.
  const pressReload = async (page, question) => {
    await page.evaluate(() => { window.lumenBefore = true; });
    await Promise.all([
      page.waitForNavigation({ waitUntil: "networkidle2", timeout: 45_000 }),
      page.$eval(".phone-tutor__request-state button", (node) => { setTimeout(() => node.click(), 0); }),
    ]);
    await page.waitForSelector(".phone-tutor__composer", { timeout: 20_000 });
    await page.waitForFunction(() => !/Checking/.test(document.querySelector(".phone-local-ai-badge")?.textContent || "Checking"), { timeout: 15_000 });
    assert.equal(await page.evaluate(() => window.lumenBefore), undefined, "Reload did not reload the page");
    assert.equal(await boxText(page), question, "the question was gone after Reload");
  };
  // Two frames after the last change: smooth scrolling is over.
  const still = (page) => page.evaluate(() => new Promise((resolve) => {
    let last = NaN;
    let same = 0;
    const started = performance.now();
    const check = () => {
      same = Math.abs(scrollY - last) < 0.5 ? same + 1 : 0;
      last = scrollY;
      if (same >= 6 || performance.now() - started > 3_000) resolve();
      else requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  }));

  // Ask, read, open: nothing is downloaded and no model is asked.
  await scenario("a question without a model", async (page) => {
    const before = await page.evaluate(([box, send]) => ({ placeholder: document.querySelector(box).placeholder, label: document.querySelector(send).textContent.trim(), disabled: document.querySelector(send).disabled, reason: Boolean(document.querySelector(".phone-tutor__disabled-reason")), welcome: document.querySelector(".phone-tutor__welcome p").textContent }), [field, button]);
    assert.deepEqual(before, { placeholder: "What is backpropagation?", label: "Find in lessons", disabled: true, reason: false, welcome: "Ask a question and Lumen shows the passages in your lessons that match. For a written answer, load the small model." });
    await page.focus(field);
    await page.keyboard.type("What is backpropagation?");
    assert.equal(await page.$eval(button, (node) => node.disabled), false, "a question did not enable Find in lessons");
    await page.click(button);
    await landed(page);
    await still(page);
    const shown = await page.evaluate(([box, selector]) => {
      const node = document.querySelector(selector);
      const topbar = document.querySelector(".app-topbar").getBoundingClientRect().bottom;
      const own = (element) => element.querySelector("summary").textContent.replace(/\s+/g, " ").trim();
      return {
        heading: node.querySelector("h3").textContent.trim(),
        name: document.getElementById(node.getAttribute("aria-labelledby"))?.textContent.trim(),
        question: [...document.querySelectorAll(".phone-tutor__message.is-user")].at(-1).textContent,
        lines: [...node.querySelectorAll("details")].map((item) => [own(item), item.open]),
        box: document.querySelector(box).value,
        focused: document.activeElement === node,
        belowTopbar: Math.round(node.getBoundingClientRect().top - topbar),
        room: Math.round(document.documentElement.scrollHeight - innerHeight - scrollY),
        controls: [...node.querySelectorAll("button")].filter((item) => item.checkVisibility()).map((item) => item.textContent.trim()),
        answerParts: document.querySelectorAll(".phone-tutor__follow-ups, .phone-tutor__evidence, .phone-tutor__message-actions, .phone-tutor__request-state, .phone-tutor__message.is-assistant").length,
      };
    }, [field, turn]);
    assert.equal(shown.heading, "From your lessons");
    assert.equal(shown.name, "From your lessons", "a screen reader does not hear where the passages come from");
    assert.match(shown.question, /What is backpropagation\?$/);
    assert.deepEqual(shown.lines, [
      ["6. Reverse-mode backpropagation Neural networks and backpropagation", true],
      ["Backpropagation through time (BPTT) Sequence models", false],
      ["1. From linear model to multilayer network Neural networks and backpropagation", false],
      ["Personal note Attention", false],
    ]);
    assert.equal(shown.box, "", "the question stayed in the box after its passages arrived");
    assert.ok(shown.focused, "the passages did not take the focus");
    assert.ok(shown.belowTopbar >= 0 && (shown.belowTopbar <= 20 || shown.room <= 1), `the passages do not start just under the top bar: ${JSON.stringify(shown)}`);
    assert.deepEqual(shown.controls, ["Copy", "Open lesson"], "the passages show an answer's controls");
    assert.equal(shown.answerParts, 0, "the passages look like a model's answer");
    assert.doesNotMatch(await page.$eval(".phone-tutor__conversation", (node) => node.textContent), /answered locally|on-device answer|generated/i);
    assert.deepEqual(await engine(page, (audit) => [audit.modelLoads, audit.prepareCalls.length, audit.cancelCalls, audit.passageSearches.map(({ query, maxPassages }) => [query, maxPassages])]), [0, 0, 0, [["What is backpropagation?", 8]]]);

    // As the lesson page shows it, with links that stay in the app.
    const body = await page.$eval(`${turn} details[open] .markdown-body`, (node) => ({ sub: node.querySelectorAll("sub").length, table: node.querySelectorAll("table").length, math: node.querySelectorAll("math").length, copy: node.querySelectorAll(".code-copy").length, text: node.innerText }));
    assert.deepEqual([body.sub, body.table, body.math, body.copy], [1, 1, 1, 1], `the passage is not rendered as in the lesson: ${JSON.stringify(body)}`);
    assert.doesNotMatch(body.text, /##|<sub>|6\. Reverse-mode/);
    await clickByText(page, `${turn} details[open] a`, "the chain rule");
    await clickByText(page, `${turn} details[open] a`, "the loss");
    await clickByText(page, `${turn} details[open] button`, "Open lesson");
    assert.deepEqual(await engine(page, (audit) => audit.navigations), [
      { documentId: "notes/part-07/03-backpropagation.md", anchor: "5-chain-rule" },
      { documentId: "notes/part-05/01-loss.md", anchor: "squared-error" },
      { documentId: "notes/part-07/03-backpropagation.md", anchor: "6-reverse-mode-backpropagation" },
    ]);
    const outside = await page.$$eval(`${turn} details[open] a`, (links) => { const link = links.find((item) => item.textContent.includes("a paper")); return [link.href, link.target, link.rel]; });
    assert.equal(outside[0], "https://example.org/backprop");
    assert.equal(outside[1], "_blank", "an outside link would replace the app");
    assert.match(outside[2], /noopener/);

    // The learner's own note is opened: its markup runs nothing.
    await page.$eval(`${turn} details:last-of-type summary`, (node) => node.click());
    await page.waitForFunction((selector) => document.querySelector(`${selector} details:last-of-type .markdown-body`)?.textContent.includes("queries ask"), { timeout: 5_000 }, turn);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await page.evaluate(() => window.__PASSAGE_XSS__), undefined, "a note's markup ran in a passage");
    assert.equal(await page.$$eval(`${turn} [onerror], ${turn} script`, (nodes) => nodes.length), 0);
  });

  // The states and their words.
  await scenario("search states", async (page) => {
    // Shown at once, before the search could answer.
    await engine(page, (audit) => { audit.holdNextRetrieval = true; });
    await type(page, "What is backpropagation?");
    const waited = await page.evaluate(async (selector) => {
      const started = performance.now();
      document.querySelector(selector).click();
      while (!document.querySelector(".phone-tutor__working") && performance.now() - started < 2_000) await new Promise((resolve) => setTimeout(resolve, 5));
      return { after: performance.now() - started, words: document.querySelector(".phone-tutor__working")?.textContent.trim() };
    }, button);
    assert.match(waited.words || "", /^Searching your lessons…\s*Cancel$/);
    assert.ok(waited.after <= 100, `the search showed itself only after ${Math.round(waited.after)} ms`);
    // Two more presses while it runs are no new search.
    await page.$eval(button, (node) => { node.click(); node.click(); });
    await clickByText(page, ".phone-tutor__working button", "Cancel");
    await page.waitForSelector(".phone-tutor__working", { hidden: true });
    assert.deepEqual(await page.evaluate((selector) => [document.querySelector(selector).value, document.querySelectorAll(".phone-tutor__message").length, Boolean(document.querySelector(".phone-tutor__welcome"))], field), ["What is backpropagation?", 0, true], "Cancel lost the text or kept the question's turn");
    await engine(page, (audit) => audit.releaseRetrieval());
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await page.$(turn), null, "a cancelled search still showed its passages");
    assert.deepEqual(await engine(page, (audit) => [audit.passageSearches.length, audit.passageSearches[0].signal.aborted, audit.cancelCalls]), [1, true, 0], "Cancel did not stop the search alone");
    // Esc does the same, and the box keeps the focus.
    await engine(page, (audit) => { audit.holdNextRetrieval = true; });
    await page.focus(field);
    await page.click(button);
    await page.waitForSelector(".phone-tutor__working");
    await page.focus(field);
    await page.keyboard.press("Escape");
    await page.waitForSelector(".phone-tutor__working", { hidden: true });
    assert.deepEqual(await page.evaluate((selector) => [document.querySelector(selector).value, document.activeElement === document.querySelector(selector)], field), ["What is backpropagation?", true]);
    await engine(page, (audit) => audit.releaseRetrieval());
    assert.equal(await engine(page, (audit) => audit.cancelCalls), 0, "Esc on a search reached the model");

    // Nothing matches.
    await engine(page, `(audit) => { audit.found = ${JSON.stringify(NOTHING_FOUND)}; }`);
    await ask(page, "zzqxv");
    await waitForWords(page, "No passage matches. Try other words, or search the library.");
    assert.equal((await state(page)).button, "Search the library");
    assert.equal(await page.$eval(field, (node) => node.value), "zzqxv", "a question without a match left the box");
    await clickByText(page, ".phone-tutor__request-state button", "Search the library");
    assert.deepEqual(await engine(page, (audit) => audit.librarySearches), ["zzqxv"]);
    await type(page, "zzqxv again");
    assert.equal(await state(page), null, "the message stayed while the learner rewrote the question");

    // The index or a lesson could not be read: that is not "no match".
    await engine(page, `(audit) => { audit.found = ${JSON.stringify(NOT_READABLE)}; }`);
    await page.click(button);
    await waitForWords(page, LOAD_FAILED);
    assert.equal((await state(page)).button, "Reload");
    await pressReload(page, "zzqxv again");
    await engine(page, `(audit) => { audit.found = ${JSON.stringify(FOUND)}; }`);
    await page.click(button);
    await landed(page);
    assert.deepEqual(await page.$$eval(".phone-tutor__message.is-user .phone-tutor__user-text", (nodes) => nodes.map((node) => node.textContent)), ["zzqxv again"]);

    // The search tool isn't on this device yet, and there is no connection.
    await engine(page, (audit) => { audit.failNextRetrieval = true; });
    await page.evaluate(() => { Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false }); });
    await ask(page, "What is a gradient?");
    await waitForWords(page, `${NOT_SAVED} Reloading clears this conversation.`);
    assert.equal((await state(page)).button, "Reload");
    await pressReload(page, "What is a gradient?");
  });

  // The learner goes on writing while a search runs that can't read the
  // lessons: a reload brings back both texts, or says which one it keeps.
  for (const [label, typed, words, back] of [
    ["a reload after typing something else", "And what is a slope?", LOAD_FAILED, "What is a gradient?\n\nAnd what is a slope?"],
    ["a reload without room for both", "And what is a slope? ".repeat(85).trim(), `${LOAD_FAILED} The box has no room for both questions: a reload keeps the one you searched for, not the one in it now.`, "What is a gradient?"],
  ]) {
    await scenario(label, async (page) => {
      await engine(page, `(audit) => { audit.holdNextRetrieval = true; audit.found = ${JSON.stringify(NOT_READABLE)}; }`);
      await ask(page, "What is a gradient?");
      await page.waitForSelector(".phone-tutor__working");
      await type(page, typed);
      await engine(page, (audit) => audit.releaseRetrieval());
      await waitForWords(page, words);
      await pressReload(page, back);
    });
  }

  // Excerpts and prepared questions from other screens meet unsent text: none
  // of it is cut, the learner's own words stay, and inserts don't pile up.
  let nonce = 0;
  const insert = async (page, what) => {
    nonce += 1;
    await page.evaluate((item) => window.__PHONE_INSERT__(item), { title: "Gradient descent", ...what, nonce });
    await page.waitForFunction((id) => window.__PHONE_AI_AUDIT__.consumedInserts.includes(id), { timeout: 5_000 }, nonce);
  };
  const comeBack = async (page) => {
    await page.reload({ waitUntil: "networkidle2", timeout: 45_000 });
    await page.waitForSelector(field, { timeout: 15_000 });
  };
  const boxHolds = async (page, text, message) => {
    await page.waitForFunction((selector, expected) => document.querySelector(selector).value === expected, { timeout: 2_000 }, field, text).catch(() => {});
    assert.equal(await boxText(page), text, message);
  };
  const excerpt = (text) => `Explain this excerpt from my lecture “Gradient descent” in context:\n\n"${text}"`;
  const prepared = { kind: "prompt", prompt: "Work through this mistake with me, one question at a time.\n\nQuestion: Why does gradient descent step against the gradient?", modeId: "socratic" };
  await scenario("inserts nobody edited", async (page) => {
    await insert(page, { text: "The first excerpt." });
    await insert(page, prepared);
    await boxHolds(page, prepared.prompt, "an excerpt nobody edited stayed above the next insert");
    await insert(page, { text: "The second excerpt." });
    await boxHolds(page, excerpt("The second excerpt."), "a prepared question nobody edited stayed above the next insert");
    await insert(page, prepared);
    await comeBack(page);
    await insert(page, { text: "The third excerpt." });
    await boxHolds(page, excerpt("The third excerpt."), "after coming back, an insert nobody edited stayed above the next one");
  });
  await scenario("words typed below an excerpt", async (page) => {
    await insert(page, { text: "The first excerpt." });
    const edited = `${excerpt("The first excerpt.")}\n\nWhy is that so?`;
    await type(page, edited);
    await insert(page, { text: "The second excerpt." });
    await boxHolds(page, `${edited}\n\n${excerpt("The second excerpt.")}`, "an excerpt replaced words typed below the last one");
    await type(page, edited);
    await comeBack(page);
    await insert(page, { text: "The third excerpt." });
    await boxHolds(page, `${edited}\n\n${excerpt("The third excerpt.")}`, "after coming back, an excerpt replaced words typed below the last one");
  });
  // The box and the mode stay as they are, and a notice says why.
  await scenario("no room for an insert", async (page) => {
    const own = "Why does a step follow the slope? ".repeat(50).trim();
    await type(page, own);
    await insert(page, prepared);
    await boxHolds(page, own, "the learner's own text was cut or replaced, or what came to it was cut");
    assert.deepEqual(await engine(page, (audit) => audit.notifications.at(-1)), ["Your unsent question is still in the box, and there is no room for both. Send or clear it, then try again.", "warning"], "nothing says that there was no room");
    assert.equal(await activeMode(page), "Explain", "a question that found no room set its mode");
    await type(page, "");
    await insert(page, prepared);
    await boxHolds(page, prepared.prompt, "the prepared question did not come once the box was empty");
    assert.equal(await activeMode(page), "Socratic");
  });
  await scenario("an excerpt longer than the box", async (page) => {
    await insert(page, { text: "gradient ".repeat(220).trim() });
    await page.waitForFunction((selector) => document.querySelector(selector).value.startsWith("Explain this excerpt"), { timeout: 2_000 }, field);
    const long = await boxText(page);
    assert.ok(long.length <= 1_800 && long.length > 1_780 && long.endsWith('gradient gradient…"'), `a long excerpt was cut without a word: ${long.length} characters, ${long.slice(-30)}`);
    assert.deepEqual(await engine(page, (audit) => audit.notifications.at(-1)), ["The excerpt was too long for the question box, so its end was left out.", "warning"]);
  });

  // A mode comes back once the learner has chosen it; the one a visit starts
  // in is nobody's choice.
  await scenario("the chosen mode", async (page) => {
    const kept = () => page.evaluate(() => JSON.parse(sessionStorage.getItem("lumen.ai.lite-draft.v1")).modeId);
    await type(page, "What is a gradient?");
    assert.equal(await kept(), "", "a mode nobody chose was stored");
    for (const [mode, id] of [["Quiz", "quiz"], ["Explain", "explain"]]) {
      await chooseMode(page, mode);
      await page.reload({ waitUntil: "networkidle2", timeout: 45_000 });
      await page.waitForSelector(field, { timeout: 15_000 });
      assert.deepEqual([await activeMode(page), await kept()], [mode, id], `${mode} was gone after a reload`);
    }
  }, { url: `${fixtureUrl}/__phone-ai-audit?shell&loaded` });

  // Anything else that fails can be tried again as it is, by keyboard too: the
  // focus stays with what the learner can press next.
  await scenario("a search tried again", async (page) => {
    const FAILED = "The search stopped because of a problem in Lumen. Try again.";
    const action = ".phone-tutor__request-state button";
    // Presses Retry, holds the search and says where the focus is meanwhile.
    const again = async (prepare) => {
      await engine(page, prepare);
      await page.focus(action);
      await page.keyboard.press("Enter");
      await page.waitForSelector(".phone-tutor__working");
      await focusIsOn(page, "Cancel", "Retry lost the focus while it searched");
      await engine(page, (audit) => audit.releaseRetrieval());
    };
    const fail = async (question) => {
      await engine(page, (audit) => { audit.breakNextRetrieval = true; });
      await ask(page, question);
      await waitForWords(page, FAILED);
      assert.equal((await state(page)).button, "Retry");
    };
    await fail("What is a gradient?");
    await again((audit) => { audit.holdNextRetrieval = true; audit.breakNextRetrieval = true; });
    await waitForWords(page, FAILED);
    await focusIsOn(page, "Retry", "the focus was lost when the search failed again");
    await again(`(audit) => { audit.holdNextRetrieval = true; audit.found = ${JSON.stringify(NOTHING_FOUND)}; }`);
    await waitForWords(page, "No passage matches. Try other words, or search the library.");
    await focusIsOn(page, "Search the library", "the focus was lost when nothing matched");
    await fail("What is a slope?");
    await again(`(audit) => { audit.holdNextRetrieval = true; audit.found = ${JSON.stringify(FOUND)}; }`);
    await landed(page);
    await still(page);
    assert.equal(await page.evaluate((selector) => document.activeElement === document.querySelector(selector), turn), true, "the passages of a second try did not take the focus");
    assert.deepEqual(await page.$$eval(".phone-tutor__message.is-user .phone-tutor__user-text", (nodes) => nodes.map((node) => node.textContent)), ["What is a slope?"], "unanswered questions stayed in the conversation");
    assert.equal(await engine(page, (audit) => audit.modelLoads), 0, "a retried search loaded the model");
  });

  // Passages arrive while the learner already writes the next question: the
  // focus and the page stay, and the page says that they are there.
  await scenario("passages while writing", async (page) => {
    const hold = async (question, meanwhile) => {
      await engine(page, (audit) => { audit.holdNextRetrieval = true; });
      await ask(page, question);
      await page.waitForSelector(".phone-tutor__working");
      await page.focus(field);
      if (meanwhile) await type(page, meanwhile);
      await still(page);
      const place = await page.evaluate(() => scrollY);
      await engine(page, (audit) => audit.releaseRetrieval());
      return place;
    };
    const said = () => page.$$eval(".phone-tutor__conversation .visually-hidden[role=status]", (nodes) => nodes.map((node) => node.textContent).join(""));
    const place = await hold("What is backpropagation?", "And what is a gradient?");
    await landed(page);
    await still(page);
    const after = await page.evaluate((selector) => ({ writing: document.activeElement === document.querySelector(selector), text: document.querySelector(selector).value, place: scrollY, pill: document.querySelector(".phone-tutor__jump")?.textContent.trim() }), field);
    assert.deepEqual([after.writing, after.text, after.pill], [true, "And what is a gradient?", "Passages found"], "passages took the box from somebody writing, or nothing says they are there");
    assert.ok(Math.abs(after.place - place) <= 2, `the page moved under somebody writing: ${place} to ${after.place}`);
    assert.equal(await said(), "Passages found", "a screen reader does not hear that the passages are there");
    await page.click(".phone-tutor__jump");
    await still(page);
    const jumped = await page.evaluate((selector) => ({ focused: document.activeElement === document.querySelector(selector), below: Math.round(document.querySelector(selector).getBoundingClientRect().top - document.querySelector(".app-topbar").getBoundingClientRect().bottom), room: Math.round(document.documentElement.scrollHeight - innerHeight - scrollY) }), turn);
    assert.ok(jumped.focused && jumped.below >= 0 && (jumped.below <= 20 || jumped.room <= 1), `“Passages found” did not lead to the passages: ${JSON.stringify(jumped)}`);
    // The box with the question that was sent: nobody writes, so they take the focus.
    await hold("What is a gradient?");
    await page.waitForFunction((selector) => document.querySelectorAll(selector).length === 2 && document.activeElement === document.querySelectorAll(selector)[1], { timeout: 5_000 }, turn).catch(() => assert.fail("passages did not take the focus from a box with the question that was sent"));
    assert.equal(await said(), "", "the passages are named twice");
  });

  // The page draws itself again with every key and every notice; an open
  // passage stays the same elements.
  await scenario("an open passage stays as it is", async (page) => {
    await ask(page, "What is backpropagation?");
    await landed(page);
    await still(page);
    await page.evaluate((selector) => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } });
      window.lumenCopy = document.querySelector(`${selector} .code-copy`);
      window.lumenCopy.focus();
    }, turn);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.lumenCopy.textContent === "Copied", { timeout: 1_400 }).catch(() => assert.fail("Copy did not say “Copied”"));
    const copy = () => page.evaluate(() => [window.lumenCopy.isConnected, document.activeElement === window.lumenCopy]);
    assert.deepEqual(await copy(), [true, true], "the notice replaced the button that was pressed");
    assert.deepEqual(await engine(page, (audit) => audit.notifications.map(([message]) => message)), ["Code copied to the clipboard."]);
    await type(page, "And what is a gradient?");
    assert.deepEqual(await copy(), [true, true], "typing drew the open passage anew");
  });

  // Two presses in the same moment.
  await scenario("two quick presses", async (page) => {
    await engine(page, (audit) => { audit.holdNextRetrieval = true; });
    await type(page, "What is backpropagation?");
    await page.$eval(button, (node) => { node.click(); node.click(); });
    await engine(page, (audit) => audit.releaseRetrieval());
    await landed(page);
    assert.equal(await engine(page, (audit) => audit.passageSearches.length), 1, "two quick presses searched twice");
    assert.equal(await page.$$eval(turn, (nodes) => nodes.length), 1);
  });

  // While the model downloads, a question still finds passages, and ending a
  // search never ends the download. The model later hears nothing of it.
  await scenario("during a download", async (page) => {
    await openDownloadOffer(page);
    await page.click(".phone-local-ai-consent input");
    await engine(page, (audit) => { audit.holdNextLoad = true; });
    await page.click(".phone-local-ai-actions .button.primary");
    await page.waitForSelector(".phone-local-ai-progress");
    await ask(page, "What is backpropagation?");
    await landed(page);
    const opens = "Opening a lesson stops the download.";
    assert.ok((await page.$eval(turn, (node) => node.textContent)).includes(opens), "nothing says that opening a lesson stops the download");
    await engine(page, (audit) => { audit.holdNextRetrieval = true; });
    await ask(page, "What is a gradient?");
    await clickByText(page, ".phone-tutor__working button", "Cancel");
    await page.focus(field);
    await page.keyboard.press("Escape");
    await engine(page, (audit) => { audit.releaseRetrieval(); });
    await engine(page, `(audit) => { audit.found = ${JSON.stringify(NOT_READABLE)}; }`);
    await ask(page, "What is a slope?");
    await waitForWords(page, `${LOAD_FAILED} Reloading stops the download and clears this conversation.`);
    assert.equal(await engine(page, (audit) => audit.cancelCalls), 0, "ending a search reached the model's download");
    await engine(page, (audit) => audit.releaseLoad());
    await page.waitForFunction(() => document.querySelector(".phone-local-ai-badge")?.textContent.includes("Loaded"), { timeout: 10_000 });
    await page.waitForFunction((words) => !document.querySelector(".phone-tutor__message.is-passages").textContent.includes(words), { timeout: 5_000 }, opens);
    assert.equal(await page.$eval(button, (node) => node.textContent.trim()), "Explain");
    await ask(page, "What is a gradient?");
    await page.waitForFunction(() => document.querySelectorAll(".phone-tutor__message.is-assistant:not(.is-streaming)").length === 2, { timeout: 10_000 });
    const { payload } = await engine(page, (audit) => audit.prepareCalls.at(-1));
    assert.deepEqual(payload.history.map(({ content }) => content.split("\n")[0]), ["Question 1: why does gradient descent step against the gradient?", "## Answer 1"], "the passages, or their question, reached the model as conversation");
    assert.doesNotMatch(JSON.stringify(payload), /backpropagation/i);
  }, { url: `${fixtureUrl}/__phone-ai-audit?shell&history=1` });

  // A model already on this device is only loaded: nothing downloads that a
  // lesson or a reload could stop.
  await scenario("while a model on this device loads", async (page) => {
    await engine(page, (audit) => { audit.holdNextLoad = true; });
    await page.click(".phone-local-ai-actions .button.primary");
    await page.waitForSelector(".phone-local-ai-progress");
    await ask(page, "What is backpropagation?");
    await landed(page);
    await engine(page, `(audit) => { audit.found = ${JSON.stringify(NOT_READABLE)}; }`);
    await ask(page, "What is a slope?");
    await waitForWords(page, `${LOAD_FAILED} Reloading clears this conversation.`);
    assert.doesNotMatch(await page.$eval(".phone-tutor__conversation", (node) => node.textContent), /stops the download/, "a model on this device is called a download");
  }, { url: `${fixtureUrl}/__phone-ai-audit?shell&cached` });

  // With a model the button names what it does.
  await scenario("the button with a model", async (page) => {
    const labels = [];
    for (const mode of ["Explain", "Socratic", "Quiz", "Flashcards", "Interview", "Summarize", "Study plan"]) {
      await chooseMode(page, mode);
      labels.push(await page.$eval(button, (node) => node.textContent.trim()));
    }
    assert.deepEqual(labels, ["Explain", "Start Socratic", "Make a quiz", "Make flashcards", "Start interview", "Summarize", "Make a study plan"]);
    assert.equal(await page.$eval(".phone-tutor__welcome p", (node) => node.textContent), "Ask a short question or choose a study mode.");
  }, { url: `${fixtureUrl}/__phone-ai-audit?shell&loaded` });

  // The device panel: the licence line in every state, the download behind
  // one line on a phone, and what stays when the phone is turned.
  const LICENCE = "Built with Llama · Llama 3.2 1B Instruct · 4-bit";
  const STAY = "Stay on this page until the download has finished.";
  const panel = (page) => page.evaluate((stay) => {
    const node = document.querySelector(".phone-local-ai");
    const offer = node.querySelector(".phone-local-ai-offer");
    const seen = (item) => Boolean(item?.checkVisibility() && item.getBoundingClientRect().height > 0);
    const small = node.querySelector(".phone-local-ai-heading small");
    const box = document.querySelector(".phone-tutor__composer").getBoundingClientRect();
    const topbar = document.querySelector(".app-topbar").getBoundingClientRect().bottom;
    const inFull = (selector) => { const rect = document.querySelector(selector)?.getBoundingClientRect(); return Boolean(rect) && rect.top >= topbar && rect.bottom <= box.top; };
    return {
      badge: node.querySelector(".phone-local-ai-badge").textContent.trim(),
      small: seen(small) ? small.textContent.trim() : null,
      offer: offer && [offer.querySelector("summary").textContent.trim(), offer.open],
      approval: seen(node.querySelector(".phone-local-ai-consent")),
      buttons: [...node.querySelectorAll("button")].filter(seen).map((item) => item.textContent.trim()),
      stay: [...node.querySelectorAll("p, small")].some((item) => seen(item) && item.textContent.trim() === stay),
      alerts: node.querySelectorAll("[role=alert]").length,
      welcome: inFull(".phone-tutor__welcome h3") && inFull(".phone-tutor__welcome p"),
      heading: document.querySelector(".phone-tutor__identity").textContent.trim(),
      focus: document.activeElement === document.body ? "" : document.activeElement.textContent.trim().slice(0, 40),
    };
  }, STAY);
  const OFFER = "Want written answers, quizzes or flashcards? Load a small model (about 710 MB)";
  await scenario("the download offer on a phone", async (page) => {
    await page.$eval(".phone-local-ai", (node) => { node.lumenSame = true; });
    const first = await panel(page);
    assert.deepEqual(first, { badge: "Available", small: LICENCE, offer: [OFFER, false], approval: false, buttons: [], stay: false, alerts: 0, welcome: true, heading: "Lumen On-device Lite", focus: "" }, "the first visit on a phone");
    assert.match(await page.$eval(".phone-tutor__disclosure", (node) => node.textContent), /Safari WebGPU, experimental.*Llama 3\.2 license/s);
    await page.click(".phone-local-ai-offer > summary");
    await page.click(".phone-local-ai-consent input");
    const open = await panel(page);
    assert.deepEqual([open.approval, open.stay, open.buttons], [true, true, ["Download & load (~710 MB)"]], "the opened offer");
    // Turned on its side and back, the page keeps what the learner opened.
    await page.setViewport({ width: 844, height: 390, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    await still(page);
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    await still(page);
    assert.equal((await panel(page)).approval, true, "turning the phone closed the offer");
    // The button leaves with the offer; the focus goes to what replaced it.
    await engine(page, (audit) => { audit.holdNextLoad = true; });
    await page.focus(".phone-local-ai-actions .button.primary");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".phone-local-ai-progress");
    const loading = await panel(page);
    assert.deepEqual({ offer: loading.offer, stay: loading.stay, small: loading.small, buttons: loading.buttons, focus: loading.focus }, { offer: null, stay: true, small: LICENCE, buttons: ["Cancel"], focus: "Cancel" }, "while it downloads");
    await page.keyboard.press("Enter");
    await engine(page, (audit) => audit.releaseLoad());
    await page.waitForFunction(() => document.activeElement?.textContent.includes("Download & load"), { timeout: 5_000 }).catch(async () => assert.fail(`after Cancel the focus was lost: ${JSON.stringify(await panel(page))}`));
    assert.deepEqual((await panel(page)).offer, [OFFER, true], "Cancel closed the offer");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector(".phone-local-ai-badge")?.textContent.includes("Loaded"), { timeout: 10_000 });
    const loaded = await panel(page);
    assert.deepEqual([loaded.small, loaded.offer, loaded.stay], [LICENCE, null, false], "with the model loaded");
    assert.equal(await page.$eval(".phone-local-ai", (node) => node.lumenSame === true), true, "the panel was drawn anew, which would cancel a download");
  });
  // Mode and grounding shape a model's answer, so they come with the model.
  await scenario("the download offer on a wide screen", async (page) => {
    const modeAndGrounding = () => page.$$eval(".phone-tutor__mode-tabs, .phone-tutor__mode-description, .phone-tutor__sources", (nodes) => nodes.map((node) => node.checkVisibility()));
    const { offer, approval, stay, buttons, small } = await panel(page);
    assert.deepEqual({ offer, approval, stay, buttons, small }, { offer: [OFFER, false], approval: false, stay: false, buttons: [], small: LICENCE });
    assert.deepEqual(await modeAndGrounding(), [false, false, false], "without a model the page shows Mode or Grounding");
    const [conversation, box] = await page.$$eval(".phone-tutor__conversation, .phone-tutor__composer", (nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().width)));
    assert.equal(conversation, box, "Grounding left its room empty");
    await openDownloadOffer(page);
    await page.click(".phone-local-ai-consent input");
    const open = await panel(page);
    assert.deepEqual([open.approval, open.stay, open.buttons], [true, true, ["Download & load (~710 MB)"]], "the opened offer");
    await page.click(".phone-local-ai-actions .button.primary");
    await page.waitForFunction(() => document.querySelector(".phone-local-ai-badge")?.textContent.includes("Loaded"), { timeout: 10_000 });
    assert.deepEqual(await modeAndGrounding(), [true, true, true], "with a model Mode or Grounding is missing");
  }, { viewport: { width: 1440, height: 900 } });
  await scenario("a model already on this device", async (page) => {
    const { offer, stay, buttons, small } = await panel(page);
    assert.deepEqual({ offer, stay, buttons, small }, { offer: null, stay: false, buttons: ["Load model"], small: LICENCE });
  }, { url: `${fixtureUrl}/__phone-ai-audit?shell&cached` });

  // A browser that can't run the model: nothing is broken there, and a
  // question finds passages as anywhere else.
  const CANNOT = "This browser can't run the small model, so there are no written answers here. Finding passages in your lessons works.";
  for (const [width, height] of [[390, 844], [1440, 900]]) {
    await scenario(`a browser that can't run the model, ${width} px`, async (page) => {
      const welcome = () => page.$eval(".phone-tutor__welcome p", (node) => node.textContent);
      const checking = await panel(page);
      assert.deepEqual([checking.badge, checking.offer, checking.buttons, await page.$(".phone-local-ai-note")], ["Checking", null, [], null], "the panel said something before the check was over");
      assert.equal(await welcome(), "Ask a question and Lumen shows the passages in your lessons that match.", "the welcome offered a written answer before the check was over");
      await engine(page, (audit) => audit.releaseInspect());
      await page.waitForSelector(".phone-local-ai-note", { timeout: 5_000 });
      const shown = await panel(page);
      assert.deepEqual(shown, { badge: "Not in this browser", small: LICENCE, offer: null, approval: false, buttons: [], stay: false, alerts: 0, welcome: true, heading: "Lumen On-device Lite", focus: "" });
      assert.deepEqual(await page.$eval(".phone-local-ai-note", (node) => [node.querySelector("p").textContent, node.querySelector("details").open, node.querySelector("summary").textContent.trim(), [...node.querySelectorAll("li")].map((item) => item.textContent)]), [CANNOT, false, "Why not?", ["WebGPU is unavailable in this browser."]]);
      assert.equal(await welcome(), "Ask a question and Lumen shows the passages in your lessons that match.");
      assert.doesNotMatch(await page.$eval(".phone-tutor", (node) => node.innerText), /Want written answers|load (?:a|the) small model/i);
      const chevron = () => page.$eval(".phone-local-ai-note summary > svg", (node) => getComputedStyle(node).transform).catch(() => "no chevron");
      assert.equal(await chevron(), "none", "nothing shows that “Why not?” opens");
      await page.$eval(".phone-local-ai-note summary", (node) => node.click());
      await settled(page, "the reasons");
      assert.equal(await chevron(), "matrix(0, 1, -1, 0, 0, 0)", "the chevron of “Why not?” does not turn as the offer's does");
      await page.evaluate(axeSource);
      for (const theme of ["paper", "dark"]) {
        await page.evaluate((name) => { document.documentElement.dataset.theme = name; }, theme);
        await settled(page, `the ${theme} theme switch`);
        assert.deepEqual(await page.evaluate(async () => (await window.axe.run(document.querySelector(".phone-tutor"))).violations.map((item) => `${item.id}: ${item.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(", ")}`)), [], `axe found problems, ${theme}`);
      }
      await ask(page, "What is backpropagation?");
      await landed(page);
      assert.equal(await engine(page, (audit) => audit.modelLoads), 0);
    }, { url: `${fixtureUrl}/__phone-ai-audit?shell&unsupported&checking`, viewport: { width, height }, checking: true });
  }

  await scenario("finding nothing is no success", async (page) => {
    await ask(page, "zzqxv");
    await waitForWords(page, "No passage matches. Try other words, or search the library.");
    const [note, nothing] = await page.$$eval(".phone-local-ai-note, .phone-tutor__request-state", (nodes) => nodes.map((node) => getComputedStyle(node).backgroundColor));
    assert.equal(nothing, note, "“No passage matches” does not look like a plain note");
  }, { url: `${fixtureUrl}/__phone-ai-audit?shell&unsupported`, found: NOTHING_FOUND });

  await scenario("the welcome waits for the check", async (page) => {
    const welcome = () => page.$eval(".phone-tutor__welcome p", (node) => node.textContent);
    assert.doesNotMatch(await welcome(), /written answer/, "the welcome offered a written answer before the check was over");
    await engine(page, (audit) => audit.releaseInspect());
    await page.waitForFunction(() => document.querySelector(".phone-tutor__welcome p").textContent.endsWith("For a written answer, load the small model."), { timeout: 5_000 }).catch(async () => assert.fail(`after the check the welcome said “${await welcome()}”`));
  }, { url: `${fixtureUrl}/__phone-ai-audit?shell&checking`, checking: true });

  // What is missing, named by the app's own check; of several, the first.
  const NO_MEMORY = ["Not on this device", "This device has too little memory for the small model, so there are no written answers here. Finding passages in your lessons works."];
  const NO_SPACE = ["Needs space", "This browser has too little free storage for the small model. Free about 1.2 GB and reload to get written answers. Finding passages in your lessons works."];
  for (const [short, [badge, words], reasons] of [
    ["browser", ["Not in this browser", CANNOT], 1],
    ["memory", NO_MEMORY, 1],
    ["storage", NO_SPACE, 1],
    ["memory,storage", NO_MEMORY, 2],
  ]) {
    await scenario(`short of ${short}`, async (page) => {
      await page.waitForSelector(".phone-local-ai-note", { timeout: 5_000 });
      const shown = await panel(page);
      assert.deepEqual([shown.badge, shown.offer, shown.buttons, shown.alerts], [badge, null, [], 0]);
      assert.deepEqual(await page.$eval(".phone-local-ai-note", (node) => [node.querySelector("p").textContent, node.querySelector("summary").textContent.trim(), node.querySelectorAll("li").length]), [words, "Why not?", reasons]);
      await ask(page, "What is backpropagation?");
      await landed(page);
    }, { url: `${fixtureUrl}/__phone-ai-audit?shell&short=${short}` });
  }

  // Sizes, in the first visit, the result and nothing found.
  const measure = (page) => page.evaluate(([box, send, passages]) => {
    const shown = (node) => node.checkVisibility() && node.getBoundingClientRect().width > 0;
    const textField = document.querySelector(box);
    const fieldStyle = getComputedStyle(textField);
    const canvas = document.createElement("canvas").getContext("2d");
    canvas.font = `${fieldStyle.fontStyle} ${fieldStyle.fontWeight} ${fieldStyle.fontSize} ${fieldStyle.fontFamily}`;
    const label = document.querySelector(`${send} .phone-tutor__send-label`).getBoundingClientRect();
    const area = [...document.querySelectorAll(`${passages}, .phone-tutor__request-state, .phone-tutor__composer, .phone-tutor__welcome`)];
    const controls = area.flatMap((node) => [...node.querySelectorAll("button, summary, a, textarea")]).filter((node) => shown(node) && !(node.tagName === "A" && node.closest(".markdown-body")));
    const words = area.flatMap((node) => [...node.querySelectorAll("*")]).filter((node) => shown(node) && !node.closest("math, .katex, svg, sub, sup, .phone-tutor__composer-meta") && [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim()));
    return {
      sideways: document.documentElement.scrollWidth > innerWidth + 1,
      placeholder: Math.round(canvas.measureText(textField.placeholder).width),
      room: Math.floor(textField.clientWidth - parseFloat(fieldStyle.paddingLeft) - parseFloat(fieldStyle.paddingRight)),
      label: [Math.round(label.width), Math.round(label.height)],
      composer: Math.round(document.querySelector(".phone-tutor__composer").getBoundingClientRect().height),
      sameRow: Math.abs(document.querySelector(send).getBoundingClientRect().bottom - document.querySelector(".phone-tutor__options").getBoundingClientRect().bottom) <= 2,
      small: controls.filter((node) => node.getBoundingClientRect().height < 43.9 || node.getBoundingClientRect().width < 43.9).map((node) => `${node.textContent.trim().slice(0, 24) || node.tagName} ${Math.round(node.getBoundingClientRect().width)}x${Math.round(node.getBoundingClientRect().height)}`),
      tiny: [...new Set(words.filter((node) => parseFloat(getComputedStyle(node).fontSize) < 11.99).map((node) => `${node.className || node.tagName} ${getComputedStyle(node).fontSize}`))],
      clipped: area.flatMap((node) => [...node.querySelectorAll("summary, button, p")]).filter((node) => shown(node) && node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX === "visible").map((node) => node.textContent.trim().slice(0, 30)),
    };
  }, [field, button, turn]);
  for (const [width, height, largeText] of [[320, 568], [390, 844], [1440, 900], [320, 568, true]]) {
    const name = `${width} px${largeText ? " at 200% text" : ""}`;
    await scenario(name, async (page) => {
      const check = async (what) => {
        await still(page);
        const size = await measure(page);
        assert.deepEqual({ sideways: size.sideways, small: size.small, tiny: size.tiny, clipped: size.clipped }, { sideways: false, small: [], tiny: [], clipped: [] }, `${what}: something is too small, cut or wider than the page`);
        assert.ok(size.label[0] > 60 && size.label[1] >= 14, `${what}: the button's words are hidden: ${JSON.stringify(size)}`);
        if (largeText) return;
        assert.ok(size.placeholder <= size.room, `${what}: the example question does not fit its field: ${JSON.stringify(size)}`);
        if (width < 720) assert.ok(size.sameRow && size.composer <= 124, `${what}: the button is not in the row with Options, or the box is over 124 px: ${JSON.stringify(size)}`);
      };
      await check("first visit");
      await ask(page, "What is backpropagation?");
      await landed(page);
      await page.$$eval(`${turn} details:not([open]) summary`, (nodes) => nodes.forEach((node) => node.click()));
      await page.waitForFunction((selector) => document.querySelectorAll(`${selector} details .markdown-body`).length === 4, { timeout: 5_000 }, turn);
      await check("the passages");
      await engine(page, `(audit) => { audit.found = ${JSON.stringify(NOTHING_FOUND)}; }`);
      await ask(page, "zzqxv");
      await waitForWords(page, "No passage matches. Try other words, or search the library.");
      await check("nothing found");
    }, { viewport: { width, height }, largeText: Boolean(largeText) });
  }

  for (const theme of ["paper", "dark", "contrast"]) {
    await scenario(`axe, ${theme}`, async (page) => {
      await ask(page, "What is backpropagation?");
      await landed(page);
      await page.$$eval(`${turn} details:not([open]) summary`, (nodes) => nodes.forEach((node) => node.click()));
      await page.waitForFunction((selector) => document.querySelectorAll(`${selector} details .markdown-body`).length === 4, { timeout: 5_000 }, turn);
      await engine(page, `(audit) => { audit.found = ${JSON.stringify(NOTHING_FOUND)}; }`);
      await ask(page, "zzqxv");
      await waitForWords(page, "No passage matches. Try other words, or search the library.");
      await settled(page, "the passages and the message under them");
      await page.evaluate(axeSource);
      const problems = await page.evaluate(async () => (await window.axe.run(document.querySelector(".phone-tutor"))).violations.map((item) => `${item.id}: ${item.nodes.map((node) => node.target.join(" ")).slice(0, 3).join(", ")}`));
      assert.deepEqual(problems, [], "axe found problems in the passages");
    }, { theme });
  }

  // The app itself, with its own lessons.
  const realApp = { url: `${appUrl}#/ai`, found: null };
  // The first screen, without a scroll: what the tutor is for, and on a wide
  // screen the whole question box with its buttons.
  for (const [width, height] of [[1440, 900], [1280, 720], [390, 844]]) {
    for (const gpu of [true, false]) {
      await scenario(`the first screen, ${width}x${height}, ${gpu ? "with" : "without"} WebGPU`, async (page) => {
        await still(page);
        assert.equal(await page.$eval(".phone-local-ai-badge", (node) => node.textContent.trim()), gpu ? "Available" : "Not in this browser");
        const cut = await page.evaluate((wide) => {
          const top = document.querySelector(".app-topbar").getBoundingClientRect().bottom;
          const box = document.querySelector(".phone-tutor__composer").getBoundingClientRect();
          const nav = document.querySelector(".bottom-nav");
          const end = nav?.checkVisibility() ? nav.getBoundingClientRect().top : innerHeight;
          const outside = (selector, bottom) => {
            const rect = document.querySelector(selector).getBoundingClientRect();
            return rect.height > 0 && rect.top >= top && rect.bottom <= bottom ? [] : [`${selector} ${Math.round(rect.top)} to ${Math.round(rect.bottom)} of ${Math.round(bottom)}`];
          };
          return [
            ...[".phone-tutor__welcome h3", ".phone-tutor__welcome p"].flatMap((selector) => outside(selector, box.top)),
            ...[".phone-tutor__composer textarea", ".phone-tutor__send", ...(wide ? [".phone-tutor__options", ".phone-tutor__composer"] : [])].flatMap((selector) => outside(selector, end)),
            ...(scrollY ? [`scrolled by ${scrollY}`] : []),
          ];
        }, width >= 981);
        assert.deepEqual(cut, [], "the first screen cuts something off");
      }, { ...realApp, viewport: { width, height }, gpu });
    }
  }

  // Ask AI in a lesson, twice: one excerpt nobody edited makes way for the
  // next, however the learner came back; words typed below it stay.
  await scenario("Ask AI again", async (page) => {
    const askAbout = async (which) => {
      await page.evaluate(() => { location.hash = "#/read/notes%2Fpart-05-supervised-learning%2F01-linear-regression.md"; });
      await page.waitForSelector(".markdown-body p", { timeout: 15_000 });
      const text = await page.$eval(".markdown-body", (article, index) => {
        const paragraph = [...article.querySelectorAll("p")].filter((node) => node.innerText.trim().length > 80 && node.innerText.trim().length < 400 && !node.querySelector("math"))[index];
        const range = document.createRange();
        range.selectNodeContents(paragraph);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        return paragraph.textContent.replace(/\s+/g, " ").trim().slice(0, 40);
      }, which);
      await page.waitForFunction(() => [...document.querySelectorAll(".document-tools button")].some((node) => node.classList.contains("selection-ready") && node.textContent.includes("Ask AI")), { timeout: 5_000 });
      await clickByText(page, ".document-tools button", "Ask AI");
      await page.waitForSelector(field, { timeout: 15_000 });
      await page.waitForFunction((selector, start) => document.querySelector(selector).value.includes(start), { timeout: 5_000 }, field, text).catch(() => assert.fail("an excerpt did not reach the question box"));
      return text;
    };
    const excerpts = async () => (await boxText(page)).match(/Explain this excerpt/g).length;
    const first = await askAbout(0);
    await askAbout(1);
    assert.deepEqual([await excerpts(), (await boxText(page)).includes(first)], [1, false], "two excerpts nobody edited piled up");
    const edited = `${await boxText(page)}\n\nWhy is that so?`;
    await type(page, edited);
    await askAbout(2);
    assert.equal(await excerpts(), 2);
    assert.ok((await boxText(page)).startsWith(`${edited}\n\nExplain this excerpt`), "an excerpt replaced or cut the learner's own words");
  }, realApp);

  await scenario("the app's own lessons", async (page, sent) => {
    const before = sent.length;
    await ask(page, "What is backpropagation?");
    await landed(page);
    await still(page);
    const outside = sent.slice(before).filter((url) => new URL(url).origin !== new URL(appUrl).origin || new URL(url).pathname.startsWith("/api/"));
    assert.deepEqual(outside, [], "finding passages sent something");
    const shown = await page.evaluate((selector) => {
      const node = document.querySelector(selector);
      return { lines: [...node.querySelectorAll(":scope > details > summary")].map((item) => item.textContent), html: node.innerHTML, text: node.innerText };
    }, turn);
    assert.ok(shown.lines.length >= 2 && shown.lines.length <= 4 && /backprop/i.test(shown.lines[0]), `the first passage is not about the question: ${JSON.stringify(shown.lines)}`);
    assert.doesNotMatch(shown.text, /##|<sub>|<math/, "a passage shows its markup");
    // Some passage has indices: they are drawn, not spelled out. A lesson's own
    // folded answer isn't a passage: it stays closed until it is pressed.
    await page.$$eval(`${turn} > details:not([open]) > summary`, (nodes) => nodes.forEach((node) => node.click()));
    await page.waitForFunction((selector) => document.querySelectorAll(`${selector} > details:not([open])`).length === 0, { timeout: 5_000 }, turn);
    const folded = await page.evaluate((selector) => {
      const answer = document.querySelector(`${selector} .markdown-body details`);
      if (!answer) return null;
      const before = answer.open;
      answer.querySelector("summary").click();
      return { before, after: answer.open, passage: answer.closest(".phone-tutor__passage").open };
    }, turn);
    assert.deepEqual(folded, { before: false, after: true, passage: true }, "the folded answer in a passage does not open by itself");
    await still(page);
    assert.equal(await page.$eval(`${turn} .markdown-body details`, (node) => node.open && node.closest(".phone-tutor__passage").open), true, "the answer or its passage closed again");
    assert.ok(await page.$$eval(`${turn} .markdown-body sub, ${turn} .markdown-body math`, (nodes) => nodes.length) > 0, "no passage shows a real index or formula");
    const first = await page.$eval(`${turn} details summary strong`, (node) => node.textContent.trim());
    await page.$eval(`${turn} details button:last-of-type`, (node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
    await clickByText(page, `${turn} details:first-of-type button`, "Open lesson");
    await page.waitForFunction(() => location.hash.startsWith("#/read/"), { timeout: 10_000 });
    await page.waitForFunction((heading) => [...document.querySelectorAll(".markdown-body :is(h1, h2, h3, h4)")].some((node) => {
      const top = node.getBoundingClientRect().top;
      return node.textContent.trim() === heading && top >= 0 && top < innerHeight * 0.6;
    }), { timeout: 15_000 }, first).catch(() => assert.fail(`Open lesson did not lead to “${first}”`));
    await page.goBack();
    await landed(page);
    assert.match(await page.$eval(".phone-tutor__message.is-user", (node) => node.textContent), /What is backpropagation\?/, "the question was gone after coming back");
    assert.equal(await page.$eval(field, (node) => node.value), "");

    // Questions that name nothing, a very long one, and other languages.
    for (const question of ["?!…", "what is it of the", "backpropagation ".repeat(113).slice(0, 1_800), "बैकप्रोपेगेशन क्या है?", "逆伝播とは何ですか"]) {
      const turns = await page.$$eval(turn, (nodes) => nodes.length);
      await ask(page, question);
      await page.waitForFunction((selector, count) => document.querySelectorAll(selector).length > count || document.querySelector(".phone-tutor__request-state"), { timeout: 15_000 }, turn, turns);
      const words = (await state(page))?.words;
      assert.ok(!words || words === "No passage matches. Try other words, or search the library.", `“${question.slice(0, 24)}” ended in “${words}”`);
    }
    // Search the library takes the question along.
    await ask(page, "zzqxv");
    await waitForWords(page, "No passage matches. Try other words, or search the library.");
    await clickByText(page, ".phone-tutor__request-state button", "Search the library");
    await page.waitForFunction(() => document.querySelector(".library-search input")?.value === "zzqxv" && document.activeElement === document.querySelector(".library-search input"), { timeout: 10_000 }).catch(() => assert.fail("Search the library did not open the library with the question"));
  }, realApp);

  // Without the search index these words, which no title has, find nothing,
  // and that is not the learner's fault. A reload brings it back.
  let connected = false;
  await scenario("the search index is out of reach", async (page) => {
    // Something else is typed before the search can answer: in the same moment.
    await type(page, "vanishing curvature");
    await page.evaluate(async ([send, box]) => {
      document.querySelector(send).click();
      await Promise.resolve();
      const node = document.querySelector(box);
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(node, "And what is a slope?");
      node.dispatchEvent(new Event("input", { bubbles: true }));
    }, [button, field]);
    await waitForWords(page, LOAD_FAILED);
    await pressReload(page, "vanishing curvature\n\nAnd what is a slope?");
    await ask(page, "vanishing curvature");
    await waitForWords(page, LOAD_FAILED);
    connected = true;
    await pressReload(page, "vanishing curvature");
    await page.click(button);
    await landed(page).catch(async () => assert.fail(`the question found nothing once the index was in reach: ${JSON.stringify(await state(page))}`));
    await page.waitForFunction((selector) => document.querySelector(selector).value === "", { timeout: 5_000 }, field);
  }, { ...realApp, blocked: (url) => !connected && /content-search|lumen-probe/.test(url) });

  // A question whose search is still running stays in the box when the learner
  // leaves the page, changes the engine or reloads.
  await scenario("leaving during a search", async (page) => {
    const question = "vanishing curvature";
    const engineOption = (id) => page.$eval(`[data-ai-engine-option="${id}"]`, (node) => node.click());
    const search = async () => {
      await page.click(button);
      await page.waitForSelector(".phone-tutor__working", { timeout: 5_000 });
    };
    const backWith = async (what) => {
      await page.waitForSelector(field, { timeout: 15_000 });
      assert.equal(await boxText(page), question, `${what}: the question was gone`);
      assert.equal(await page.$(".phone-tutor__message"), null, `${what}: the unanswered question stayed in the conversation`);
    };
    await type(page, question);
    await search();
    await page.evaluate(() => { location.hash = "#/home"; });
    await page.waitForSelector(".phone-tutor", { hidden: true, timeout: 10_000 });
    await page.evaluate(() => { location.hash = "#/ai"; });
    await backWith("another page and back");
    await search();
    // Until the Mac tutor's file has arrived, On-device Lite waits behind it with
    // its search; only then has the learner left it.
    await engineOption("mac-local");
    await page.waitForSelector(".ai-tutor", { timeout: 15_000 });
    await engineOption("phone-local");
    await backWith("the other engine and back");
    await search();
    await page.reload({ waitUntil: "domcontentloaded", timeout: 45_000 });
    await backWith("a reload");
    const kept = await page.evaluate(() => [Object.keys(localStorage).some((key) => (localStorage.getItem(key) || "").includes("vanishing curvature")), Object.keys(sessionStorage).filter((key) => sessionStorage.getItem(key).includes("vanishing curvature"))]);
    assert.deepEqual(kept, [false, ["lumen.ai.lite-draft.v1"]], "the unsent question is kept somewhere else than in this tab");
  }, { ...realApp, blocked: (url) => (/content-search/.test(url) ? "hold" : false) });
};

try {
  vite = await createServer({
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
    plugins: [{
      name: "phone-ai-audit-page",
      configureServer(server) {
        server.middlewares.use("/__phone-wasm-audit.js", (_request, response) => {
          response.statusCode = 200;
          response.setHeader("Content-Type", "text/javascript; charset=utf-8");
          response.end('WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0])).then(() => postMessage({ok:true}), (error) => postMessage({ok:false,message:error?.message || String(error)}));');
        });
        server.middlewares.use("/__phone-ai-audit", async (request, response, next) => {
          try {
            const source = '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Phone AI audit</title></head><body><div id="root"></div><script type="module" src="/scripts/phone_ai_ui_fixture.jsx"></script></body></html>';
            const html = await server.transformIndexHtml(request.originalUrl || "/__phone-ai-audit", source);
            response.statusCode = 200;
            response.setHeader("Content-Type", "text/html; charset=utf-8");
            response.end(html);
          } catch (error) { next(error); }
        });
      },
    }],
  });
  await vite.listen();
  const address = vite.httpServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    userDataDir: profileDirectory,
    args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check"],
  });

  const appUrl = process.env.LUMEN_URL ? process.env.LUMEN_URL.replace(/\/?$/, "/") : `${baseUrl}/`;
  if (process.env.LUMEN_PHONE_AI_UI_CASES !== "without-model") await auditLiteChatFit({ appUrl, fixtureUrl: baseUrl });
  if (process.env.LUMEN_PHONE_AI_UI_CASES === "chat-fit") {
    assert.deepEqual(runtimeErrors, [], `runtime errors: ${runtimeErrors.join(" | ")}`);
    console.log("Phone AI UI audit passed the On-device Lite chat window fit checks (LUMEN_PHONE_AI_UI_CASES=chat-fit).");
    throw liteChatFitOnly;
  }
  await auditWithoutModel({ appUrl, fixtureUrl: baseUrl });
  if (process.env.LUMEN_PHONE_AI_UI_CASES === "without-model") {
    assert.deepEqual(runtimeErrors, [], `runtime errors: ${runtimeErrors.join(" | ")}`);
    console.log("Phone AI UI audit passed the checks without a model (LUMEN_PHONE_AI_UI_CASES=without-model).");
    throw withoutModelOnly;
  }

  const page = await browser.newPage();
  await page.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().includes("Failed to load resource")) runtimeErrors.push(message.text());
  });

  const requests = [];
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/ai/config") {
      void request.respond({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: { code: "AUDIT_OFFLINE", message: "Mac tutor intentionally unavailable in phone UI audit." } }) });
      return;
    }
    void request.continue();
  });
  page.on("request", (request) => requests.push(request.url()));
  await page.goto(`${baseUrl}/#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector('[data-ai-engine-option="phone-local"]');
  const wasmCspResult = await page.evaluate(async () => {
    let mainThread;
    try {
      await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
      mainThread = { ok: true };
    } catch (error) {
      mainThread = { ok: false, message: error?.message || String(error) };
    }
    const worker = new Worker("/__phone-wasm-audit.js", { name: "phone-wasm-csp-audit" });
    const workerResult = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, message: "worker timed out" }), 5_000);
      worker.addEventListener("message", (event) => { clearTimeout(timer); resolve(event.data); }, { once: true });
      worker.addEventListener("error", (event) => { clearTimeout(timer); resolve({ ok: false, message: event.message }); }, { once: true });
    });
    worker.terminate();
    return { mainThread, worker: workerResult };
  });
  assert.equal(wasmCspResult.mainThread.ok, false, "the strict document CSP unexpectedly allowed main-thread WebAssembly compilation");
  assert.equal(wasmCspResult.worker.ok, true, `a same-origin dedicated worker could not compile WebAssembly required by WebLLM: ${wasmCspResult.worker.message || "unknown error"}`);
  const beforeSelection = requests.length;
  await page.click('[data-ai-engine-option="phone-local"]');
  await page.waitForSelector(".phone-local-ai", { timeout: 15_000 });
  const selectionRequests = requests.slice(beforeSelection);
  const remoteModelRequests = selectionRequests.filter((requestUrl) => {
    const url = new URL(requestUrl);
    return !["127.0.0.1", "localhost"].includes(url.hostname)
      || /huggingface|resolve\/main|ndarray-cache|params_shard|mlc-chat-config|tokenizer_model/i.test(requestUrl);
  });
  assert.deepEqual(remoteModelRequests, [], `selecting On-device Lite fetched model data: ${remoteModelRequests.join(", ")}`);

  const cacheActivation = await page.evaluate(async () => {
    const registrations = await navigator.serviceWorker.getRegistrations();
    await Promise.all(registrations.map((registration) => registration.unregister()));
    const unrelatedName = "webllm-audit-model-cache";
    const staleLumenName = "lumen-ai-notes-v9";
    await caches.delete(unrelatedName);
    await caches.delete(staleLumenName);
    const unrelated = await caches.open(unrelatedName);
    await unrelated.put("/audit-model-marker", new Response("keep"));
    const stale = await caches.open(staleLumenName);
    await stale.put("/audit-old-shell", new Response("retire"));
    const registration = await navigator.serviceWorker.register(`/service-worker.js?phone-ai-cache-audit=${Date.now()}`, { scope: "/" });
    const worker = registration.installing || registration.waiting || registration.active;
    if (worker?.state !== "activated") {
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Timed out waiting for service-worker activation")), 15_000);
        worker.addEventListener("statechange", () => {
          if (worker.state === "activated") { clearTimeout(timeout); resolve(); }
          if (worker.state === "redundant") { clearTimeout(timeout); reject(new Error("Audit service worker became redundant")); }
        });
      });
    }
    const keys = await caches.keys();
    const marker = await caches.match("/audit-model-marker");
    await registration.unregister();
    return { keys, marker: await marker?.text() };
  });
  assert.ok(cacheActivation.keys.includes("webllm-audit-model-cache"), "service-worker activation deleted an unrelated WebLLM-style cache");
  assert.equal(cacheActivation.marker, "keep", "service-worker activation corrupted the unrelated model-cache entry");
  assert.equal(cacheActivation.keys.includes("lumen-ai-notes-v9"), false, "service-worker activation did not retire its stale Lumen cache");

  await page.goto(`${baseUrl}/__phone-ai-audit`, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector(".phone-local-ai");

  const themeSurfaces = async () => page.evaluate(() => {
    const resolveColor = (variable) => {
      const probe = document.createElement("span");
      probe.style.backgroundColor = `var(${variable})`;
      document.body.append(probe);
      const value = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return value;
    };
    return {
      expected: {
        paper: resolveColor("--paper"),
        paper2: resolveColor("--paper-2"),
        tealSoft: resolveColor("--teal-soft"),
        goldSoft: resolveColor("--gold-soft"),
      },
      panel: getComputedStyle(document.querySelector(".phone-local-ai")).backgroundColor,
      fact: getComputedStyle(document.querySelector(".phone-local-ai-facts > div")).backgroundColor,
      icon: getComputedStyle(document.querySelector(".phone-local-ai-icon")).backgroundColor,
      badge: getComputedStyle(document.querySelector(".phone-local-ai-badge")).backgroundColor,
    };
  });
  const lightThemeSurfaces = await themeSurfaces();
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  // The assertions below compare the surfaces with the dark tokens; read
  // them once every transition the switch started has ended (#138).
  await settled(page, "the dark theme switch");
  const darkThemeSurfaces = await themeSurfaces();
  assert.equal(darkThemeSurfaces.panel, darkThemeSurfaces.expected.paper, "On-device settings panel ignored the dark-theme paper surface");
  assert.equal(darkThemeSurfaces.fact, darkThemeSurfaces.expected.paper2, "model facts ignored the dark-theme secondary surface");
  assert.equal(darkThemeSurfaces.icon, darkThemeSurfaces.expected.tealSoft, "On-device icon retained a light-only fill in dark mode");
  assert.equal(darkThemeSurfaces.badge, darkThemeSurfaces.expected.goldSoft, "Available badge retained a light-only fill in dark mode");
  assert.notEqual(darkThemeSurfaces.panel, lightThemeSurfaces.panel, "On-device settings panel did not react to a theme change");
  assert.notEqual(darkThemeSurfaces.fact, lightThemeSurfaces.fact, "model facts did not react to a theme change");
  await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });

  await openDownloadOffer(page);
  const downloadButton = await page.$(".phone-local-ai-actions .button.primary");
  assert.ok(downloadButton, "download button was not rendered");
  assert.equal(await downloadButton.evaluate((button) => button.disabled), true, "model download was enabled before explicit consent");
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.modelLoads), 0, "model loaded automatically on component mount");
  assert.match(await page.$eval(".phone-local-ai-consent", (node) => node.textContent), /remembered for this model in this browser/i, "one-time download consent scope was not explained");
  await page.click(".phone-local-ai-consent input");
  assert.equal(await downloadButton.evaluate((button) => button.disabled), false, "download consent did not unlock the explicit load action");
  await downloadButton.click();
  await page.waitForFunction(() => window.__PHONE_AI_AUDIT__.loaded === true);
  await page.waitForFunction(() => document.querySelector(".phone-local-ai-badge")?.textContent.includes("Loaded"));
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.modelLoads), 1, "explicit download/load action did not run exactly once");
  assert.equal(await page.$(".phone-local-ai-consent"), null, "remembered model-download consent was requested again after loading");

  const sendButtonSelector = ".phone-tutor__send";
  // An answered question leaves the box (#94 review), so a step that asks
  // the same question again puts it back first.
  const askAgain = (text) => page.$eval(".phone-tutor__composer textarea", (field, value) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, text);
  // The box starts empty with the mode's suggestion one tap away (#94), so
  // Send is not armed with a default question until it is used.
  assert.equal(await page.$eval(sendButtonSelector, (button) => button.disabled), true, "an empty question box armed Send");
  await useSuggestion(page);
  assert.equal(await page.$eval(sendButtonSelector, (button) => button.disabled), false, "loaded local model did not enable a valid prompt");
  // The fixture holds the answer after its first token until the streaming
  // state below has been read, instead of for 120 ms (#138).
  await page.evaluate(() => { window.__PHONE_AI_AUDIT__.holdNextStream = true; });
  await page.click(sendButtonSelector);
  // A model "##" heading renders as h4 below the per-message heading.
  await page.waitForSelector(".phone-tutor__message.is-streaming .phone-tutor__safe-response h4.ai-tutor__md-h2");
  await page.evaluate(() => {
    window.__PHONE_AI_AUDIT__.holdNextStream = false;
    window.__PHONE_AI_AUDIT__.releaseStream?.();
  });
  await page.waitForFunction(() => [...document.querySelectorAll(".phone-tutor__message.is-assistant")].some((node) => node.textContent.includes("negative loss gradient")));
  assert.ok(await page.$(".phone-tutor__message.is-assistant .katex-display"), "display LaTeX was not rendered through KaTeX");
  assert.ok(await page.$(".phone-tutor__message.is-assistant table"), "GFM table was not rendered");
  assert.ok(await page.$(".phone-tutor__message.is-assistant .code-shell .code-copy"), "fenced code did not expose a copy action");
  await page.waitForSelector('.phone-tutor__message.is-assistant .diagram-shell[data-diagram-status="rendered"] svg', { timeout: 15_000 });
  assert.equal(await page.$('.phone-tutor__message.is-streaming .diagram-shell[data-diagram-status="rendered"]'), null, "phone tutor ran Mermaid against an in-flight fenced block");
  assert.equal(await page.$('.phone-tutor__message.is-assistant .diagram-diagnostic'), null, "valid on-device tutor Mermaid displayed a failure diagnostic");
  const phoneDiagramRenderCount = await page.$eval(".phone-tutor__message.is-assistant .mermaid", (node) => Number(node.dataset.diagramRenderCount));
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await page.waitForFunction((before) => Number(document.querySelector(".phone-tutor__message.is-assistant .mermaid")?.dataset.diagramRenderCount) > before, { timeout: 15_000 }, phoneDiagramRenderCount);
  assert.match(await page.$eval(".phone-tutor__message.is-assistant .mermaid svg", (node) => node.textContent), /Parameter update/iu, "phone theme rerender lost the original Mermaid definition");
  assert.equal(await page.$('.phone-tutor__message.is-assistant .diagram-diagnostic'), null, "phone theme change corrupted a valid diagram");
  await page.evaluate(() => { document.documentElement.removeAttribute("data-theme"); });
  assert.ok(await page.$('.phone-tutor__message.is-assistant [data-ai-citation="S1"]'), "library citation was not rendered as a safe navigation control");
  await page.$eval('.phone-tutor__message.is-assistant [data-ai-citation="S1"]', (node) => node.click());
  assert.deepEqual(
    await page.evaluate(() => window.__PHONE_AI_AUDIT__.navigations.at(-1)),
    { documentId: "notes/audit-gradient-descent.md", anchor: "optimization" },
    "prose [S1] citation did not navigate to its exact source anchor",
  );
  assert.equal(await page.$eval(".phone-tutor__message.is-assistant .phone-tutor__safe-response p strong", (node) => node.textContent), "Gradient descent", "Markdown emphasis rendered incorrectly");
  assert.equal(await page.evaluate(() => window.__PHONE_MARKDOWN_XSS__ === true), false, "model-authored script executed through the Markdown renderer");
  assert.equal(await page.$(".phone-tutor__safe-response script"), null, "sanitized AI Markdown retained a script element");
  // Model HTML is text (issue #69): the answer's forged citation button is
  // not a control, and clicking it navigates nowhere.
  const forgedPhone = await page.evaluate(() => {
    const answer = document.querySelector(".phone-tutor__message.is-assistant .phone-tutor__safe-response");
    const paragraph = [...answer.querySelectorAll("p")].find((node) => node.textContent.includes("Forged phone citation"));
    return {
      controls: [...answer.querySelectorAll("[data-ai-citation]")].map((node) => `${node.tagName}.${node.className}:${node.textContent}`),
      shownAsText: Boolean(paragraph?.textContent.includes('<button class="ai-tutor__citation"')),
      insideControl: Boolean(paragraph?.closest("button, a, [data-ai-citation]") || paragraph?.querySelector("button, a, [data-ai-citation]")),
    };
  });
  // The [[S1]](#/…) line adds a second genuine [S1] button. Its link is
  // dropped, so no citation sits inside a model-chosen link.
  assert.deepEqual(forgedPhone, { controls: ["BUTTON.ai-tutor__citation:[S1]", "BUTTON.ai-tutor__citation:[S1]"], shownAsText: true, insideControl: false }, "a model-authored citation button became a phone citation control");
  const navigationsBeforeForged = await page.evaluate(() => window.__PHONE_AI_AUDIT__.navigations.length);
  await page.evaluate(() => [...document.querySelectorAll(".phone-tutor__message.is-assistant .phone-tutor__safe-response p")].find((node) => node.textContent.includes("Forged phone citation"))?.click());
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.navigations.length), navigationsBeforeForged, "clicking a forged phone citation navigated");
  // A model link to an in-app route is text, and a citation it wrapped opens
  // only its own source.
  const hashBeforeLinked = await page.evaluate(() => window.location.hash);
  const linkedPhone = await page.evaluate(() => {
    const answer = document.querySelector(".phone-tutor__message.is-assistant .phone-tutor__safe-response");
    const paragraph = [...answer.querySelectorAll("p")].find((node) => node.textContent.includes("Linked citation"));
    return {
      text: paragraph?.textContent || "",
      routeLinks: answer.querySelectorAll('a[href^="#"], a[href^="/"], a[href^="."]').length,
      citationsInLinks: answer.querySelectorAll("a [data-ai-citation], a .ai-tutor__citation").length,
      citation: paragraph?.querySelector("button.ai-tutor__citation")?.textContent || "",
    };
  });
  assert.deepEqual(linkedPhone, { text: "Linked citation [S1] and the forged phone route.", routeLinks: 0, citationsInLinks: 0, citation: "[S1]" }, "a model link to an app route, or around a citation, survived on the phone");
  const navigationsBeforeLinked = await page.evaluate(() => window.__PHONE_AI_AUDIT__.navigations.length);
  await page.evaluate(() => [...document.querySelectorAll(".phone-tutor__message.is-assistant .phone-tutor__safe-response p")].find((node) => node.textContent.includes("Linked citation"))?.querySelector("button.ai-tutor__citation")?.click());
  // A followed link would change the hash during the click itself; the
  // source opening is recorded afterwards, so wait for it (#138).
  await page.waitForFunction((before) => window.__PHONE_AI_AUDIT__.navigations.length > before, { timeout: 5_000 }, navigationsBeforeLinked).catch(() => {});
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.navigations.length), navigationsBeforeLinked + 1, "the linked [S1] citation did not open its source");
  assert.deepEqual(await page.evaluate(() => window.__PHONE_AI_AUDIT__.navigations.at(-1)), { documentId: "notes/audit-gradient-descent.md", anchor: "optimization" }, "the linked [S1] citation opened the wrong source");
  assert.equal(await page.evaluate(() => window.location.hash), hashBeforeLinked, "a citation click followed a model-chosen link");
  const fitCopy = await page.$eval(".phone-tutor__context-fit", (node) => node.textContent);
  assert.match(fitCopy, /720 of 2,816 safe input bytes/);
  assert.match(fitCopy, /Gradient descent:/);
  assert.match(fitCopy, /verified library labels \[S1\]/i, "verified library grounding was not disclosed in the context-fit evidence");
  const firstCall = await page.evaluate(() => window.__PHONE_AI_AUDIT__.prepareCalls[0]);
  assert.equal(firstCall.allowSearchPlanning, false, "ordinary local answer unexpectedly enabled search planning");
  assert.equal(firstCall.payload.task, "explain");
  assert.match(firstCall.payload.context, /Gradient descent updates parameters/);
  assert.deepEqual(await page.evaluate(() => window.__PHONE_AI_AUDIT__.retrievalCalls[0].options), { maxDocuments: 2, maxPassages: 2, maxBytes: 4400 });
  assert.match(await page.$eval(".phone-tutor__evidence", (node) => node.textContent), /searched 143 local documents/i);

  // Answer-to-note (AI-001): a completed on-device prose answer can be saved
  // as a labeled AI note with its library and web provenance attached.
  await page.$$eval(".phone-tutor__message.is-assistant .phone-tutor__message-actions button", (nodes) => nodes.find((node) => /save/i.test(node.textContent))?.click());
  const savedPhoneNote = await page.evaluate(() => window.__PHONE_AI_AUDIT__.savedNotes.at(-1));
  assert.ok(savedPhoneNote, "the phone save-to-notes action did not reach the host callback");
  assert.match(savedPhoneNote.content, /gradient descent/i, "the saved phone note lost the answer text");
  assert.match(savedPhoneNote.title, /on-device/i, "the saved phone note is not labeled as on-device");
  assert.equal(savedPhoneNote.citationSources.length, 1, "the saved phone note lost its library provenance");
  await page.waitForFunction(() => [...document.querySelectorAll(".phone-tutor__message.is-assistant .phone-tutor__message-actions button")].some((node) => /saved/i.test(node.textContent) && node.disabled), { timeout: 4_000 });

  // Structured-field citations (AI-001): [S#] labels inside flashcard fields
  // are the same navigable controls as prose citations, not inert text.
  await chooseMode(page, "Flashcards");
  await useSuggestion(page);
  await page.click(sendButtonSelector);
  await page.waitForSelector(".phone-tutor__flashcards", { timeout: 10_000 });
  const structuredCitationText = await page.$eval(".phone-tutor__flashcards button.ai-tutor__citation", (node) => node.textContent.trim());
  assert.equal(structuredCitationText, "[S1]", "flashcard front did not render [S1] as a navigable citation control");
  const navigationsBeforeStructured = await page.evaluate(() => window.__PHONE_AI_AUDIT__.navigations.length);
  await page.$eval(".phone-tutor__flashcards button.ai-tutor__citation", (node) => node.click());
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.navigations.length), navigationsBeforeStructured + 1, "structured citation click did not navigate");
  assert.deepEqual(
    await page.evaluate(() => window.__PHONE_AI_AUDIT__.navigations.at(-1)),
    { documentId: "notes/audit-gradient-descent.md", anchor: "optimization" },
    "structured [S1] citation did not resolve to its exact source anchor",
  );
  await chooseMode(page, "Explain");
  assert.match(await activeMode(page), /Explain/, "mode did not return to Explain after the structured citation check");

  await page.click(".phone-tutor__sources summary");
  await clickByText(page, ".phone-tutor__source-modes button", "No library");
  await withOptions(page, async () => {
    assert.equal(await page.$eval(".phone-tutor__search-toggle input", (input) => input.checked), false, "leaving Library first did not clear web-fallback permission");
    assert.equal(await page.$eval(".phone-tutor__search-toggle input", (input) => input.disabled), true, "web fallback remained available without a whole-library sufficiency check");
  });
  await clickByText(page, ".phone-tutor__source-modes button", "Library first");
  await withOptions(page, async () => {
    assert.equal(await page.$eval(".phone-tutor__search-toggle input", (input) => input.disabled), false, "returning to Library first did not restore the web-fallback control");
    await page.click(".phone-tutor__search-toggle input");
    assert.equal(await page.$eval(".phone-tutor__search-toggle input", (input) => input.checked), true, "web-fallback proposal preference did not turn on");
    assert.equal(await page.$eval(".phone-tutor__search-toggle", (node) => node.classList.contains("is-enabled")), true, "enabled web fallback was not visibly selected");
    assert.match(await page.$eval(".phone-tutor__search-toggle", (node) => node.textContent), /approve the exact query/i, "web fallback did not explain query approval");
  });
  // Armed web fallback stays visible on the Options button while the sheet is shut.
  assert.match(await page.$eval(".phone-tutor__options", (node) => node.textContent), /web on/i, "the Options button hid that web fallback is on");

  // Learner permission alone is insufficient: a strong full-library match
  // must still answer locally without invoking the planner or showing a card.
  await page.$eval(".phone-tutor__composer textarea", (field) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(field, "Explain gradient descent from my library notes.");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.click(sendButtonSelector);
  await page.waitForFunction(() => window.__PHONE_AI_AUDIT__.prepareCalls.length >= 2
    && document.querySelectorAll(".phone-tutor__message.is-assistant:not(.is-streaming)").length >= 2
    && document.querySelector(".phone-tutor__composer textarea")?.readOnly === false
    && document.querySelector(".phone-tutor__composer textarea").value === "");
  const sufficientEvidenceCall = await page.evaluate(() => window.__PHONE_AI_AUDIT__.prepareCalls[1]);
  assert.equal(sufficientEvidenceCall.allowSearchPlanning, false, "learner opt-in bypassed the strong-library-evidence gate");
  assert.equal(await page.$(".phone-tutor__search-consent"), null, "strong library evidence produced an unnecessary web consent card");
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.searchRequests), 0, "strong library evidence contacted search");

  // Simulate the real 1B failure mode: retrieval recommends current-web
  // fallback, but the local planner says it can answer. The external gates
  // remain authoritative and must still produce an exact-query consent card.
  await page.evaluate(() => { window.__PHONE_AI_AUDIT__.vetoNextSearchPlan = true; });
  await page.$eval(".phone-tutor__composer textarea", (field) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(field, "What is the latest Safari 26 WebGPU support?");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.click(sendButtonSelector);
  await page.waitForSelector(".phone-tutor__search-consent");
  const fallbackCall = await page.evaluate(() => window.__PHONE_AI_AUDIT__.prepareCalls.at(-1));
  assert.equal(fallbackCall.allowSearchPlanning, true, "time-sensitive weak library evidence did not unlock the separately permitted search proposal");
  assert.match(fallbackCall.webFallbackReason, /release-specific browser behavior/i, "the retrieval reason was not supplied to deterministic query fallback");
  assert.match(await page.evaluate(() => window.__PHONE_AI_AUDIT__.retrievalCalls.at(-1).query), /latest Safari 26/);
  const consentCopy = await page.$eval(".phone-tutor__search-consent", (node) => node.textContent);
  assert.match(consentCopy, /What is the latest Safari 26 WebGPU support\?/);
  assert.match(consentCopy, /full local-library check recommended current-web fallback/i);
  assert.match(consentCopy, /public search engines configured in self-hosted SearXNG/);
  assert.match(consentCopy, /ordinary request metadata/);
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.searchRequests), 0, "proposed search ran before per-query approval");
  await clickByText(page, ".phone-tutor__search-consent button", "Decline");
  await page.waitForFunction(() => document.querySelector(".phone-tutor__request-state")?.textContent.includes("was not sent"));
  assert.deepEqual(await page.evaluate(() => window.__PHONE_AI_AUDIT__.searchDecisions[0]), { searchId: "audit-search-1", consent: false });
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.searchRequests), 0, "declined search contacted the search service");
  assert.equal(await withOptions(page, () => page.$eval(".phone-tutor__search-toggle input", (input) => input.checked)), true, "declining one exact query incorrectly disabled future web-fallback proposals");

  await page.click(sendButtonSelector);
  await page.waitForSelector(".phone-tutor__search-consent");
  assert.match(await page.$eval(".phone-tutor__search-consent", (node) => node.textContent), /Safari 26 WebGPU release notes/, "a valid local-planner query was not preferred on the fresh retry");
  assert.deepEqual(await page.evaluate(() => window.__PHONE_AI_AUDIT__.searchDecisions), [{ searchId: "audit-search-1", consent: false }], "retry reused the declined proposal instead of creating a fresh approval");
  // The answer is held after its first token until the controls have been
  // read: the fixture's 150 ms of generation once ended first (#138).
  await page.evaluate(() => { window.__PHONE_AI_AUDIT__.holdNextStream = true; });
  await clickByText(page, ".phone-tutor__search-consent button", "Send this query");
  await page.waitForFunction(() => window.__PHONE_AI_AUDIT__.searchRequests === 1);
  await page.waitForFunction(() => !document.querySelector(".phone-tutor__search-consent") && document.querySelector(".phone-local-ai-actions button")?.disabled, { timeout: 5_000 }).catch(() => {});
  assert.equal(await page.$(".phone-tutor__search-consent"), null, "consumed search-consent card remained tappable while its query was already in flight");
  assert.equal(await page.$eval(".phone-local-ai-actions button", (buttons) => buttons.disabled), true, "model lifecycle controls stayed enabled during generation");
  await page.evaluate(() => {
    window.__PHONE_AI_AUDIT__.holdNextStream = false;
    window.__PHONE_AI_AUDIT__.releaseStream?.();
  });
  await page.waitForSelector(".phone-tutor__web-sources a");
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.searchRequests), 1, "approved query was not searched exactly once");
  assert.equal(await page.$eval(".phone-tutor__web-sources a", (anchor) => anchor.getAttribute("href")), "https://developer.apple.com/documentation/safari-release-notes/safari-26-release-notes");
  assert.equal(await page.$eval('.phone-tutor__message.is-assistant [href="https://developer.apple.com/documentation/safari-release-notes/safari-26-release-notes"]', (anchor) => anchor.textContent), "[W1]", "explicit phone web citation was not rendered safely");

  // An unresponsive active generation is cancelled authoritatively. The UI
  // must immediately show that GPU memory was released and must never reload
  // the model through Retry behind the learner's back.
  await toggleWebFallback(page);
  await page.evaluate(() => { window.__PHONE_AI_AUDIT__.hangNextGeneration = true; });
  await askAgain("What is the latest Safari 26 WebGPU support?");
  await page.click(sendButtonSelector);
  await page.waitForFunction(() => /Library evidence ready|Generating locally/.test(document.querySelector(".phone-tutor__working")?.textContent || ""));
  await clickByText(page, ".phone-tutor__working button", "Cancel");
  await page.waitForFunction(() => document.querySelector(".phone-local-ai-badge")?.textContent.includes("Available"));
  assert.equal(await page.$eval(sendButtonSelector, (button) => button.textContent.trim()), "Find in lessons", "the composer still offered an answer after worker termination released the model");
  const retryButton = await page.$(".phone-tutor__request-state button");
  assert.ok(retryButton, "cancelled request did not expose its retry state");
  assert.equal(await retryButton.evaluate((button) => button.disabled), true, "Retry could silently reload a cancelled model");
  await page.click(sendButtonSelector);
  await page.waitForSelector(".phone-tutor__message.is-passages");
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.modelLoads), 1, "cancel, or finding passages after it, triggered an implicit model reload");
  const reloadButton = await page.$(".phone-local-ai-actions .button.primary");
  assert.ok(reloadButton, "explicit cached-model load control did not appear after cancellation");
  await reloadButton.click();
  await page.waitForFunction(() => document.querySelector(".phone-local-ai-badge")?.textContent.includes("Loaded"));
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.modelLoads), 2, "model was not reloaded through the explicit lifecycle control");

  // A failed privacy deletion must stay locked until verification finishes and
  // its error must remain visible after status refreshes.
  await page.evaluate(() => { window.__PHONE_AI_AUDIT__.failNextDelete = true; });
  page.once("dialog", (dialog) => void dialog.accept());
  // Clear model files sits behind Manage (#94): opened and tapped as a
  // learner would, not clicked inside a closed disclosure.
  if (!(await page.$eval(".phone-local-ai-more", (details) => details.open))) await page.click(".phone-local-ai-more > summary");
  const clearFiles = (await page.evaluateHandle(() => [...document.querySelectorAll(".phone-local-ai-more .phone-local-ai-actions button")].find((node) => node.textContent.includes("Clear model files")) || null)).asElement();
  assert.ok(clearFiles && await clearFiles.evaluate((node) => node.checkVisibility()), "Clear model files is not shown after opening Manage");
  // Scrolled clear of the dock first, as a learner would before tapping it.
  await clearFiles.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
  await clearFiles.click();
  await page.waitForFunction(() => document.querySelector(".phone-local-ai-badge")?.textContent.includes("Deleting"));
  assert.equal(await page.$$eval(".phone-local-ai-actions button", (buttons) => buttons.every((button) => button.disabled)), true, "lifecycle controls became active before deletion verification finished");
  await page.evaluate(() => window.__PHONE_AI_AUDIT__.finishDeleteVerification());
  await page.waitForFunction(() => document.querySelector(".phone-local-ai-error")?.textContent.includes("Simulated cache deletion verification failure"));
  assert.match(await page.$eval(".phone-local-ai-error", (node) => node.textContent), /deletion verification failure/);
  const reloadAfterDeleteFailure = await page.$(".phone-local-ai-actions .button.primary");
  assert.ok(reloadAfterDeleteFailure, "failed deletion did not leave an explicit cached-model reload path");
  await reloadAfterDeleteFailure.click();
  await page.waitForFunction(() => document.querySelector(".phone-local-ai-badge")?.textContent.includes("Loaded"));
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.modelLoads), 3, "failed delete recovery did not use the explicit load control");
  await toggleWebFallback(page);

  // Character count alone is unsafe for a byte-budgeted local model. A prompt
  // that is below the textarea's UTF-16 limit but above the canonical UTF-8
  // request budget must be blocked before retrieval or model generation.
  const callsBeforeUtf8Guard = await page.evaluate(() => window.__PHONE_AI_AUDIT__.prepareCalls.length);
  await page.$eval(".phone-tutor__composer textarea", (field) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(field, "😀".repeat(800));
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForFunction(() => document.querySelector(".phone-tutor__disabled-reason[role='alert']")?.textContent.includes("UTF-8 input bytes"));
  assert.equal(await page.$eval(sendButtonSelector, (button) => button.disabled), true, "UTF-8-oversized phone prompt remained sendable");
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.prepareCalls.length), callsBeforeUtf8Guard, "UTF-8 preflight contacted the model");

  // Retry rebuilds from the controls that are visible now. It must not retain
  // the failed request's Standard token reserve or its old web-fallback opt-in.
  await page.$eval(".phone-tutor__composer textarea", (field) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(field, "What is the latest Safari 26 WebGPU support?");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.evaluate(() => { window.__PHONE_AI_AUDIT__.failNextGeneration = true; });
  await page.click(sendButtonSelector);
  await page.waitForFunction(() => document.querySelector(".phone-tutor__request-state.is-error")?.textContent.includes("Simulated bounded generation failure"));
  const failedCall = await page.evaluate(() => window.__PHONE_AI_AUDIT__.prepareCalls.at(-1));
  assert.equal(failedCall.payload.maxOutputTokens, 640, "retry fixture did not begin at Standard length");
  assert.equal(failedCall.allowSearchPlanning, true, "retry fixture did not begin with web fallback enabled");
  await withOptions(page, async () => {
    await page.select(".phone-tutor__composer-head label:nth-child(2) select", "compact");
    await page.click(".phone-tutor__search-toggle input");
    // The moved controls keep their 44px targets in the sheet.
    const sheetControls = await touchSize(page, ".tutor-sheet button, .tutor-sheet select");
    assert.deepEqual(sheetControls.filter((control) => control.height < 44), [], `undersized On-device options: ${JSON.stringify(sheetControls)}`);
    assert.deepEqual(await page.$$eval(".tutor-sheet .phone-tutor__composer-head label > span", (nodes) => nodes.map((node) => node.textContent)), ["Depth", "Answer length"], "the Options sheet lost the Depth or Answer length label");
  });
  await clickByText(page, ".phone-tutor__request-state button", "Retry");
  await page.waitForFunction((before) => window.__PHONE_AI_AUDIT__.prepareCalls.length > before
    && document.querySelector(".phone-tutor__request-state.is-success"), {}, callsBeforeUtf8Guard + 1);
  const rebuiltRetryCall = await page.evaluate(() => window.__PHONE_AI_AUDIT__.prepareCalls.at(-1));
  assert.equal(rebuiltRetryCall.payload.maxOutputTokens, 384, "Retry reused the failed Standard output reserve after Compact was selected");
  assert.equal(rebuiltRetryCall.allowSearchPlanning, false, "Retry reused stale web-fallback permission after the toggle was turned off");
  await toggleWebFallback(page);

  const controls = await touchSize(page, ".phone-tutor button, .phone-tutor select, .phone-tutor textarea, .phone-tutor input");
  const undersizedButtons = controls.filter((control) => ["button", "select", "textarea"].includes(control.tag) && control.height < 44);
  assert.deepEqual(undersizedButtons, [], `undersized phone AI controls: ${JSON.stringify(undersizedButtons)}`);

  // One-tap follow-ups (TFEAT-02): On-device Lite offers three under its
  // newest prose answer. A tap sends a visible question with that answer as
  // memory, searches with the question it follows, never plans a web
  // search, and moves focus to Cancel and then to the new answer.
  assert.equal(await page.$$eval(".phone-tutor__follow-ups", (nodes) => nodes.length), 1, "On-device follow-ups were not shown once");
  assert.equal(await page.$eval(".phone-tutor__follow-ups", (node) => node.closest(".phone-tutor__message") === [...document.querySelectorAll(".phone-tutor__message.is-assistant")].at(-1)), true, "On-device follow-ups were not under the newest answer");
  assert.deepEqual(await page.$$eval(".phone-tutor__follow-ups button", (nodes) => nodes.map((node) => [node.textContent, node.getBoundingClientRect().height >= 44])), [["Simpler", true], ["Quiz me on this", true], ["Make flashcards", true]]);
  const followedQuestion = await page.$$eval(".phone-tutor__message.is-user .phone-tutor__user-text", (nodes) => nodes.at(-1).textContent);
  const callsBeforeFollowUp = await page.evaluate(() => window.__PHONE_AI_AUDIT__.prepareCalls.length);
  const answersBeforeFollowUp = await page.$$eval(".phone-tutor__message.is-assistant", (nodes) => nodes.length);
  await clickByText(page, ".phone-tutor__follow-ups button", "Simpler");
  await page.waitForFunction((count) => document.querySelectorAll(".phone-tutor__message.is-assistant:not(.is-streaming)").length > count && !document.querySelector(".phone-tutor__working"), { timeout: 10_000 }, answersBeforeFollowUp);
  const followUpCall = await page.evaluate(() => window.__PHONE_AI_AUDIT__.prepareCalls.at(-1));
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.prepareCalls.length), callsBeforeFollowUp + 1, "an On-device follow-up was not sent exactly once");
  assert.equal(followUpCall.payload.task, "explain");
  assert.match(followUpCall.payload.prompt, /^Explain your previous answer more simply/);
  assert.equal(followUpCall.allowSearchPlanning, false, "an On-device follow-up planned a web search");
  assert.equal(followUpCall.payload.history.length, 2, "an On-device follow-up did not remember the answer it follows");
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.retrievalCalls.at(-1).query), followedQuestion, "an On-device follow-up searched with its topic-less wording");
  assert.match(await page.$$eval(".phone-tutor__message.is-user .phone-tutor__user-text", (nodes) => nodes.at(-1).textContent), /^Explain your previous answer more simply/, "the On-device follow-up was not a visible question");
  await page.waitForFunction(() => document.activeElement === [...document.querySelectorAll(".phone-tutor__message.is-assistant")].at(-1), { timeout: 3_000 }).catch(() => assert.fail("focus did not move to the On-device follow-up's answer"));

  // Listen (TFEAT-09): an On-device answer is read by the app's speech
  // hook without code, math or labels; Pause/Stop follow it, and the next
  // question stops it.
  const phoneListen = () => page.$$eval(".phone-tutor__message.is-assistant", (nodes) => [...nodes.at(-1).querySelectorAll(".phone-tutor__message-actions button")].map((node) => node.textContent.trim()).filter((text) => /^(Listen|Pause|Resume|Stop)/.test(text)));
  assert.deepEqual(await phoneListen(), ["Listen to this answer"], "an On-device answer offered no Listen");
  await page.$$eval(".phone-tutor__message.is-assistant", (nodes) => [...nodes.at(-1).querySelectorAll(".phone-tutor__message-actions button")].find((node) => node.textContent.startsWith("Listen")).click());
  await page.waitForFunction(() => [...document.querySelectorAll(".phone-tutor__message-actions button")].some((node) => node.textContent.startsWith("Pause")), { timeout: 3_000 });
  assert.deepEqual(await phoneListen(), ["Pause reading this answer", "Stop reading"]);
  const firstSpoken = await page.evaluate(() => window.__PHONE_SPEECH_LOG__.find(([type]) => type === "speak")?.[1] || "");
  assert.match(firstSpoken, /^Gradient descent\. Gradient descent follows the negative loss gradient\./, `On-device Listen read: ${firstSpoken}`);
  assert.equal(/\[S\d|\$|\\theta/.test(firstSpoken), false, "On-device Listen read math or a citation label");
  const phoneCancels = () => page.evaluate(() => window.__PHONE_SPEECH_LOG__.filter(([type]) => type === "cancel").length);
  const cancelsBeforeNext = await phoneCancels();
  await clickByText(page, ".phone-tutor__follow-ups button", "Simpler");
  await page.waitForFunction((before) => window.__PHONE_SPEECH_LOG__.filter(([type]) => type === "cancel").length > before, { timeout: 5_000 }, cancelsBeforeNext).catch(() => assert.fail("a new On-device question did not stop the answer being read"));
  await page.waitForFunction(() => !document.querySelector(".phone-tutor__working"), { timeout: 10_000 });
  // That second Simpler follows a follow-up: it still searches with the
  // learner's own question, not the first chip's wording.
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.retrievalCalls.at(-1).query), followedQuestion, "a chained On-device follow-up searched with a chip's wording");
  assert.deepEqual(await phoneListen(), ["Listen to this answer"], "Listen did not reset after reading stopped");
  // A reading the speech engine stops by itself says why.
  await page.$$eval(".phone-tutor__message.is-assistant", (nodes) => [...nodes.at(-1).querySelectorAll(".phone-tutor__message-actions button")].find((node) => node.textContent.startsWith("Listen")).click());
  await page.waitForFunction(() => [...document.querySelectorAll(".phone-tutor__message-actions button")].some((node) => node.textContent.startsWith("Pause")), { timeout: 3_000 });
  await page.evaluate(() => speechSynthesis.current?.onerror?.({ error: "synthesis-failed" }));
  await page.waitForFunction(() => window.__PHONE_AI_AUDIT__.notifications.some(([, kind]) => kind === "error"), { timeout: 3_000 }).catch(() => assert.fail("an On-device reading that failed part-way did not say why"));
  assert.deepEqual(await phoneListen(), ["Listen to this answer"], "a failed On-device reading left Pause and Stop behind");

  // A long answer streams while the learner reads elsewhere (TFEAT-08):
  // "Jump to latest" brings its newest text into view at once under reduced
  // motion, and an answer that lands out of view is offered as "Answer
  // ready", which moves focus to it. Web fallback is off for these turns.
  await toggleWebFallback(page);
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  await page.evaluate(() => { window.__PHONE_AI_AUDIT__.slowNextGeneration = 60; });
  await askAgain("What is the latest Safari 26 WebGPU support?");
  await page.click(sendButtonSelector);
  await page.waitForFunction(() => document.querySelector(".phone-tutor__message.is-streaming")?.getBoundingClientRect().height > 700, { timeout: 8_000 });
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.waitForFunction(() => document.querySelector(".phone-tutor__jump")?.textContent.includes("Jump to latest"), { timeout: 3_000 }).catch(() => assert.fail("On-device Lite offered no Jump to latest while the learner read elsewhere"));
  assert.deepEqual(await page.$eval(".phone-tutor__jump", (node) => ({ role: node.getAttribute("role"), live: node.getAttribute("aria-live"), tall: node.getBoundingClientRect().height >= 44 })), { role: null, live: null, tall: true }, "the On-device jump pill was a live region or too small to tap");
  // The pill sits on the dock's measured height, which updates a frame
  // after the question box changes or the page scrolls, so the pill can
  // still move once it shows: when an answer lands, its question leaves the
  // box and the pill drops 24px. page.click measured the centre once and
  // pressed later, and under load the press landed just above the moved
  // pill (#138). The locator presses once the pill holds still across two
  // frames.
  await page.locator(".phone-tutor__jump").click();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.evaluate(() => {
    const end = document.querySelector(".phone-tutor__conversation-end").getBoundingClientRect();
    return end.bottom > 0 && end.bottom <= innerHeight && document.activeElement?.classList.contains("is-streaming");
  }), true, "Jump to latest did not bring the streaming answer's end into view and focus it");
  await page.waitForFunction(() => !document.querySelector(".phone-tutor__message.is-streaming"), { timeout: 10_000 });
  await page.evaluate(() => { window.__PHONE_AI_AUDIT__.slowNextGeneration = 30; });
  await askAgain("What is the latest Safari 26 WebGPU support?");
  await page.click(sendButtonSelector);
  await page.waitForSelector(".phone-tutor__message.is-streaming", { timeout: 5_000 });
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.waitForFunction(() => !document.querySelector(".phone-tutor__message.is-streaming") && document.querySelector(".phone-tutor__jump")?.textContent.includes("Answer ready"), { timeout: 10_000 }).catch(() => assert.fail("an On-device answer that landed out of view was not offered"));
  await page.locator(".phone-tutor__jump").click();
  await page.waitForFunction(() => document.activeElement === [...document.querySelectorAll(".phone-tutor__message.is-assistant")].at(-1), { timeout: 3_000 }).catch(() => assert.fail("Answer ready did not move focus to the new On-device answer"));
  assert.equal(await page.$(".phone-tutor__jump"), null, "the On-device pill stayed after it was used");
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);

  // Keyboard (TFEAT-10). On a touch screen Return stays a new line and no
  // hint is shown; Up arrow in an empty box brings back the last question;
  // Esc stops a running answer, which (like Cancel) releases the model, so
  // it is then loaded again explicitly.
  const phoneField = ".phone-tutor__composer textarea";
  const lastQuestion = await page.$$eval(".phone-tutor__message.is-user .phone-tutor__user-text", (nodes) => nodes.at(-1).textContent);
  const callsBeforeKeys = await page.evaluate(() => window.__PHONE_AI_AUDIT__.prepareCalls.length);
  assert.equal(await page.$(".phone-tutor__key-hint"), null, "a phone showed the keyboard hint");
  await page.$eval(phoneField, (field) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "Phone line");
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  });
  await page.keyboard.press("Enter");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await page.$eval(phoneField, (field) => field.value), "Phone line\n", "Return did not start a new line in On-device Lite on a phone");
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.prepareCalls.length), callsBeforeKeys, "Return sent the question in On-device Lite on a phone");
  await page.$eval(phoneField, (field) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "");
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.focus();
    field.setSelectionRange(0, 0);
  });
  await page.keyboard.press("ArrowUp");
  assert.equal(await page.$eval(phoneField, (field) => field.value), lastQuestion, "Up arrow did not bring back the last On-device question");
  // A prepared question from another screen (TFEAT-07) reaches On-device
  // Lite too: applied once, in its mode, below a draft, and never sent.
  const modeBeforeInsert = await activeMode(page);
  const preparedQuestion = "Work through this mistake with me, one question at a time.\n\nQuestion: Why does gradient descent step against the gradient?";
  const preparedCallsBefore = await page.evaluate(() => window.__PHONE_AI_AUDIT__.prepareCalls.length);
  await page.$eval(phoneField, (field) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "My phone draft");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.evaluate((prompt) => window.__PHONE_INSERT__({ kind: "prompt", prompt, modeId: "socratic", origin: "mistake notebook", label: "Why does gradient descent step against the gradient?", nonce: 4242 }), preparedQuestion);
  await page.waitForFunction(() => window.__PHONE_AI_AUDIT__.consumedInserts.includes(4242), { timeout: 5_000 });
  assert.equal(await activeMode(page), "Socratic", "a prepared question did not set its On-device mode");
  assert.equal(await page.$eval(phoneField, (field) => field.value), `My phone draft\n\n${preparedQuestion}`, "a prepared question replaced the On-device draft");
  await page.$eval(phoneField, (field) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.evaluate((prompt) => window.__PHONE_INSERT__({ kind: "prompt", prompt, modeId: "socratic", nonce: 4242 }), preparedQuestion);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await page.$eval(phoneField, (field) => field.value), "", "a consumed prepared question was applied again");
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.prepareCalls.length), preparedCallsBefore, "a prepared question was sent");
  // A long notebook entry is shortened to fit On-device Lite's box whole,
  // never cut off mid-word by the box itself.
  const longMistake = mistakeTutorRequest({ prompt: `Why ${"does lasso zero out weights ".repeat(40)}?`, expected: "the L1 corners sit at zero ".repeat(60), response: "because it squares them ".repeat(60) });
  await page.evaluate((request) => window.__PHONE_INSERT__({ kind: "prompt", ...request, nonce: 4343 }), longMistake);
  await page.waitForFunction(() => window.__PHONE_AI_AUDIT__.consumedInserts.includes(4343), { timeout: 5_000 });
  assert.equal(await page.$eval(phoneField, (field) => field.value), longMistake.prompt, "a long prepared question was cut off in On-device Lite");
  assert.match(longMistake.prompt, /\nMy answer: .+…$/, "the long prepared question lost the learner's answer");
  await page.$eval(phoneField, (field) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await chooseMode(page, modeBeforeInsert);
  await page.$eval(phoneField, (field, text) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, lastQuestion);
  await page.evaluate(() => { window.__PHONE_AI_AUDIT__.slowNextGeneration = 60; });
  await page.click(sendButtonSelector);
  await page.waitForSelector(".phone-tutor__message.is-streaming", { timeout: 5_000 });
  await page.$eval(".phone-tutor__working button", (button) => button.focus());
  await page.keyboard.press("Escape");
  await page.waitForSelector(".phone-tutor__request-state.is-cancelled", { timeout: 5_000 }).catch(() => assert.fail("Escape did not stop the On-device answer"));
  await page.waitForFunction(() => document.querySelector(".phone-local-ai-badge")?.textContent.includes("Available"), { timeout: 5_000 });
  await (await page.$(".phone-local-ai-actions .button.primary")).click();
  await page.waitForFunction(() => document.querySelector(".phone-local-ai-badge")?.textContent.includes("Loaded"), { timeout: 10_000 });
  // Review round 1 (issue #95): library retrieval is a warm tool. When it is
  // not on this device yet, the status says why instead of a bare
  // "unavailable", and the answer still arrives from local knowledge.
  const fieldBeforeRetrievalDrill = await page.$eval(phoneField, (field) => field.value);
  await page.$eval(phoneField, (field) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "Why does gradient descent step against the gradient?");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.evaluate(() => {
    window.__PHONE_AI_AUDIT__.failNextRetrieval = true;
    window.__PHONE_STATUS_LOG__ = [];
    const record = () => {
      const text = document.querySelector(".phone-tutor__working")?.textContent || "";
      if (text && window.__PHONE_STATUS_LOG__.at(-1) !== text) window.__PHONE_STATUS_LOG__.push(text);
    };
    window.__PHONE_STATUS_OBSERVER__ = new MutationObserver(record);
    window.__PHONE_STATUS_OBSERVER__.observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  const answersBeforeRetrievalDrill = await page.$$eval(".phone-tutor__message.is-assistant", (nodes) => nodes.length);
  await page.click(sendButtonSelector);
  await page.waitForFunction((count) => document.querySelectorAll(".phone-tutor__message.is-assistant:not(.is-streaming)").length > count && !document.querySelector(".phone-tutor__working"), { timeout: 10_000 }, answersBeforeRetrievalDrill)
    .catch(() => assert.fail("an On-device question whose library search could not load did not finish"));
  const retrievalStatuses = await page.evaluate(() => {
    window.__PHONE_STATUS_OBSERVER__.disconnect();
    return window.__PHONE_STATUS_LOG__;
  });
  assert.ok(retrievalStatuses.some((text) => text.includes("Library search was unavailable. This tool isn't saved on this device yet. Reconnect once, and it will work offline.")), `the On-device status did not say why library search was unavailable: ${JSON.stringify(retrievalStatuses)}`);
  assert.match(await page.$$eval(".phone-tutor__message.is-assistant .phone-tutor__evidence", (nodes) => nodes.at(-1).textContent), /local retrieval step was unavailable/, "the answer's evidence did not record the unavailable retrieval");
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.failNextRetrieval), false, "the retrieval drill never reached retrieval");
  await page.$eval(phoneField, (field, text) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, fieldBeforeRetrievalDrill);

  await toggleWebFallback(page);

  await page.click(sendButtonSelector);
  await page.waitForSelector(".phone-tutor__search-consent");
  // Leaving releases the model after a short grace period, so a quick return
  // does not reload it; the release itself must still happen.
  const unloadsBeforeLeaving = await page.evaluate(() => {
    const before = window.__PHONE_AI_AUDIT__.unloadCalls;
    window.__UNMOUNT_PHONE_AI_AUDIT__();
    return { before, immediately: window.__PHONE_AI_AUDIT__.unloadCalls };
  });
  assert.equal(unloadsBeforeLeaving.immediately, unloadsBeforeLeaving.before, "leaving On-device Lite unloaded the model without a grace period");
  await page.waitForFunction(() => window.__PHONE_AI_AUDIT__.searchDecisions.some((decision) => decision.searchId === "audit-search-3" && decision.consent === false));
  assert.ok(await page.evaluate(() => window.__PHONE_AI_AUDIT__.cancelCalls >= 1), "unmount did not cancel pending on-device work");
  await page.waitForFunction((before) => window.__PHONE_AI_AUDIT__.unloadCalls > before, {}, unloadsBeforeLeaving.before);
  assert.equal(await page.evaluate(() => window.__PHONE_AI_AUDIT__.loaded), false, "leaving On-device Lite retained its hidden GPU model");
  assert.equal((await page.evaluate(() => window.__PHONE_AI_AUDIT__.interactionStates)).at(-1), false, "unmount left the parent engine picker locked");
  assert.equal(runtimeErrors.length, 0, `phone AI browser errors: ${runtimeErrors.join(" | ")}`);
  console.log("Phone AI UI audit passed: the On-device Lite chat window fit (docked question box, Options sheet, one-line engine card, latest turn), library-first bounded retrieval, token-streamed sanitized GFM/KaTeX, citation and context-fit evidence, strict worker/model lifecycle, prepared questions from other screens applied once, and one-shot web-search consent/decline/approval.");
} catch (error) {
  if (![liteChatFitOnly, withoutModelOnly].includes(error)) throw error;
} finally {
  await browser?.close();
  await vite?.close();
  await rm(profileDirectory, { recursive: true, force: true });
}
