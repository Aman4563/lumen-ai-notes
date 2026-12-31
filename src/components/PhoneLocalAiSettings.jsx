import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Cpu, Database, Download, LoaderCircle, ShieldCheck, Square, Trash2 } from "lucide-react";
import {
  getPhoneLocalAiEngine,
  PHONE_LOCAL_AI_DISCLOSURE,
  PHONE_LOCAL_MODEL,
  phoneModelCannotRun,
} from "../lib/phoneLocalAi.js";
import { learnerErrorText } from "../lib/learnerError.js";
import "../phone-local-ai.css";

const formatBytes = (value) => {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
};

const MODEL_SIZE = formatBytes(PHONE_LOCAL_MODEL.approximateDownloadBytes);
// Rounded up: less than the check asks for would not do.
const SPACE_NEEDED = `${(Math.ceil(PHONE_LOCAL_MODEL.minimumFreeStorageBytes / 1024 ** 3 * 10) / 10).toFixed(1)} GB`;
// Why there are no written answers, by the kind of shortage the check found.
const CANNOT_RUN = Object.freeze({
  browser: ["Not in this browser", "This browser can't run the small model, so there are no written answers here. Finding passages in your lessons works."],
  memory: ["Not on this device", "This device has too little memory for the small model, so there are no written answers here. Finding passages in your lessons works."],
  storage: ["Needs space", `This browser has too little free storage for the small model. Free about ${SPACE_NEEDED} and reload to get written answers. Finding passages in your lessons works.`],
});
// On a phone the download would fill the first screen, so it waits behind
// one line there.
const PHONE_WIDTH = "(max-width: 719px)";

const initialStatus = Object.freeze({ state: "checking", cached: false, loaded: false, consented: false, supported: false, reasons: [], warnings: [], storage: {} });

/**
 * Isolated settings surface. It intentionally does not select an AI provider;
 * App/AiTutor own that product decision. Pass the same engine instance to the
 * tutor adapter so this panel and the tutor share one worker/model lifecycle.
 */
