/**
 * The release's service skills: procedures the model loads before using a tool it rarely needs.
 *
 * Exports:
 * - `SKILL_MANAGER_NAME`, `isServiceSkillName`: the reserved names; a family skill cannot take one.
 * - `isServiceSkillOf`: whether a name is a service skill of the given trust zone.
 * - `serviceSkillsFor`: the service skills of one turn, from its trust zone and its tool surface.
 *
 * A service skill exists in a turn exactly when the turn has one of its tools: the descriptor of the
 * tool says to load it, and the mode block keeps only when to reach for it. Each skill belongs to the
 * trust zones its text describes, so an external group never reads the family's procedures. Every
 * package is read once at process start from `config/service-skills/` and the loaded connectors'
 * `service-skills/` folders (#596), checked by the same rules as any other skill; a broken package stops the
 * process at start. A connector's tools may be dynamic, so the turn's final tool set decides.
 */
import { join, resolve } from "node:path";

import { LOADED_CONNECTORS } from "../../connectors/loaded-connectors.js";
import { defineSkill, type SkillDefinition } from "../../runtime/skills/definition.js";
import { validateSkillPackage } from "../../runtime/skills/package-validation.js";
import type { ConversationEnvironment } from "../conversation-environment.js";
import { isGroupSafeSkillName } from "../group-skills/group-skill-catalog.js";
import { readSkillPackageFiles } from "../group-skills/group-skill-definitions.js";

export const SKILL_MANAGER_NAME = "skill-manager";
const SERVICE_SKILL_ROOT = resolve("config/service-skills");

interface ServiceSkill {
  readonly environments: ReadonlySet<ConversationEnvironment>;
  readonly name: string;
  /** The folder holding the skill's own folder. */
  readonly root: string;
  readonly tools: readonly string[];
}

const TRUSTED: ReadonlySet<ConversationEnvironment> = new Set(["private", "family"]);

const CORE_SERVICE_SKILLS: readonly Omit<ServiceSkill, "root">[] = [
  { environments: new Set(["private"]), name: SKILL_MANAGER_NAME, tools: ["manage_skill"] },
  { environments: TRUSTED, name: "schedules", tools: ["manage_reminder", "manage_agent_schedule"] },
  { environments: new Set(["external"]), name: "group-reminders", tools: ["manage_reminder"] },
  { environments: new Set(["private", "family", "external"]), name: "voice-replies", tools: ["send_voice_message"] },
  // The owner's administration is one door (#459); its procedures come with it.
  { environments: new Set(["private"]), name: "group-admin", tools: ["owner_settings"] },
  { environments: new Set(["private"]), name: "api-keys", tools: ["owner_settings"] },
  { environments: new Set(["private", "family", "external"]), name: "delegation", tools: ["agent"] },
  // Widgets work only in the private chat with the bot for now (#468).
  { environments: new Set(["private"]), name: "widgets", tools: ["send_widget", "update_widget"] },
];

const coreNames = new Set(CORE_SERVICE_SKILLS.map((skill) => skill.name));

// A connector's procedure comes from its `service-skills/` folder; one named as a core skill stops the start.
const SERVICE_SKILLS: readonly ServiceSkill[] = [
  ...CORE_SERVICE_SKILLS.map((skill) => ({ ...skill, root: SERVICE_SKILL_ROOT })),
  ...LOADED_CONNECTORS.flatMap(({ declaration, folder, runtime }) => (runtime.serviceSkills ?? []).map((skill) => {
    if (coreNames.has(skill.name) || isGroupSafeSkillName(skill.name)) {
      throw new Error(`AGENT_CONNECTOR_CORE_NAME_CONFLICT: service skill "${skill.name}" of connector "${declaration.name}" is named as a core skill`);
    }
    return { ...skill, root: join(folder, "service-skills") };
  })),
];

function loadServiceSkill({ name, root }: ServiceSkill): SkillDefinition {
  const validated = validateSkillPackage({ expectedName: name, files: readSkillPackageFiles(root, name), limits: null });
  return defineSkill({
    description: validated.description,
    files: Object.fromEntries(validated.files.map((file) => [file.path, file.content])),
    markdown: validated.markdown,
  });
}

const DEFINITIONS: Readonly<Record<string, SkillDefinition>> = Object.fromEntries(
  SERVICE_SKILLS.map((skill) => [skill.name, loadServiceSkill(skill)]),
);

export function isServiceSkillName(name: string): boolean {
  return Object.hasOwn(DEFINITIONS, name);
}

export function isServiceSkillOf(environment: ConversationEnvironment, name: string): boolean {
  return SERVICE_SKILLS.some((skill) => skill.name === name && skill.environments.has(environment));
}

export function serviceSkillsFor(
  environment: ConversationEnvironment,
  toolNames: ReadonlySet<string>,
): Record<string, SkillDefinition> {
  return Object.fromEntries(SERVICE_SKILLS
    .filter((skill) => skill.environments.has(environment) && skill.tools.some((tool) => toolNames.has(tool)))
    .map((skill) => [skill.name, DEFINITIONS[skill.name]!]));
}
