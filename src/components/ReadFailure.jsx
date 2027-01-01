/** Shown instead of an empty workspace or board when stored work could not be
 * read. Nothing is saved while it shows. `failures` counts the failed tries. */
export default function ReadFailure({ failures, trying, onRetry, heading: Heading = "h1", children }) {
  const status = trying ? "Reading your saved work…" : failures > 1 ? "Your saved work still could not be read." : "";
  return <div className="read-failure">
    <div role="alert"><Heading>Your saved work could not be read. <span>Nothing was changed.</span></Heading></div>
    {children}
    <button className="button primary" onClick={() => { if (!trying) onRetry(); }} aria-disabled={trying} type="button">Try again</button>
    <p className="read-failure-status" role="status">{status}</p>
  </div>;
}
