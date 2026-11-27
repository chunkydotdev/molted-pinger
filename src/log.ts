// One JSON line per event on stderr. Callers pass ids, counts and short reasons.
// Never a key, a token, a resolved URL or a header value.
export type LogSink = (line: string) => void;

let sink: LogSink | null = null;

/** Tests capture log lines with this. `null` restores stderr. */
export function setLogSink(next: LogSink | null): void {
  sink = next;
}

export function log(event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ at: new Date().toISOString(), event, ...fields });
  if (sink) sink(line);
  else process.stderr.write(line + '\n');
}
