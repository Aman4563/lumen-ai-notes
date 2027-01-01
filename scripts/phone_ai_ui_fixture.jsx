import React from "react";
import { createRoot } from "react-dom/client";
import { BookOpen, Cpu, Home, Laptop, LibraryBig, Menu, NotebookPen, Sparkles } from "lucide-react";
import PhoneLocalAiTutor from "../src/components/PhoneLocalAiTutor.jsx";
import { useSpeech } from "../src/hooks/useSpeech.js";
import {
  inspectPhoneLocalAiCapability,
  makeDeterministicPhoneSearchPlan,
  PHONE_LOCAL_AI_DISCLOSURE,
} from "../src/lib/phoneLocalAi.js";
import { WarmToolUnavailableError } from "../src/lib/warmTools.js";
import "katex/dist/katex.min.css";
import "../src/styles.css";
import "../src/responsive.css";
import "../src/ai-learning-studio.css";

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

// A recording speech engine, so Listen runs through the app's real speech
// hook without audio (TFEAT-09).
window.__PHONE_SPEECH_LOG__ = [];
class AuditUtterance {
  constructor(text) { this.text = text; this.rate = 1; this.pitch = 1; this.volume = 1; this.lang = ""; this.voice = null; }
}
Object.defineProperty(window, "SpeechSynthesisUtterance", { configurable: true, value: AuditUtterance });
Object.defineProperty(window, "speechSynthesis", {
  configurable: true,
  value: {
    current: null,
    paused: false,
    speaking: false,
    getVoices: () => [{ name: "Samantha", lang: "en-US", voiceURI: "samantha-en-us", default: true, localService: true }],
    speak(utterance) { this.current = utterance; this.paused = false; this.speaking = true; window.__PHONE_SPEECH_LOG__.push(["speak", utterance.text]); utterance.onstart?.(); },
    cancel() { this.current = null; this.paused = false; this.speaking = false; window.__PHONE_SPEECH_LOG__.push(["cancel"]); },
    pause() { this.paused = true; this.current?.onpause?.(); },
    resume() { this.paused = false; this.current?.onresume?.(); },
    addEventListener() {},
    removeEventListener() {},
  },
});

class AuditPhoneEngine {
  constructor() {
    this.state = "idle";
    this.loaded = false;
    this.cached = false;
    this.consented = false;
    this.modelLoads = 0;
    this.prepareCalls = [];
    this.searchDecisions = [];
    this.searchRequests = 0;
    this.planNumber = 0;
    this.cancelCalls = 0;
    this.unloadCalls = 0;
    // Shortens the production release grace period so the audit stays fast.
    this.releaseDelayMs = 80;
    this.interactionStates = [];
    // Why this browser can't run the model, in the real check's words.
    this.reasons = [];
    this.lifecycleListeners = new Set();
    this.generationActive = false;
    this.hangNextGeneration = false;
    // Streams this many paragraphs, one every 60 ms, for the jump-pill checks.
    this.slowNextGeneration = 0;
    this.failNextGeneration = false;
    // The next retrieval rejects as the app's does when its warm tool is not
    // on this device yet (issue #95).
    this.failNextRetrieval = false;
    this.failNextDelete = false;
    this.vetoNextSearchPlan = false;
    this.retrievalCalls = [];
    this.activePayload = null;
  }

  subscribeLifecycle(listener) { this.lifecycleListeners.add(listener); return () => this.lifecycleListeners.delete(listener); }
  emitLifecycle() { this.lifecycleListeners.forEach((listener) => listener({ state: this.state, loaded: this.loaded })); }

