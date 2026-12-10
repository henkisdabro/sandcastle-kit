// When test/herdr-app-layout.test.ts runs `herdr-app check` a second time: only when the check failed
// because the app stopped the mod's render for running too long (about 50 ms of wall-clock time, with no
// option to raise it), which under a full suite's load is a starved process, not a defect. A thrown error,
// a syntax error, an unknown method or any other message is a defect and is never run again.

/** True for a failed check whose error, the first non-empty line after the app's own `WARN` log lines, is exactly `interrupted`. */
export function retryOnInterrupted(output: string): boolean {
  const lines = output.replace(/\r\n/g, "\n").split("\n");
  if (!lines.some((l) => l.startsWith("check failed: "))) return false;
  const first = lines.find((l) => l.trim() !== "" && !l.startsWith("WARN "));
  return first?.trim() === "interrupted";
}

/**
 * True when the app's checker never started: its job did not connect before the app's own deadline (30 s, with no
 * option to raise it). On a busy machine that is a starved process, not a layout defect, so the layout test skips,
 * saying why (#1057); the release procedure runs `herdr-app check herdr-app` on its own.
 */
export function checkerNeverStarted(output: string): boolean {
  // The app's own line, from its start: the words inside a mod's error or a printed spec are not it.
  return /^herdr-app: isolated checker failed: .*checker job did not connect before its deadline/m.test(output);
}
