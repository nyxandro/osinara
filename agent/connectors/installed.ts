/**
 * The installed connectors (#596): the only place outside the connectors' folders that names them.
 *
 * Export:
 * - `INSTALLED_CONNECTORS`: each connector's declaration and a literal `import()` of its runtime.
 *
 * Adding a connector is its folder and one line here; removing it is deleting both. The `import()` path
 * stays a string literal so both `tsc` and `esbuild` see the module.
 */
import type { InstalledConnector } from "./host/contract.js";

export const INSTALLED_CONNECTORS: readonly InstalledConnector[] = [];