export default function PhoneLocalAiSettings({ engine: providedEngine, onNotify, onStatusChange, interactionBusy = false }) {
  const engine = useMemo(() => providedEngine || getPhoneLocalAiEngine(), [providedEngine]);
  const mounted = useRef(true);
  const operationRef = useRef(false);
  const [status, setStatus] = useState(initialStatus);
  const [progress, setProgress] = useState({ progress: 0, text: "" });
  const [consentChecked, setConsentChecked] = useState(false);
  const [error, setError] = useState("");
  const [operationState, setOperationState] = useState("");
  // Decided once: turning the phone closes nothing the learner opened.
  const [offerOpen, setOfferOpen] = useState(() => !window.matchMedia(PHONE_WIDTH).matches);
  // Download & load and Cancel take each other's place in the page, and the
  // focus follows from the one that was pressed.
  const loadButtonRef = useRef(null);
  const cancelButtonRef = useRef(null);
  const focusNextRef = useRef(null);
  useLayoutEffect(() => {
    const button = focusNextRef.current?.current;
    if (!button || button.disabled) return;
    focusNextRef.current = null;
    if (document.activeElement === document.body) button.focus({ preventScroll: true });
  });

  const publish = useCallback((next) => {
    if (!mounted.current) return;
    setStatus(next);
    onStatusChange?.(next);
  }, [onStatusChange]);

  const refresh = useCallback(async ({ clearError = true } = {}) => {
    if (clearError) setError("");
    try { publish({ ...(await engine.inspect()), state: engine.state }); }
    catch (cause) {
      if (!mounted.current) return;
      setError(learnerErrorText(cause, "On-device AI compatibility could not be checked."));
      publish({ ...initialStatus, state: "error" });
    }
  }, [engine, publish]);

  useEffect(() => {
    mounted.current = true;
    refresh();
    const unsubscribe = engine.subscribeLifecycle?.(() => {
      if (!operationRef.current) void refresh();
    });
    return () => {
      unsubscribe?.();
      mounted.current = false;
      if (engine.state === "loading") engine.cancel?.();
    };
  }, [engine, refresh]);

  const load = async () => {
    if (operationRef.current) return;
    operationRef.current = true;
    setOperationState("loading");
    setError("");
    if (!status.cached && !status.consented) {
      if (!consentChecked) {
        setError("Confirm the one-time model download before continuing.");
        operationRef.current = false;
        setOperationState("");
        return;
      }
      try { engine.grantDownloadConsent(); }
      catch (cause) { setError(learnerErrorText(cause, "Download consent could not be stored on this device.")); operationRef.current = false; setOperationState(""); return; }
    }
    focusNextRef.current = cancelButtonRef;
    publish({ ...status, state: "loading", consented: true });
    try {
      await engine.load({ onProgress: (next) => mounted.current && setProgress(next) });
      if (!mounted.current) return;
      onNotify?.("On-device Lite is loaded. Prompts can now run locally on this device.");
      await refresh();
    } catch (cause) {
      if (!mounted.current) return;
      focusNextRef.current = loadButtonRef;
      await refresh({ clearError: false });
      setError(learnerErrorText(cause, "The phone model could not be loaded."));
    } finally { operationRef.current = false; setOperationState(""); }
  };

  const cancel = async () => {
    engine.cancel();
    setProgress({ progress: 0, text: "" });
    onNotify?.("On-device model loading or generation cancelled.", "warning");
    await refresh();
  };

  const unload = async () => {
    if (operationRef.current) return;
    operationRef.current = true;
    setOperationState("releasing");
    setError("");
    publish({ ...status, state: "releasing" });
    try {
      await engine.unload();
      onNotify?.("On-device model released from memory. Its downloaded files remain cached.");
      await refresh();
    } catch (cause) { await refresh({ clearError: false }); setError(learnerErrorText(cause, "The model could not be released.")); }
    finally { operationRef.current = false; setOperationState(""); }
  };

  const remove = async () => {
    if (operationRef.current) return;
    if (!window.confirm(`Delete the ${MODEL_SIZE} on-device model cache? It must be downloaded again to use On-device Lite.`)) return;
    operationRef.current = true;
    setOperationState("deleting");
    setError("");
    publish({ ...status, state: "deleting" });
    try {
      await engine.deleteModel();
      setConsentChecked(false);
      onNotify?.("On-device model files and their download consent were removed.");
      await refresh();
    } catch (cause) {
      await refresh({ clearError: false });
      setError(learnerErrorText(cause, "The model cache could not be deleted."));
    } finally { operationRef.current = false; setOperationState(""); }
  };

  const busy = status.state === "checking" || status.state === "loading" || status.state === "releasing" || status.state === "deleting";
  const controlsBusy = busy || Boolean(operationState) || interactionBusy;
  const displayState = operationState || status.state;
  const storageAvailable = Number(status.storage?.available) || 0;
  const cannotRun = phoneModelCannotRun(status) ? CANNOT_RUN[status.blockedBy] || CANNOT_RUN.browser : null;
  const canLoad = status.supported && !status.loaded && status.state !== "loading";
  const needsDownload = canLoad && !status.cached;
  const loadButton = canLoad && <button type="button" className="button primary" ref={loadButtonRef} onClick={load} disabled={controlsBusy || (needsDownload && !status.consented && !consentChecked)}><Download size={16} />{status.cached ? "Load model" : `Download & load (~${MODEL_SIZE})`}</button>;
  const stayNote = <p className="phone-local-ai-stay">Stay on this page until the download has finished.</p>;
  // The card keeps only what the next step needs above the chat (#94): once
  // the model is loaded it is one line (model, Manage). The model's
  // facts, device notes, privacy notes and the memory and file controls sit
  // behind the disclosure.
  return (
    <section className="phone-local-ai" aria-labelledby="phone-local-ai-title">
      <div className="phone-local-ai-heading">
        <span className="phone-local-ai-icon" aria-hidden="true"><Cpu size={20} /></span>
        <span><strong id="phone-local-ai-title">On-device Lite</strong><small>Built with Llama · {PHONE_LOCAL_MODEL.label}</small></span>
        <span className={`phone-local-ai-badge ${status.loaded ? "ready" : status.supported ? "available" : cannotRun ? "absent" : "blocked"}`}>
          {displayState === "deleting" ? "Deleting" : displayState === "releasing" ? "Releasing" : status.loaded ? "Loaded" : displayState === "checking" ? "Checking" : status.supported ? "Available" : cannotRun ? cannotRun[0] : "Unsupported"}
        </span>
      </div>

      {/* Beside the heading while closed, so it comes next in the Tab order;
          opened, its notes take a full row under the heading. */}
      <details className="phone-local-ai-more">
        <summary>{status.loaded ? "Manage" : "Details"}</summary>
        <p className="phone-local-ai-copy">Free, no key needed. {PHONE_LOCAL_AI_DISCLOSURE.inference} {PHONE_LOCAL_AI_DISCLOSURE.limitations}</p>
        <dl className="phone-local-ai-facts">
          <div><dt>Model</dt><dd>{PHONE_LOCAL_MODEL.label}</dd></div>
          <div><dt>First download</dt><dd>about {MODEL_SIZE}</dd></div>
          <div><dt>GPU memory</dt><dd>about {formatBytes(PHONE_LOCAL_MODEL.approximateGpuMemoryBytes)} + overhead</dd></div>
          <div><dt>Context</dt><dd>{PHONE_LOCAL_MODEL.contextWindowTokens.toLocaleString()} tokens</dd></div>
          {status.storage?.known && <div><dt>Browser headroom</dt><dd>{formatBytes(storageAvailable)}</dd></div>}
        </dl>
        {status.supported && status.warnings?.length > 0 && <div className="phone-local-ai-message"><strong>Device and storage notes</strong><ul>{status.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul></div>}
        {(status.loaded || status.cached || status.consented || status.state === "error") && <div className="phone-local-ai-actions">
          {status.loaded && <button type="button" className="button ghost" onClick={unload} disabled={controlsBusy}><Square size={15} /> Release memory</button>}
          {(status.cached || status.consented || status.state === "error") && <button type="button" className="button ghost" onClick={remove} disabled={controlsBusy}><Trash2 size={16} /> Clear model files</button>}
        </div>}
        <div className="phone-local-ai-privacy"><ShieldCheck size={17} /><span><strong>Local answers need no repeated consent.</strong> A separate approval appears only when an exact live-search query would leave this device. Only <code>/api/local-search</code> may be called.</span></div>
        <div className="phone-local-ai-privacy"><Database size={17} /><span>Model files use this site's browser cache. “Clear model files” removes them without touching lessons, notes, reviews, or whiteboards.</span></div>
      </details>

      {/* Nothing is broken: a question still finds passages in the lessons. */}
      {cannotRun && <div className="phone-local-ai-note">
        <p>{cannotRun[1]}</p>
        <details><summary>Why not?</summary><ul>{status.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul></details>
      </div>}

      {needsDownload && <details className="phone-local-ai-offer" open={offerOpen} onToggle={(event) => setOfferOpen(event.currentTarget.open)}>
        <summary><ChevronRight size={17} aria-hidden="true" /><span>Want a written answer? Load a small model (about {MODEL_SIZE})</span></summary>
        {!status.consented && <label className="phone-local-ai-consent">
          <input type="checkbox" checked={consentChecked} disabled={controlsBusy} onChange={(event) => setConsentChecked(event.target.checked)} />
          <span><strong>I approve this one-time large download.</strong><small>{PHONE_LOCAL_AI_DISCLOSURE.download} This approval is remembered for this model in this browser until you clear its files; it is not requested for every local answer.</small></span>
        </label>}
        {stayNote}
        <div className="phone-local-ai-actions">{loadButton}</div>
      </details>}

      {status.state === "loading" && (
        <div className="phone-local-ai-progress" aria-live="polite">
          <div><span>{progress.text || "Preparing the on-device model…"}</span><strong>{Math.round((progress.progress || 0) * 100)}%</strong></div>
          <progress value={progress.progress || 0} max="1">{Math.round((progress.progress || 0) * 100)}%</progress>
        </div>
      )}
      {status.state === "loading" && !status.cached && stayNote}

      {error && <p className="phone-local-ai-error" role="alert">{error}</p>}

      {((canLoad && !needsDownload) || ["checking", "loading"].includes(status.state)) && <div className="phone-local-ai-actions">
        {!needsDownload && loadButton}
        {status.state === "loading" && <button type="button" className="button danger" ref={cancelButtonRef} onClick={cancel}><Square size={15} /> Cancel</button>}
        {status.state === "checking" && <span className="phone-local-ai-working"><LoaderCircle className="spin" size={16} /> Checking WebGPU and cache…</span>}
      </div>}
    </section>
  );
}
