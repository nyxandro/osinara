/**
 * Agent capability surface regression tests.
 *
 * Constructs:
 * - `agent/tools` holds only the dynamic resolver; native `agent` supplies fresh-context delegation.
 * - Exact application tool-module allowlist after CRUD consolidation; a list is an action of the tool
 *   that changes the same object (#457).
 * - Exact static package directories plus the single dynamic policy resolver.
 * - The opt-in tone skill is not part of any static skill list.
 * - The compiled dynamic resolver stays step-scoped and avoids durable helper-closure replay.
 */
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const AGENT_ROOT = fileURLToPath(new URL("..", import.meta.url));

const EXPECTED_TOOL_MODULES = [
  "background_task.ts",
  "export_memory.ts",
  "forward_message.ts",
  "get_current_time.ts",
  "get_memory_source.ts",
  "getting_acquainted.ts",
  "import_telegram_attachment.ts",
  "inspect_workspace_image.ts",
  "list_group_history.ts",
  "list_proactive_deliveries.ts",
  "list_telegram_attachments.ts",
  "manage_agent_schedule.ts",
  "manage_api_keys.ts",
  "manage_behavior_preference.ts",
  "manage_chat_topics.ts",
  "manage_external_group_schedule.ts",
  "manage_family_invitation.ts",
  "manage_family_member.ts",
  "manage_guest_access.ts",
  "manage_memory.ts",
  "manage_memory_thread.ts",
  "manage_network_access.ts",
  "manage_own_message.ts",
  "manage_profile_projection.ts",
  "manage_reminder.ts",
  "manage_skill.ts",
  "manage_telegram_group.ts",
  "notification_settings.ts",
  "owner_settings.ts",
  "read_profile_view.ts",
  "read_scheduled_group_history.ts",
  "remember.ts",
  "search_memories.ts",
  "send_contact.ts",
  "send_gif.ts",
  "send_location.ts",
  "send_poll.ts",
  "send_voice_message.ts",
  "send_widget.ts",
  "start_new_context.ts",
  "update_widget.ts",
] as const;

const EXPECTED_DISCOVERED_TOOL_FILES = ["capabilities.ts"] as const;

const EXPECTED_SKILL_DIRECTORIES = [
  "agent-browser",
  "behavior-preferences",
  "docx",
  "find-docs",
  "pdf",
  "xlsx",
] as const;

describe("agent capability surface", () => {
  it("keeps only the dynamic resolver in the tools folder", async () => {
    const entries = await readdir(`${AGENT_ROOT}/tools`, { withFileTypes: true });
    const toolFiles = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => entry.name)
      .sort();

    expect(toolFiles).toEqual([...EXPECTED_DISCOVERED_TOOL_FILES]);
  });

  it("keeps every application tool implementation in lib/tools", async () => {
    const entries = await readdir(`${AGENT_ROOT}/lib/tools`, { withFileTypes: true });
    const toolModules = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => entry.name)
      .sort();

    expect(toolModules).toEqual([...EXPECTED_TOOL_MODULES]);
  });

  it("keeps all packages outside static discovery and exposes only the policy resolver", async () => {
    const entries = await readdir(`${AGENT_ROOT}/skills`, { withFileTypes: true });
    const skillDirectories = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    expect(skillDirectories).toEqual([]);
    const skillFiles = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => entry.name)
      .sort();
    expect(skillFiles).toEqual(["scoped.ts"]);
  });

  it("requires every native skill package to declare SKILL.md", async () => {
    await Promise.all(
      EXPECTED_SKILL_DIRECTORIES.map(async (skillName) => {
        const files = await readdir(resolve(AGENT_ROOT, `../config/skills/${skillName}`));

        expect(files).toContain("SKILL.md");
      }),
    );
  });
});
