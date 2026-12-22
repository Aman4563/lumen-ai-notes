import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";
import { createServer } from "vite";

const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profileDirectory = await mkdtemp(join(tmpdir(), "lumen-mermaid-ui-profile-"));
const runtimeErrors = [];
let browser;
let vite;

const attachDiagnostics = (page, label) => {
  page.on("pageerror", (error) => runtimeErrors.push(`${label}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().includes("Failed to load resource")) {
      runtimeErrors.push(`${label}: ${message.text()}`);
    }
  });
};

// Count the Mermaid package entry itself, not this audit page/fixture or the
// small app-side lifecycle adapter whose filenames also contain "mermaid".
// In Vite development the lazy package entry is served from the optimized
// dependency directory; production builds emit a hashed Mermaid asset.
const mermaidRuntimeRequests = (requests) => requests.filter((url) => {
  const pathname = new URL(url).pathname;
  return /\/node_modules\/\.vite\/deps\/mermaid(?:\.js|-)/iu.test(pathname)
    || /\/assets\/mermaid(?:\.core)?-[^/]+\.js$/iu.test(pathname);
});

try {
  vite = await createServer({
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
    plugins: [{
      name: "mermaid-audit-page",
      configureServer(server) {
        server.middlewares.use("/__mermaid-audit", async (request, response, next) => {
          try {
            const source = '<!doctype html><html data-theme="paper"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mermaid audit</title></head><body><div id="root"></div><script type="module" src="/scripts/mermaid_ui_fixture.jsx"></script></body></html>';
            const html = await server.transformIndexHtml(request.originalUrl || "/__mermaid-audit", source);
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

  const deferred = await browser.newPage();
  attachDiagnostics(deferred, "deferred");
  await deferred.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const deferredRequests = [];
  deferred.on("request", (request) => deferredRequests.push(request.url()));
  await deferred.goto(`${baseUrl}/__mermaid-audit?mode=deferred`, { waitUntil: "networkidle2", timeout: 30_000 });
  await deferred.waitForSelector('.deferred-surface .diagram-shell[data-diagram-status="pending"]');
  assert.equal(await deferred.$(".deferred-surface svg"), null, "an in-flight tutor response rendered Mermaid before completion");
  assert.deepEqual(mermaidRuntimeRequests(deferredRequests), [], "the Mermaid runtime was fetched before a completed fenced block existed");
  assert.match(await deferred.$eval(".deferred-surface .mermaid", (node) => node.textContent), /Library source/u, "pending source was not readable before lazy rendering");
  await deferred.click("button");
  await deferred.waitForSelector('.deferred-surface .diagram-shell[data-diagram-status="rendered"] svg', { timeout: 20_000 });
  assert.ok(mermaidRuntimeRequests(deferredRequests).length > 0, "the Mermaid runtime was not loaded after response completion");
  await deferred.close();

  // Diagram links are dropped, so a `click` line cannot open an in-app route.
  const linked = await browser.newPage();
  attachDiagnostics(linked, "links");
  await linked.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await linked.goto(`${baseUrl}/__mermaid-audit?mode=links#/ai`, { waitUntil: "networkidle2", timeout: 30_000 });
  await linked.waitForSelector('.diagram-shell[data-diagram-status="rendered"] svg', { timeout: 15_000 });
  const linkedDiagram = await linked.evaluate(() => ({
    anchors: document.querySelectorAll(".mermaid svg a").length,
    linkAttributes: [...document.querySelectorAll(".mermaid svg a")].flatMap((node) => [...node.attributes].map((attribute) => attribute.name)).filter((name) => /href$/iu.test(name)),
    useReference: document.querySelector(".mermaid svg use")?.getAttribute("href") || "",
  }));
  assert.deepEqual(linkedDiagram, { anchors: 2, linkAttributes: [], useReference: "#dot" }, "a Mermaid diagram link kept its target");
  const labelBox = await linked.$eval(".mermaid svg a text", (node) => {
    const box = node.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  });
  await linked.mouse.click(labelBox.x, labelBox.y);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await linked.evaluate(() => window.location.hash), "#/ai", "clicking a Mermaid diagram link navigated");
  await linked.close();

  // Issue #81: a model diagram must not fetch anything while Mermaid draws
  // it, and a model's directives must not apply. A learner's still do.
  const resources = await browser.newPage();
  attachDiagnostics(resources, "resources");
  await resources.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const trackerRequests = [];
  const labelRequests = [];
  await resources.setRequestInterception(true);
  resources.on("request", (request) => {
    const url = new URL(request.url());
    if (url.hostname === "tracker.example") {
      trackerRequests.push(url.pathname);
      void request.respond({ status: 204, body: "" });
      return;
    }
    if (url.pathname.endsWith("/mermaid-audit-label.png")) labelRequests.push(url.pathname);
    void request.continue();
  });
  await resources.goto(`${baseUrl}/__mermaid-audit?mode=resources`, { waitUntil: "networkidle2", timeout: 30_000 });
  // Every diagram settles as drawn or failed; the checks below say which.
  await resources.waitForFunction(() => {
    const shells = [...document.querySelectorAll(".diagram-shell")];
    return shells.length > 0 && shells.every((shell) => ["rendered", "error"].includes(shell.dataset.diagramStatus));
  }, { timeout: 30_000 });
  await new Promise((resolve) => setTimeout(resolve, 500));
  const resourceReport = await resources.evaluate(() => {
    const red = (selector) => [...document.querySelectorAll(`${selector} svg rect`)].filter((rect) => getComputedStyle(rect).fill === "rgb(255, 0, 0)").length;
    return {
      addressDiagrams: document.querySelectorAll(".resource-surface .diagram-shell").length,
      addressCode: document.querySelectorAll(".resource-surface .code-shell").length,
      savedDiagrams: document.querySelectorAll(".saved-surface .diagram-shell").length,
      savedCode: document.querySelectorAll(".saved-surface .code-shell").length,
      directiveRed: red(".directive-surface"),
      directiveFixed: [...document.querySelectorAll(".directive-surface svg")].filter((svg) => getComputedStyle(svg).position === "fixed").length,
      directiveHtmlLabels: document.querySelectorAll(".directive-surface svg foreignObject, .directive-surface svg img").length,
      directiveFonts: [...document.querySelectorAll(".directive-surface svg")].map((svg) => getComputedStyle(svg.querySelector("text") || svg).fontFamily.split(",")[0]),
      learnerRed: red(".learner-surface"),
      markedTitle: document.querySelector(".marked-surface .diagram-diagnostic strong")?.textContent || "",
    };
  });
  assert.deepEqual(trackerRequests, [], "a model Mermaid diagram fetched a remote resource while it was drawn");
  assert.deepEqual(labelRequests, [], "a model directive turned on HTML labels and loaded an <img>");
  assert.deepEqual(
    { addressDiagrams: resourceReport.addressDiagrams, addressCode: resourceReport.addressCode, savedDiagrams: resourceReport.savedDiagrams, savedCode: resourceReport.savedCode },
    { addressDiagrams: 0, addressCode: 9, savedDiagrams: 0, savedCode: 1 },
    "a model diagram that names an address was drawn instead of shown as code",
  );
  assert.deepEqual(
    { red: resourceReport.directiveRed, fixed: resourceReport.directiveFixed, htmlLabels: resourceReport.directiveHtmlLabels },
    { red: 0, fixed: 0, htmlLabels: 0 },
    "a model's Mermaid directive or frontmatter config was applied",
  );
  assert.ok(resourceReport.directiveFonts.every((font) => font === "-apple-system"), `a model directive changed the diagram font: ${resourceReport.directiveFonts.join(" | ")}`);
  assert.ok(resourceReport.learnerRed > 0, "a learner's Mermaid frontmatter config no longer applies in the Reader");
  assert.equal(resourceReport.markedTitle, "Diagram not drawn", "a marked model diagram naming an address was drawn");
  await resources.close();

  const page = await browser.newPage();
  attachDiagnostics(page, "complete");
  await page.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await page.goto(`${baseUrl}/__mermaid-audit`, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForFunction(() => document.querySelectorAll('.diagram-shell[data-diagram-status="rendered"] svg').length === 5, { timeout: 30_000 });
  await page.waitForSelector('.diagram-shell[data-diagram-status="error"] .diagram-diagnostic', { timeout: 15_000 });

  const initial = await page.evaluate(() => ({
    rendered: document.querySelectorAll('.diagram-shell[data-diagram-status="rendered"] svg').length,
    failures: document.querySelectorAll('.diagram-shell[data-diagram-status="error"] .diagram-diagnostic').length,
    labels: [...document.querySelectorAll('.diagram-shell[data-diagram-status="rendered"] svg')].map((svg) => svg.textContent),
    counts: [...document.querySelectorAll('.diagram-shell[data-diagram-status="rendered"] .mermaid')].map((node) => Number(node.dataset.diagramRenderCount)),
    hasUnsafeElements: Boolean(document.querySelector(".mermaid script, .mermaid foreignObject, .mermaid iframe, .mermaid object, .mermaid embed, .mermaid img")),
    unsafeAttributes: [...document.querySelectorAll(".mermaid *")].flatMap((node) => [...node.attributes]).filter((attribute) => attribute.name.toLowerCase().startsWith("on") || (["href", "xlink:href"].includes(attribute.name.toLowerCase()) && !attribute.value.startsWith("#"))).map((attribute) => `${attribute.name}=${attribute.value}`),
    overflow: document.documentElement.scrollWidth - innerWidth,
  }));
  assert.equal(initial.rendered, 5, "valid common Mermaid syntaxes did not all render");
  assert.equal(initial.failures, 1, "invalid syntax did not produce exactly one diagnostic");
  assert.ok(initial.labels.some((text) => text.includes("Grounded answer")), "reader flowchart labels were lost");
  assert.ok(initial.labels.some((text) => text.includes("chain rule")), "sequence diagram labels were lost");
  assert.ok(initial.labels.some((text) => text.includes("predict")), "class diagram labels were lost");
  assert.equal(initial.hasUnsafeElements, false, "unsafe HTML survived Mermaid SVG sanitization");
  assert.deepEqual(initial.unsafeAttributes, [], "event handlers or external links survived Mermaid SVG sanitization");
  assert.equal(await page.evaluate(() => window.__MERMAID_XSS__), false, "Mermaid author input executed script");
  assert.ok(initial.overflow <= 1, `diagram fixture overflowed the mobile viewport by ${initial.overflow}px`);

  const diagnostic = await page.$eval('.diagram-shell[data-diagram-status="error"]', (shell) => ({
    text: shell.textContent,
    source: shell.querySelector("details code")?.textContent || "",
    retry: Boolean(shell.querySelector('[data-diagram-action="retry"]')),
    copy: Boolean(shell.querySelector('[data-diagram-action="copy"]')),
  }));
  assert.match(diagnostic.text, /Diagram syntax needs attention/u);
  assert.match(diagnostic.source, /BROKEN\[/u, "invalid source was not preserved for repair");
  assert.ok(diagnostic.retry && diagnostic.copy, "invalid diagram did not expose retry and copy actions");
  await page.click('[data-diagram-action="retry"]');
  await page.waitForSelector('.diagram-shell[data-diagram-status="error"] .diagram-diagnostic', { timeout: 15_000 });
  assert.equal(await page.evaluate(() => window.__MERMAID_XSS__), false, "retrying an invalid diagram executed author input");

  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await page.waitForFunction((counts) => {
    const current = [...document.querySelectorAll('.diagram-shell[data-diagram-status="rendered"] .mermaid')].map((node) => Number(node.dataset.diagramRenderCount));
    return current.length === counts.length && current.every((count, index) => count > counts[index]);
  }, { timeout: 30_000 }, initial.counts);
  const themed = await page.evaluate(() => ({
    labels: [...document.querySelectorAll('.diagram-shell[data-diagram-status="rendered"] svg')].map((svg) => svg.textContent),
    failures: document.querySelectorAll('.diagram-shell[data-diagram-status="error"] .diagram-diagnostic').length,
    background: getComputedStyle(document.querySelector('.diagram-shell[data-diagram-status="rendered"]')).backgroundColor,
    paper: getComputedStyle(document.documentElement).getPropertyValue("--paper-2").trim(),
  }));
  assert.ok(themed.labels.some((text) => text.includes("Grounded answer")), "theme rerender used generated SVG text instead of the original Mermaid definition");
  assert.ok(themed.labels.some((text) => text.includes("chain rule")), "theme rerender corrupted a non-flowchart diagram");
  assert.equal(themed.failures, 1, "theme rerender converted valid diagrams into failures");
  assert.equal(await page.evaluate(() => window.__MERMAID_XSS__), false, "theme rerender executed author input");

  await page.close();

  // Sizing, on the real reader and teaching mode: a narrow diagram is not
  // enlarged, a wide flowchart is laid out to fit and laid out again when the
  // window changes, and teaching mode's labels sit on its own dark surface.
  const sizing = await browser.newPage();
  attachDiagnostics(sizing, "sizing");
  await sizing.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
  await sizing.setViewport({ width: 1440, height: 900 });
  const drawn = (scope) => sizing.evaluate((selector) => {
    const shell = document.querySelector(`${selector} .diagram-shell`);
    const svg = shell.querySelector("svg");
    const node = shell.querySelector(".mermaid");
    const label = svg.querySelector("text tspan") || svg.querySelector("text");
    return {
      scale: svg.getBoundingClientRect().width / svg.viewBox.baseVal.width,
      overflow: Math.max(node.scrollWidth - node.clientWidth, shell.scrollWidth - shell.clientWidth),
      viewBox: svg.getAttribute("viewBox"),
      ink: getComputedStyle(label).fill,
      surface: getComputedStyle(shell).backgroundColor,
    };
  }, scope);
  const open = async (documentId) => {
    await sizing.goto(`${baseUrl}/#/read/${encodeURIComponent(documentId)}`, { waitUntil: "networkidle2", timeout: 30_000 });
    await sizing.waitForSelector('.reader-layout .diagram-shell[data-diagram-status="rendered"] svg', { timeout: 30_000 });
  };

  await open("notes/part-08-nlp-transformers-llms/02-transformers.md");
  const narrow = await drawn(".reader-layout");
  assert.ok(narrow.scale <= 1.01, `a narrow diagram was enlarged ${narrow.scale.toFixed(2)} times`);
  await sizing.evaluate(() => [...document.querySelectorAll("button")].find((button) => button.textContent.trim() === "Teach").click());
  await sizing.waitForSelector(".teach-mode");
  await sizing.keyboard.press("ArrowRight");
  await sizing.waitForSelector('.teach-mode .diagram-shell[data-diagram-status="rendered"] svg', { timeout: 30_000 });
  const taught = await drawn(".teach-mode");
  const luminance = (colour) => colour.match(/[\d.]+/gu).slice(0, 3).map((value) => value / 255)
    .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  const [light, dark] = [luminance(taught.ink), luminance(taught.surface)].sort((a, b) => b - a);
  assert.ok((light + 0.05) / (dark + 0.05) >= 4.5, `teaching mode draws ${taught.ink} labels on ${taught.surface}`);

  await sizing.goto(`${baseUrl}/__mermaid-audit?mode=sizing`, { waitUntil: "networkidle2", timeout: 30_000 });
  await sizing.waitForFunction(() => document.querySelectorAll('.diagram-shell[data-diagram-status="rendered"] svg').length === 2, { timeout: 30_000 });
  const long = await drawn(".long-surface");
  assert.ok(long.overflow <= 1, `a long flowchart is cut off by ${long.overflow}px`);
  assert.ok(long.scale >= 0.71, `a long flowchart shrank to ${long.scale.toFixed(2)} of its natural size`);
  const shortAt = async (width, wide) => {
    await sizing.setViewport({ width, height: 900 });
    await sizing.waitForFunction((expected) => {
      const box = document.querySelector('.short-surface .diagram-shell[data-diagram-status="rendered"] svg')?.viewBox.baseVal;
      return box && (box.width > box.height) === expected;
    }, { timeout: 30_000 }, wide);
    return drawn(".short-surface");
  };
  const desktop = await shortAt(1440, true);
  const phone = await shortAt(393, false);
  assert.ok(phone.overflow <= 1 && phone.scale >= 0.71, "a flowchart was not laid out again for a phone");
  const widened = await shortAt(1440, true);
  assert.equal(widened.viewBox, desktop.viewBox, "widening the window did not restore the authored layout");

  assert.deepEqual(runtimeErrors, [], `Mermaid browser errors: ${runtimeErrors.join(" | ")}`);
  console.log(`Mermaid UI audit passed. Deferred load requests: ${mermaidRuntimeRequests(deferredRequests).length}; valid diagrams: ${initial.rendered}; safe diagnostics: ${initial.failures}; theme rerenders: ${initial.counts.length}; model diagrams naming an address shown as code: ${resourceReport.addressCode + resourceReport.savedCode}, remote requests: ${trackerRequests.length}.`);
} finally {
  await browser?.close();
  await vite?.close();
  await rm(profileDirectory, { recursive: true, force: true });
}