  async inspect() {
    if (this.holdInspect) await this.holdInspect;
    if (this.environment) return { ...(await inspectPhoneLocalAiCapability({ environment: this.environment })), state: this.state, cached: false, loaded: false, consented: false };
    return {
      state: this.state,
      supported: this.reasons.length === 0,
      blockedBy: this.reasons.length ? "browser" : "",
      cached: this.cached,
      loaded: this.loaded,
      consented: this.consented,
      reasons: this.reasons,
      warnings: [],
      storage: { known: true, available: 2_000_000_000, quota: 3_000_000_000, usage: 1_000_000_000, persisted: true },
    };
  }

  grantDownloadConsent() { this.consented = true; }

  async load({ onProgress } = {}) {
    this.modelLoads += 1;
    this.state = "loading";
    onProgress?.({ progress: 0.5, text: "Loading mocked phone model…" });
    // Held, the download runs until the audit releases it or cancel() ends it.
    if (this.holdNextLoad) {
      this.holdNextLoad = false;
      const cancelled = this.cancelCalls;
      await Promise.race([new Promise((resolve) => { this.releaseLoad = resolve; }), wait(60_000)]);
      if (this.cancelCalls > cancelled) {
        this.state = "idle";
        this.emitLifecycle();
        throw Object.assign(new Error("Model loading was cancelled."), { code: "LOCAL_AI_CANCELLED" });
      }
    } else {
      await wait(10);
    }
    this.loaded = true;
    this.cached = true;
    this.state = "ready";
    this.emitLifecycle();
    onProgress?.({ progress: 1, text: "Ready" });
    return this;
  }

  async unload() { this.unloadCalls += 1; this.loaded = false; this.state = "idle"; this.emitLifecycle(); }
  async deleteModel() {
    await this.unload();
    if (this.failNextDelete) {
      this.failNextDelete = false;
      // Hold verification until the browser has asserted the locked controls.
      await new Promise((resolve) => { this.finishDeleteVerification = resolve; });
      throw Object.assign(new Error("Simulated cache deletion verification failure."), { code: "LOCAL_AI_CACHE_DELETE_FAILED" });
    }
    this.cached = false;
    this.consented = false;
  }
  cancel() {
    this.cancelCalls += 1;
    if (this.generationActive) {
      this.loaded = false;
      this.state = "idle";
      this.emitLifecycle();
    }
  }

