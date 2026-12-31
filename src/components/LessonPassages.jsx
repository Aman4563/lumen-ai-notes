import { useId, useMemo, useRef, useState } from "react";
import { BookOpen, ChevronRight } from "lucide-react";
import { copyText } from "../lib/clipboard.js";
import { LINK_NOTICES, linkTarget } from "../lib/links.js";
import { useMermaidDiagrams } from "../lib/useMermaidDiagrams.js";
import { useRenderedMarkdown } from "../lib/useRenderedMarkdown.js";

// The passage as its lesson's page shows it: the same renderer, which cleans
// the markup, with working diagrams, Copy buttons and links.
const PassageText = ({ passage, onNavigateSource, onNotify }) => {
  const textRef = useRef(null);
  const html = useRenderedMarkdown(passage.markdown);
  // React writes the HTML again for a new object, even with the same HTML in it.
  const markup = useMemo(() => ({ __html: html }), [html]);
  useMermaidDiagrams(textRef, { contentKey: html });

  const handleClick = (event) => {
    const copyButton = event.target.closest(".code-copy");
    if (copyButton) {
      copyText(copyButton.closest(".code-shell")?.querySelector("code")?.innerText || "").then(() => {
        copyButton.textContent = "Copied";
        onNotify?.("Code copied to the clipboard.");
        setTimeout(() => { if (copyButton.isConnected) copyButton.textContent = "Copy"; }, 1_500);
      }, () => onNotify?.("The code could not be copied.", "error"));
      return;
    }
    const link = event.target.closest("a[href]");
    // A link with a scheme is the browser's to follow, as on the lesson page.
    const target = link && linkTarget(passage.documentId, link.getAttribute("href"));
    if (!target) return;
    event.preventDefault();
    if (target.notADocument) onNotify?.(LINK_NOTICES.notADocument, "warning");
    else onNavigateSource?.({ documentId: target.documentId || passage.documentId, anchor: target.anchor });
  };

  return <div className="markdown-body" ref={textRef} onClick={handleClick} dangerouslySetInnerHTML={markup} />;
};

const Passage = ({ passage, startsOpen, onNavigateSource, onNotify }) => {
  const [open, setOpen] = useState(startsOpen);
  const heading = String(passage.section || "").split("›").at(-1).trim() || passage.title;
  return (
    <details className="phone-tutor__passage" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <ChevronRight size={17} aria-hidden="true" />
        <span><strong>{heading}</strong>{heading !== passage.title && <> <small>{passage.title}</small></>}</span>
      </summary>
      {open && <>
        <PassageText passage={passage} onNavigateSource={onNavigateSource} onNotify={onNotify} />
        {onNavigateSource && <button type="button" onClick={() => onNavigateSource(passage, { sourceId: passage.id, anchor: passage.anchor })}><BookOpen size={16} aria-hidden="true" />Open lesson</button>}
      </>}
    </details>
  );
};

/**
 * One turn of On-device Lite's conversation: the passages a question found in
 * the lessons, the best one open. It takes the focus when it arrives, or a
 * status names it, so the conversation's live region doesn't read it out as well.
 */
export default function LessonPassages({ message, downloading, onNavigateSource, onNotify }) {
  const headingId = useId();
  return (
    <article className="phone-tutor__message is-passages" data-message-id={message.id} aria-labelledby={headingId} aria-live="off" tabIndex={-1}>
      <div className="phone-tutor__passages-head"><h3 id={headingId}>From your lessons</h3><small>Passages found by search</small></div>
      {message.passages.map((passage, index) => <Passage passage={passage} startsOpen={index === 0} onNavigateSource={onNavigateSource} onNotify={onNotify} key={passage.id} />)}
      {downloading && <p className="phone-tutor__passages-note">Opening a lesson stops the download.</p>}
    </article>
  );
}
