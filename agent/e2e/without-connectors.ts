/**
 * Starts the application under test as if no connector were installed (#596): a module hook gives every
 * importer of `agent/connectors/installed.ts` the empty list of `no-installed-connectors.ts`.
 *
 * Loaded with `--import` after `tsx`, before the application's own modules, so the loader never sees the
 * real list. The connectors' folders stay on disk and are simply never imported, as after cutting one out.
 *
 * Test-only.
 */
import { registerHooks } from "node:module";

const INSTALLED = new URL("../connectors/installed.ts", import.meta.url).href;
const EMPTY = new URL("./no-installed-connectors.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    return resolved.url === INSTALLED ? { ...resolved, url: EMPTY } : resolved;
  },
});
