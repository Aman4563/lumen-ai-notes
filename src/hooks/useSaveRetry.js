import { useEffect, useState } from "react";
import { createSaveRetry } from "../lib/saveRetry.js";

/** `attempt` changes when a failed save is due again; a save effect depends on it. */
export function useSaveRetry() {
  const [attempt, setAttempt] = useState(0);
  const [retry] = useState(() => createSaveRetry(() => setAttempt((current) => current + 1)));
  useEffect(() => retry.listen(), [retry]);
  return [retry, attempt];
}