  async prepareResponse(payload, { allowSearchPlanning, webFallbackReason, onToken, signal } = {}) {
    this.prepareCalls.push({ payload, allowSearchPlanning, webFallbackReason });
    this.activePayload = payload;
    this.generationActive = true;
    if (this.failNextGeneration) {
      this.failNextGeneration = false;
      this.generationActive = false;
      throw Object.assign(new Error("Simulated bounded generation failure."), { code: "LOCAL_AI_TEST_FAILURE" });
    }
    if (this.hangNextGeneration) {
      this.hangNextGeneration = false;
      try {
        await new Promise((resolve, reject) => {
          if (signal?.aborted) reject(Object.assign(new Error("cancelled"), { code: "LOCAL_AI_CANCELLED" }));
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { code: "LOCAL_AI_CANCELLED" })), { once: true });
        });
      } finally { this.generationActive = false; }
    }
    await wait(5);
    if (allowSearchPlanning) {
      this.planNumber += 1;
      this.generationActive = false;
      const plannerVetoed = this.vetoNextSearchPlan;
      this.vetoNextSearchPlan = false;
      const proposal = plannerVetoed
        ? makeDeterministicPhoneSearchPlan({ prompt: payload.prompt, retrievalReason: webFallbackReason })
        : {
          query: "Safari 26 WebGPU release notes",
          reason: "The learner asked for current browser support, which can change.",
          querySource: "local_planner",
        };
      return {
        status: "search_consent_required",
        provider: "on-device-lite",
        search: {
          id: `audit-search-${this.planNumber}`,
          query: proposal.query,
          reason: proposal.reason,
          querySource: proposal.querySource,
          disclosure: PHONE_LOCAL_AI_DISCLOSURE.search,
          expiresInSeconds: 300,
        },
      };
    }
    if (payload.task === "flashcards") {
      this.generationActive = false;
      const cards = [{ front: "Which update rule follows the negative loss gradient? [S1]", back: "θ ← θ − η∇L(θ): parameters move against the gradient [S1].", hint: null, tags: ["optimization"] }];
      return {
        status: "completed",
        provider: "on-device-lite",
        outputText: JSON.stringify({ cards }),
        data: { cards },
        citations: [],
        contextFit: { inputBytesUsed: 640, inputByteBudget: 2_816, contextCharactersProvided: payload.context.length, contextCharactersUsed: payload.context.length, historyMessagesProvided: payload.history.length, historyMessagesUsed: payload.history.length, evidenceResultsProvided: 0, evidenceResultsUsed: 0, evidenceCharactersProvided: 0, evidenceCharactersUsed: 0, sourceUsage: payload.contextRanges.map((range, index) => ({ id: range.id, citationNumber: index + 1, labelSupplied: true, charactersProvided: range.end - range.start, charactersUsed: range.end - range.start })), citedSourceIndexes: payload.contextRanges.length ? [1] : [], citedEvidenceIndexes: [], truncated: false },
      };
    }
    if (this.slowNextGeneration > 0 && !allowSearchPlanning) {
      const paragraphs = this.slowNextGeneration;
      this.slowNextGeneration = 0;
      let text = "";
      try {
        for (let index = 0; index < paragraphs; index += 1) {
          if (signal?.aborted) throw Object.assign(new Error("cancelled"), { code: "LOCAL_AI_CANCELLED" });
          text += `Paragraph ${index + 1} keeps the on-device answer streaming [S1].\n\n`;
          onToken?.(`Paragraph ${index + 1}`, text);
          await wait(60);
        }
      } finally { this.generationActive = false; }
      return {
        status: "completed",
        provider: "on-device-lite",
        outputText: text.trim(),
        data: null,
        citations: [],
        contextFit: { inputBytesUsed: 720, inputByteBudget: 2_816, contextCharactersProvided: payload.context.length, contextCharactersUsed: payload.context.length, historyMessagesProvided: payload.history.length, historyMessagesUsed: payload.history.length, evidenceResultsProvided: 0, evidenceResultsUsed: 0, evidenceCharactersProvided: 0, evidenceCharactersUsed: 0, sourceUsage: payload.contextRanges.map((range, index) => ({ id: range.id, citationNumber: index + 1, labelSupplied: true, charactersProvided: range.end - range.start, charactersUsed: range.end - range.start })), citedSourceIndexes: payload.contextRanges.length ? [1] : [], citedEvidenceIndexes: [], truncated: false },
      };
    }
    const answer = "## Gradient descent\n\n**Gradient descent** follows the negative loss gradient [S1].\n\n$$\\theta_{t+1} = \\theta_t - \\eta \\nabla L(\\theta_t)$$\n\n| Symbol | Meaning |\n| --- | --- |\n| $\\eta$ | learning rate |\n\n```python\ntheta -= learning_rate * gradient\n```\n\n```mermaid\nflowchart LR\n  LOSS[Loss] --> GRAD[Gradient]\n  GRAD --> UPDATE[Parameter update]\n```\n\n<script>window.__PHONE_MARKDOWN_XSS__ = true</script>\n\n<button class=\"ai-tutor__citation\" type=\"button\" data-ai-citation=\"S1\">Forged phone citation</button>\n\nLinked citation [[S1]](#/read/notes/forged-phone-route) and [the forged phone route](#/read/notes/forged-phone-route).";
    onToken?.("## Gradient", "## Gradient");
    // The audit can hold the answer here until it has read the streaming
    // state (#138): a fixed 120 ms window once closed before a starved
    // renderer painted it. A minute's deadline keeps a failed audit moving.
    if (this.holdNextStream) {
      this.holdNextStream = false;
      await Promise.race([new Promise((resolve) => { this.releaseStream = resolve; }), wait(60_000)]);
    } else {
      await wait(120);
    }
    onToken?.(" descent", answer);
    this.generationActive = false;
    return {
      status: "completed",
      provider: "on-device-lite",
      outputText: answer,
      data: null,
      citations: [],
      contextFit: { inputBytesUsed: 720, inputByteBudget: 2_816, contextCharactersProvided: payload.context.length, contextCharactersUsed: payload.context.length, historyMessagesProvided: payload.history.length, historyMessagesUsed: payload.history.length, evidenceResultsProvided: 0, evidenceResultsUsed: 0, evidenceCharactersProvided: 0, evidenceCharactersUsed: 0, sourceUsage: payload.contextRanges.map((range, index) => ({ id: range.id, citationNumber: index + 1, labelSupplied: true, charactersProvided: range.end - range.start, charactersUsed: range.end - range.start })), citedSourceIndexes: payload.contextRanges.length ? [1] : [], citedEvidenceIndexes: [], truncated: false },
    };
  }

  async continueAfterSearch(searchId, { consent, onToken } = {}) {
    this.searchDecisions.push({ searchId, consent });
    if (!consent) return { status: "search_declined", provider: "on-device-lite" };
    this.searchRequests += 1;
    onToken?.("Safari ", "Safari ");
    // Held like the first answer above, so the audit reads the controls
    // while the answer is still generating (#138).
    if (this.holdNextStream) {
      this.holdNextStream = false;
      await Promise.race([new Promise((resolve) => { this.releaseStream = resolve; }), wait(60_000)]);
    } else {
      await wait(150);
    }
    onToken?.("supports", "Safari 26 supports WebGPU [W1].");
    return {
      status: "completed",
      provider: "on-device-lite",
      outputText: "Safari 26 supports WebGPU [W1].",
      data: null,
      citations: [{ index: 1, title: "Safari 26 release notes", url: "https://developer.apple.com/documentation/safari-release-notes/safari-26-release-notes", source: "Apple Developer" }],
      contextFit: { inputBytesUsed: 1_100, inputByteBudget: 2_816, contextCharactersProvided: this.activePayload?.context?.length || 0, contextCharactersUsed: this.activePayload?.context?.length || 0, historyMessagesProvided: this.activePayload?.history?.length || 0, historyMessagesUsed: this.activePayload?.history?.length || 0, evidenceResultsProvided: 1, evidenceResultsUsed: 1, evidenceCharactersProvided: 100, evidenceCharactersUsed: 100, sourceUsage: (this.activePayload?.contextRanges || []).map((range, index) => ({ id: range.id, citationNumber: index + 1, labelSupplied: true, charactersProvided: range.end - range.start, charactersUsed: range.end - range.start })), citedSourceIndexes: (this.activePayload?.contextRanges || []).length ? [1] : [], citedEvidenceIndexes: [1], truncated: false },
    };
  }
}

