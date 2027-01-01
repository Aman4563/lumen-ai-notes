import { lazy, Suspense, useCallback, useState } from "react";
import { flushSync } from "react-dom";
import { Cpu, Info, Laptop } from "lucide-react";
import { recoverableImport } from "../lib/chunkRecovery.js";
import { questionForLite, readLiteDraft } from "../lib/liteDraft.js";
import { safeLocalStorage } from "../lib/safeStorage.js";
import { TUTOR_BRIDGE_PROMPT_CHARS } from "../lib/tutorBridge.js";
import { openingEngine } from "../lib/tutorEngine.js";
import "../ai-learning-studio.css";

const AiTutor = lazy(() => recoverableImport(() => import("./AiTutor"), "AiTutor"));
const loadPhoneLocalAiTutor = () => recoverableImport(() => import("./PhoneLocalAiTutor"), "PhoneLocalAiTutor");
const PhoneLocalAiTutor = lazy(loadPhoneLocalAiTutor);

export const AI_ENGINE_OPTIONS = Object.freeze([
  {
    id: "mac-local",
    title: "Mac local",
    detail: "For detailed study",
  },
  {
    id: "phone-local",
    title: "On-device Lite",
    detail: "For short questions on this device",
  },
]);

// The engine choice is a per-browser UI preference, not study data: it stays
// out of the profile and backups and survives route changes and reloads.
// Where the browser will not store it, it still survives route changes.
const ENGINE_PREFERENCE_KEY = "lumen.ai.engine.v1";

// Set once the tutor has moved to On-device Lite because this copy has no AI
// server, so that it opens there at once until Lumen is reloaded.
let serverMissing = false;

const engineToOpen = (missing = serverMissing) => openingEngine({ stored: safeLocalStorage.getItem(ENGINE_PREFERENCE_KEY), serverMissing: missing });

const rememberEnginePreference = (engine) => {
  safeLocalStorage.setItem(ENGINE_PREFERENCE_KEY, engine);
};

export default function AiLearningStudio(props) {
  const [engineMode, setEngineModeState] = useState(() => engineToOpen());
  const [interactionLocked, setInteractionLocked] = useState(false);
  // The question the Mac tutor's box held when the studio left it by itself.
  const [handover, setHandover] = useState(null);
  const setEngineMode = useCallback((engine) => {
    setEngineModeState(engine);
    if (engine === "mac-local") setHandover(null);
    rememberEnginePreference(engine);
  }, []);
  // This copy has no AI server, and the learner has chosen no engine: open the
  // one that works here. Its file loads first, while the learner can go on
  // typing. The question box is read only then and both tutors change places in
  // the same step, so no key is lost. The question goes below one that
  // On-device Lite still keeps; too long for its box, it stays where it is. No
  // choice is stored: only a press is one. Resolves to true when the tutor moved.
  const openLiteInstead = useCallback(async (readQuestion) => {
    if (engineToOpen(true) !== "phone-local") return false;
    let Tutor;
    try { Tutor = (await loadPhoneLocalAiTutor()).default; } catch { return false; }
    const moved = readQuestion();
    const question = moved && questionForLite(moved, readLiteDraft());
    if (!question || question.prompt.length > TUTOR_BRIDGE_PROMPT_CHARS || engineToOpen(true) !== "phone-local") return false;
    serverMissing = true;
    flushSync(() => {
      setHandover({ ...question, Tutor });
      setEngineModeState("phone-local");
    });
    return true;
  }, []);
  const LiteTutor = handover?.Tutor || PhoneLocalAiTutor;

  return (
    <section className="ai-learning-studio" data-ai-engine={engineMode}>
      {/* One line: a segmented control, with the engine notes behind a
          disclosure, so the tutor itself starts near the top of a phone. */}
      <div className="ai-engine-picker" role="group" aria-labelledby="ai-engine-picker-title">
        <h2 id="ai-engine-picker-title">Tutor engine</h2>
        <div className="ai-engine-picker__options">
          {AI_ENGINE_OPTIONS.map((option) => {
            const selected = engineMode === option.id;
            const Icon = option.id === "mac-local" ? Laptop : Cpu;
            return (
              <button
                key={option.id}
                type="button"
                className={selected ? "is-selected" : ""}
                aria-pressed={selected}
                data-ai-engine-option={option.id}
                disabled={interactionLocked}
                onClick={() => { if (!interactionLocked) setEngineMode(option.id); }}
              >
                <Icon size={18} aria-hidden="true" />
                <strong>{option.title}</strong><span className="visually-hidden">, {option.detail.toLocaleLowerCase()}</span>
              </button>
            );
          })}
        </div>
        <details className="ai-engine-picker__note">
          <summary><Info size={18} aria-hidden="true" /><span>About the engines</span></summary>
          <p>Mac local uses Ollama on your Mac and suits detailed study. On-device Lite uses a smaller model on this device for short questions and asks before downloading about 710 MB. Its conversation clears on reload. Neither engine uses a paid model API.</p>
        </details>
      </div>

      {engineMode === "mac-local" ? (
        <Suspense fallback={<div className="view-loading" role="status">Opening the Mac-local tutor…</div>}>
          <AiTutor {...props} onInteractionChange={setInteractionLocked} onUseOnDevice={() => setEngineMode("phone-local")} onNoServer={openLiteInstead} />
        </Suspense>
      ) : (
        <Suspense fallback={<div className="view-loading" role="status">Opening the on-device workspace…</div>}>
          <LiteTutor
            initialPrompt={handover?.prompt}
            initialModeId={handover?.modeId}
            initialInserted={handover?.inserted}
            initialFocus={handover?.focused}
            initialSelection={handover && [handover.selectionStart, handover.selectionEnd]}
            sources={props.sources}
            insertPrompt={props.insertPrompt}
            onInsertConsumed={props.onInsertConsumed}
            retrieveLibrary={props.retrieveLibrary}
            initialHistory={props.phoneSessionHistory}
            onHistoryChange={props.onPhoneSessionHistoryChange}
            onNavigateSource={props.onNavigateSource}
            onSearchLibrary={props.onSearchLibrary}
            onCreateFlashcardDrafts={props.onCreateFlashcardDrafts}
            onSaveAnswerNote={props.onSaveAnswerNote}
            speech={props.speech}
            onNotify={props.onNotify}
            onInteractionChange={setInteractionLocked}
          />
        </Suspense>
      )}
    </section>
  );
}
