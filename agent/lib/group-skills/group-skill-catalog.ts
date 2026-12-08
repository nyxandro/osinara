/**
 * The release's built-in skills, and the skill lists Telegram groups hold.
 *
 * Exports:
 * - `GROUP_SAFE_SKILL_NAMES`, `isGroupSafeSkillName`: the code-reviewed built-in skills: `config/skills` and the
 *   `skills/` folders of the loaded connectors (#596), the core's first.
 * - `BuiltInSkillSource`, `BUILT_IN_SKILL_SOURCES`: where each built-in skill's package lives, the text put before
 *   it and whether it works in an external group.
 * - `GroupSafeSkillName`: a skill name a group's list may hold — a built-in skill or one of the
 *   family's own (`family-skills/`).
 * - `parseGroupSkillAllowlist`: fail-closed persisted-policy parser: a malformed or duplicate name
 *   rejects the whole list; whether a name still exists is decided when skills are given out.
 * - `skillRequiresBash`: built-in skills that run scripts.
 * - `skillNeedsConnection`: a connector's skill an external group cannot use.
 * - `EXTERNAL_GROUP_BASE_SKILLS`: the list a newly registered external group starts with.
 *
 * A connector's skill named as a core skill or service skill stops the process at start: it is a build defect.
 */
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { LOADED_CONNECTORS } from "../../connectors/loaded-connectors.js";
import { SKILL_NAME_PATTERN } from "../../runtime/skills/package-validation.js";

const CORE_SKILL_ROOT = resolve("config/skills");
const CORE_SERVICE_SKILL_ROOT = resolve("config/service-skills");

function folderNames(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

const coreNames = folderNames(CORE_SKILL_ROOT);
if (coreNames.length === 0 || coreNames.some((name) => !/^[a-z0-9][a-z0-9-]*$/u.test(name))) {
  throw new Error("AGENT_SKILL_CATALOG_INVALID: Каталог установленных скиллов пуст или повреждён");
}

export interface BuiltInSkillSource {
  /** Whether an external group can use it; a connector's skill can only when the connector says so. */
  readonly externalGroups: boolean;
  readonly preamble: string | null;
  /** The folder holding the skill's own folder. */
  readonly root: string;
}

const coreTaken = new Set([...coreNames, ...folderNames(CORE_SERVICE_SKILL_ROOT)]);
const connectorSkills = LOADED_CONNECTORS.flatMap(({ declaration, folder, runtime, skills }) => skills.map((name) => {
  if (coreTaken.has(name)) {
    throw new Error(`AGENT_CONNECTOR_CORE_NAME_CONFLICT: skill "${name}" of connector "${declaration.name}" is named as a core skill`);
  }
  const source: BuiltInSkillSource = {
    externalGroups: runtime.skillsInExternalGroups === true,
    preamble: runtime.skillPreamble ?? null,
    root: join(folder, "skills"),
  };
  return [name, source] as const;
}));

export const BUILT_IN_SKILL_SOURCES: ReadonlyMap<string, BuiltInSkillSource> = new Map([
  ...coreNames.map((name) => [name, { externalGroups: true, preamble: null, root: CORE_SKILL_ROOT }] as const),
  ...connectorSkills,
]);

export const GROUP_SAFE_SKILL_NAMES = Object.freeze([...BUILT_IN_SKILL_SOURCES.keys()]) as readonly [string, ...string[]];

export type GroupSafeSkillName = string;

// Executable skill dependencies are owner-visible and saved with the group's tool policy.
const BASH_SKILLS = new Set(["agent-browser", "docx", "pdf", "xlsx", "find-docs"]);

/**
 * What a newly registered external group starts with (owner's decision, 18.10.2026): the set his
 * groups had. The skills that run scripts stay out while the group has no Bash.
 */
export const EXTERNAL_GROUP_BASE_SKILLS: readonly string[] = Object.freeze(
  ["agent-browser", "behavior-preferences", "docx", "find-docs", "pdf", "xlsx"],
);
export function skillRequiresBash(name: string): boolean { return BASH_SKILLS.has(name); }

export function skillNeedsConnection(name: string): boolean {
  return BUILT_IN_SKILL_SOURCES.get(name)?.externalGroups === false;
}

export function isGroupSafeSkillName(value: string): boolean {
  return (GROUP_SAFE_SKILL_NAMES as readonly string[]).includes(value);
}

export function parseGroupSkillAllowlist(
  value: unknown,
): ReadonlySet<GroupSafeSkillName> | null {
  if (!Array.isArray(value)) return null;

  // Malformed and duplicate grants indicate corrupt policy rather than a safe partial allowlist.
  const allowed = new Set<GroupSafeSkillName>();
  for (const name of value) {
    if (typeof name !== "string" || !SKILL_NAME_PATTERN.test(name) || allowed.has(name)) return null;
    allowed.add(name);
  }
  return allowed;
}
