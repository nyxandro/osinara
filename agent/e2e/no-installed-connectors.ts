/**
 * The installed list of an application with no connector (#596), put in place of
 * `agent/connectors/installed.ts` by `without-connectors.ts`.
 *
 * Export:
 * - `INSTALLED_CONNECTORS`: empty.
 *
 * Test-only.
 */
import type { InstalledConnector } from "../connectors/host/contract.js";

export const INSTALLED_CONNECTORS: readonly InstalledConnector[] = [];
