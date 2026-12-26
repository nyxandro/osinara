/**
 * Technical text of a failure, once it has been explained in words.
 *
 * Exports:
 * - `failureText`: every message of the error chain and what the failed command wrote to stderr.
 * - `technicalCause`: that text as a plain error. The screen shows each `InstallerError` of a chain and
 *   takes the innermost code, so a wrapped `HostCommandError` would replace the explanation with
 *   "command finished with code 100".
 */
import { HostCommandError } from "../process-runner.js";

export function failureText(error: unknown): string {
  const parts: string[] = [];
  const visited = new Set<unknown>();
  for (let current = error; current instanceof Error && !visited.has(current); current = current.cause) {
    visited.add(current);
    parts.push(current.message);
    if (current instanceof HostCommandError && current.stderr !== "") parts.push(current.stderr);
  }
  return parts.length === 0 ? String(error) : parts.join("\n");
}

export function technicalCause(error: unknown): Error {
  return new Error(failureText(error));
}
