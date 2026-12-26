/**
 * Whether a schedule's check may look where the agent itself may (#638).
 *
 * Exports:
 * - `createCheckRight`: over a given source of a guest's limits.
 * - `checkMayUse`: whether the tool a check stands in for is open to that family.
 *
 * A check looks only where the tool of that chat may: the owner may have turned it off for a guest, and a check that went on
 * reading the mail or running commands would be wider than what the agent itself can do.
 */
import { loadGuestAccessPolicy } from "../guests/guest-repository.js";

type GuestPolicy = (familyId: string) => Promise<{ readonly active: boolean; readonly disabledTools: ReadonlySet<string> } | null>;
export type CheckRight = (familyId: string, tool: string) => Promise<boolean>;

/** The tool a script check stands in for. */
export const SCRIPT_CHECK_TOOL = "bash";

export function createCheckRight(guestPolicy: GuestPolicy): CheckRight {
  return async (familyId, tool) => {
    const guest = await guestPolicy(familyId);
    return guest === null || (guest.active && !guest.disabledTools.has(tool));
  };
}

export const checkMayUse: CheckRight = createCheckRight((familyId) => loadGuestAccessPolicy(familyId));
