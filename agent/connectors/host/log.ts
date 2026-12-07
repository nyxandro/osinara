/**
 * A connector's structured log lines (#596).
 *
 * Export:
 * - `connectorLog(name)`: `info`, `warn` and `error`, each one JSON line with a stable `code` and the
 *   connector's name, so the hub's alerts and a reader of the log find every connector the same way.
 *   Secrets never go into the fields.
 * - `errorCauseFields`: the core's safe fields of an error and its causes, for a log line.
 */
export { errorCauseFields } from "../../lib/error-cause.js";

type Fields = Readonly<Record<string, unknown>>;

export function connectorLog(connector: string) {
  const line = (code: string, fields: Fields) => JSON.stringify({ ...fields, code, connector });
  return {
    error(code: string, fields: Fields = {}): void {
      console.error(line(code, fields));
    },
    info(code: string, fields: Fields = {}): void {
      console.info(line(code, fields));
    },
    warn(code: string, fields: Fields = {}): void {
      console.warn(line(code, fields));
    },
  };
}
