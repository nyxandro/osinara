/**
 * Which files a Gmail command may attach (#618).
 *
 * Exports:
 * - `ATTACHMENT_ROUTES`: the four sending commands that take `-a`/`--attach`.
 * - `STAGED_ATTACHMENTS_DIRECTORY`: the folder of the copies the runner puts into the credentialed container.
 * - `MAX_ATTACHMENTS`, `MAX_ATTACHMENT_BYTES`: how many files one letter carries, and how much together.
 * - `isAttachmentFlag`: whether an argument opens an attachment of a sending command.
 * - `attachmentValueProblem`: why a value is neither a file of the chat's folder nor a staged copy, or null.
 * - `attachmentValues`: the attached paths of a checked command's arguments, in order.
 * - `stagedAttachmentPath`, `isStagedAttachmentPath`: the path of a copy and the test for one.
 *
 * The credentialed container holds the live token in its environment, so `/proc/self/environ` or a link in a
 * folder the model writes to would send the token away as an attachment. The model therefore names a file of the
 * chat's folder (`/workspace/<scope>/…`); the application reads it outside the container and hands the runner a copy,
 * which the runner puts into a separate folder of the one-shot container (`/attachments/<n>/<name>`) and makes that
 * folder the program's working directory. The runner accepts only those copies; the program itself also refuses a
 * file outside its working directory. This module imports nothing outside Google's folder: the runner bundles it.
 */
export const ATTACHMENT_ROUTES: ReadonlySet<string> = new Set(["gmail +forward", "gmail +reply", "gmail +reply-all", "gmail +send"]);
export const STAGED_ATTACHMENTS_DIRECTORY = "/attachments";
export const MAX_ATTACHMENTS = 10;
/** Gmail's limit for one letter's files together; the runner's contract holds the same number. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

const ATTACHMENT_FLAGS = new Set(["-a", "--attach"]);
// /workspace/<mount point>/<a relative path without "." or ".." segments>.
const WORKSPACE_FILE = /^\/workspace\/(?:personal|family|group)\/(?:[^/\0]+\/)*[^/\0]+$/u;
// /attachments/<1..10>/<one file name>.
const STAGED_FILE = /^\/attachments\/(?:[1-9]|10)\/[^/\0]+$/u;

function hasDotSegment(path: string): boolean {
  return path.split("/").some((segment) => segment === "." || segment === "..");
}

export function isAttachmentFlag(route: string, argument: string): boolean {
  if (!ATTACHMENT_ROUTES.has(route)) return false;
  return ATTACHMENT_FLAGS.has(argument) || argument.startsWith("--attach=");
}

/** Null when the value is a file the command may attach; otherwise why it may not. */
export function attachmentValueProblem(value: string): string | null {
  if (hasDotSegment(value)) return "путь с . или .. не принимается";
  if (WORKSPACE_FILE.test(value) || STAGED_FILE.test(value)) return null;
  return "вложение берётся только из рабочей папки чата: /workspace/personal/…, /workspace/family/… или /workspace/group/…";
}

/** The values of `-a`/`--attach` in the arguments after a checked sending route, in order. */
export function attachmentValues(route: string, argumentsAfterRoute: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < argumentsAfterRoute.length; index += 1) {
    const argument = argumentsAfterRoute[index]!;
    if (!isAttachmentFlag(route, argument)) continue;
    if (argument.startsWith("--attach=")) {
      values.push(argument.slice("--attach=".length));
      continue;
    }
    values.push(argumentsAfterRoute[index + 1]!);
    index += 1;
  }
  return values;
}

export function stagedAttachmentPath(index: number, name: string): string {
  return `${STAGED_ATTACHMENTS_DIRECTORY}/${index + 1}/${name}`;
}

export function isStagedAttachmentPath(value: string): boolean {
  return STAGED_FILE.test(value) && !hasDotSegment(value);
}