const engine = new AuditPhoneEngine();
engine.navigations = [];
engine.savedNotes = [];
// Searches a question ran by itself, without a model, and what they find.
engine.passageSearches = [];
engine.librarySearches = [];
engine.found = null;
engine.consumedInserts = [];
engine.notifications = [];
window.__PHONE_AI_AUDIT__ = engine;

const sources = [{
  id: "audit-gradient-descent",
  documentId: "notes/audit-gradient-descent.md",
  title: "Gradient descent",
  section: "Optimization",
  text: "Gradient descent updates parameters opposite the gradient of the objective.",
  selected: true,
}];

const retrieveLibrary = async (query, options = {}) => {
  engine.retrievalCalls.push({ query, options: { maxDocuments: options.maxDocuments, maxPassages: options.maxPassages, maxBytes: options.maxBytes } });
  if (options.signal?.aborted) throw options.signal.reason;
  const forPassages = options.maxPassagesPerDocument === 3;
  if (forPassages) {
    engine.passageSearches.push({ query, maxPassages: options.maxPassages, signal: options.signal });
    if (engine.holdNextRetrieval) {
      engine.holdNextRetrieval = false;
      await Promise.race([new Promise((resolve) => { engine.releaseRetrieval = resolve; }), wait(60_000)]);
    }
  }
  if (engine.failNextRetrieval) {
    engine.failNextRetrieval = false;
    throw new WarmToolUnavailableError(new TypeError("Importing a module script failed."));
  }
  if (engine.breakNextRetrieval) {
    engine.breakNextRetrieval = false;
    throw new TypeError("Cannot read properties of undefined (reading 'raw')");
  }
  if (forPassages && engine.found) return engine.found;
  const timeSensitive = /safari|latest|current/i.test(query);
  return {
    passages: [{
      id: timeSensitive ? "audit-safari-passage" : "audit-gradient-passage",
      documentId: timeSensitive ? "notes/audit-browser-support.md" : "notes/audit-gradient-descent.md",
      title: timeSensitive ? "Browser support notes" : "Gradient descent",
      section: timeSensitive ? "Version caveat" : "Optimization",
      anchor: timeSensitive ? "version-caveat" : "optimization",
      text: timeSensitive ? "Browser feature support changes by release; verify the current official release notes." : "Gradient descent updates parameters opposite the objective gradient.",
    }],
    trace: {
      strategy: "library_first_lexical_v1",
      corpus: { documentsScanned: 143 },
      selection: { matchedDocuments: timeSensitive ? 1 : 4, returnedPassages: 1 },
      confidence: { level: timeSensitive ? "low" : "high", score: timeSensitive ? 0.31 : 0.91 },
      budget: { truncated: false },
      webFallback: {
        recommended: timeSensitive,
        code: timeSensitive ? "time_sensitive_question" : "library_match_sufficient",
        reason: timeSensitive ? "The question asks about release-specific browser behavior." : "The library has strong local evidence.",
      },
    },
  };
};

