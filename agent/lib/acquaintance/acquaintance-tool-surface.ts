/**
 * `getting_acquainted` in the private chat of a new person, and nowhere else (#660).
 *
 * Export:
 * - `withAcquaintanceTool`: the surface with the tool while the acquaintance goes on.
 *
 * Resolved before every model step, so the tool is gone from the next one after the person asked to stop. A failed
 * read leaves the turn without it: an ordinary answer matters more.
 */
import type { DynamicResolveContext } from "../../runtime/context.js";
import type { ToolDefinition } from "../../runtime/tool.js";
import { wrapModelFacingTool } from "../model-facing-tool.js";
import gettingAcquainted from "../tools/getting_acquainted.js";
import { resolvePresence } from "../turn-presence.js";
import { acquaintancePersonOf } from "./acquaintance-person.js";
import { acquaintanceRepository } from "./acquaintance-repository.js";

type ToolMap = Readonly<Record<string, ToolDefinition<any, any>>>;

const TOOL = { getting_acquainted: wrapModelFacingTool("getting_acquainted", gettingAcquainted) };

export async function withAcquaintanceTool(
  ctx: Pick<DynamicResolveContext, "channel" | "session">,
  surface: ToolMap,
  repository: Pick<typeof acquaintanceRepository, "load"> = acquaintanceRepository,
): Promise<ToolMap> {
  const person = acquaintancePersonOf(ctx, resolvePresence(ctx));
  if (person === null) return surface;
  try {
    return await repository.load(person, new Date()) === null ? surface : { ...surface, ...TOOL };
  } catch (error) {
    console.error(JSON.stringify({
      code: "AGENT_ACQUAINTANCE_UNAVAILABLE", error: error instanceof Error ? error.message : String(error), where: "tools",
    }));
    return surface;
  }
}
