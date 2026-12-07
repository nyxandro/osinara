/**
 * The release's built-in skills, read once at process start from `config/skills/` and the loaded connectors'
 * `skills/` folders, each after its connector's preamble.
 *
 * Exports:
 * - `GROUP_SAFE_SKILL_DEFINITIONS`: every built-in skill by name, checked by the same rules as a
 *   family's own skill (`validateSkillPackage`), without the family size limits.
 * - `readSkillPackageFiles`: one packaged skill's files from a release folder.
 *
 * A broken built-in package stops the process at start: it is the release's own content.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { defineSkill, type SkillDefinition } from "../../runtime/skills/definition.js";
import { isSkillServiceFile, validateSkillPackage, type SkillPackageFile } from "../../runtime/skills/package-validation.js";
import { AppError } from "../app-error.js";
import { GOOGLE_WORKSPACE_EXECUTION_GUIDE } from "../google-workspace/google-workspace-skill-instructions.js";
import { BUILT_IN_SKILL_SOURCES, type BuiltInSkillSource, type GroupSafeSkillName } from "./group-skill-catalog.js";

/** A packaged skill's files under `catalogRoot/name`, service files skipped, symbolic links refused. */
export function readSkillPackageFiles(catalogRoot: string, name: string): SkillPackageFile[] {
  const root = join(catalogRoot, name);
  const files: SkillPackageFile[] = [];
  const pending = [""];
  while (pending.length > 0) {
    const relative = pending.pop()!;
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (isSkillServiceFile(path)) continue;
      if (entry.isSymbolicLink()) {
        throw new AppError("AGENT_SKILL_PACKAGE_INVALID", `Скилл ${name} содержит символическую ссылку`);
      }
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) files.push({ content: readFileSync(join(root, path)), path });
    }
  }
  return files;
}

function loadSkill(name: string, source: BuiltInSkillSource): SkillDefinition {
  const validated = validateSkillPackage({ expectedName: name, files: readSkillPackageFiles(source.root, name), limits: null });
  const preamble = name.startsWith("gws-") ? GOOGLE_WORKSPACE_EXECUTION_GUIDE : source.preamble;
  const markdown = preamble === null ? validated.markdown : `${preamble}\n\n${validated.markdown}`;
  return defineSkill({
    description: validated.description,
    files: Object.fromEntries(validated.files.map((file) => [file.path, file.content])),
    markdown,
    ...(validated.license ? { license: validated.license } : {}),
  });
}

export const GROUP_SAFE_SKILL_DEFINITIONS: Readonly<Record<GroupSafeSkillName, SkillDefinition>> =
  Object.fromEntries([...BUILT_IN_SKILL_SOURCES].map(([name, source]) => [name, loadSkill(name, source)]));