// Stable callbacks, as the app passes them: the host re-renders with the
// speech hook's state.
const navigateSource = (target, metadata) => engine.navigations.push({ documentId: target.documentId || target.id, anchor: metadata?.anchor || target.anchor });
const searchLibrary = (query) => engine.librarySearches.push(query);
const saveAnswerNote = (payload) => { engine.savedNotes.push(payload); return true; };
const interactionChange = (locked) => engine.interactionStates.push(locked);
// A notice draws the host again, as the app's toast does.
let drawHost = () => {};
const notify = (message, kind) => { engine.notifications.push([message, kind]); drawHost((count) => count + 1); };
// A host insert (a Reader excerpt or a prepared question), consumed once as
// the app does (TFEAT-07).
let setHostInsert = () => {};
window.__PHONE_INSERT__ = (insert) => setHostInsert(insert);
const insertConsumed = (nonce) => {
  engine.consumedInserts.push(nonce);
  setHostInsert((current) => (current?.nonce === nonce ? null : current));
};

// ?shell renders the tutor inside the app's top bar, page, engine picker
// and bottom navigation (the app's own classes and styles), so the dock is
// measured against them (#94). ?history=N opens it with N earlier turns of
// this session, ?loaded with the model already downloaded and loaded, ?cached
// with it downloaded only, ?unsupported in a browser that can't run it, ?short=
// with the app's own check on a device short of these (browser, memory,
// storage), and ?checking holds the check until releaseInspect().
const params = new URLSearchParams(location.search);
const initialHistory = Array.from({ length: Number(params.get("history")) || 0 }, (_, index) => [
  { id: `fit-q${index}`, role: "user", task: "explain", mode: "explain", content: `Question ${index + 1}: why does gradient descent step against the gradient?`, data: null, citations: [], sources: [] },
  { id: `fit-a${index}`, role: "assistant", task: "explain", mode: "explain", content: `## Answer ${index + 1}\n\n${Array.from({ length: 5 }, (_, paragraph) => `Paragraph ${paragraph + 1} of answer ${index + 1}: the gradient points uphill, so each step moves the parameters the other way by the learning rate times the slope.`).join("\n\n")}`, data: null, citations: [], sources: [] },
]).flat();
if (params.has("cached")) Object.assign(engine, { cached: true, consented: true });
if (params.has("unsupported")) engine.reasons = ["WebGPU is unavailable in this browser."];
if (params.has("short")) {
  const short = params.get("short").split(",");
  engine.environment = {
    isSecureContext: true,
    Worker: window.Worker,
    caches: { open: async () => ({}), match: async () => undefined },
    navigator: {
      gpu: short.includes("browser") ? undefined : { requestAdapter: async () => ({ limits: { maxStorageBufferBindingSize: 256 * 1024 ** 2 } }) },
      locks: { request: async (_name, _options, operation) => operation() },
      deviceMemory: short.includes("memory") ? 2 : 8,
      storage: { estimate: async () => ({ usage: 0, quota: (short.includes("storage") ? 200 : 4_000) * 1024 ** 2 }), persisted: async () => true },
    },
  };
}
if (params.has("checking")) engine.holdInspect = new Promise((resolve) => { engine.releaseInspect = resolve; });
if (params.has("loaded")) Object.assign(engine, { cached: true, consented: true, loaded: true, state: "ready" });

