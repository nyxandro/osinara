/**
 * The installed connectors (#596): the only place outside the connectors' folders that names them.
 *
 * Export:
 * - `INSTALLED_CONNECTORS`: each connector's declaration and a literal `import()` of its runtime.
 *
 * Adding a connector is its folder and one line here; removing it is deleting both. The `import()` path
 * stays a string literal so both `tsc` and `esbuild` see the module.
 */
import { BITRIX24_DECLARATION } from "./bitrix24/connector.js";
import { GOOGLE_DECLARATION } from "./google/connector.js";
import type { InstalledConnector } from "./host/contract.js";

export const INSTALLED_CONNECTORS: readonly InstalledConnector[] = [
  { declaration: GOOGLE_DECLARATION, folder: "agent/connectors/google", runtime: () => import("./google/runtime.js") },
  { declaration: BITRIX24_DECLARATION, folder: "agent/connectors/bitrix24", runtime: () => import("./bitrix24/runtime.js") },
];