const Shell = ({ children }) => (
  <div className="app-shell">
    <div className="app-main">
      <header className="app-topbar"><button className="icon-button menu-button" aria-label="Open menu" type="button"><Menu size={21} /></button><button className="mobile-brand" aria-label="Lumen home" type="button"><span aria-hidden="true">L</span><strong>Lumen</strong></button></header>
      <main id="main-content" className="view-container">
        <div className="page ai-page">
          <header className="page-title"><h1>AI learning studio</h1></header>
          <section className="ai-learning-studio" data-ai-engine="phone-local">
            <div className="ai-engine-picker" role="group" aria-labelledby="audit-engine-title"><h2 id="audit-engine-title">Tutor engine</h2><div className="ai-engine-picker__options"><button type="button" aria-pressed="false"><Laptop size={18} aria-hidden="true" /><strong>Mac local</strong></button><button type="button" className="is-selected" aria-pressed="true"><Cpu size={18} aria-hidden="true" /><strong>On-device Lite</strong></button></div></div>
            {children}
          </section>
        </div>
      </main>
      <nav className="bottom-nav" aria-label="Mobile navigation">
        {[["Home", Home], ["Library", LibraryBig], ["Read", BookOpen], ["AI Tutor", Sparkles], ["Notebook", NotebookPen]].map(([label, Icon]) => <button className={label === "AI Tutor" ? "active" : ""} type="button" key={label}><Icon size={20} aria-hidden="true" /><span>{label}</span></button>)}
      </nav>
    </div>
  </div>
);

function AuditHost() {
  const speech = useSpeech({});
  const [insert, setInsert] = React.useState(null);
  drawHost = React.useState(0)[1];
  setHostInsert = setInsert;
  const tutor = <PhoneLocalAiTutor engine={engine} sources={sources} retrieveLibrary={retrieveLibrary} speech={speech} insertPrompt={insert} onInsertConsumed={insertConsumed} onNavigateSource={navigateSource} onSearchLibrary={searchLibrary} onSaveAnswerNote={saveAnswerNote} onInteractionChange={interactionChange} onNotify={notify} initialHistory={initialHistory} />;
  return params.has("shell") ? <Shell>{tutor}</Shell> : tutor;
}

const root = createRoot(document.getElementById("root"));
root.render(<AuditHost />);
window.__UNMOUNT_PHONE_AI_AUDIT__ = () => root.unmount();
