/**
 * Interactive provider/model reconfiguration workflow.
 *
 * Exports:
 * - `ConfigCommandDependencies`: the shared conversation, live checks, and the atomic apply boundary.
 * - `runInteractiveConfigCommand`: asks the same questions as the installation and applies the answers.
 */
import { buildModelProviderConfig } from "../../agent/lib/provider-catalog/model-provider-config-builder.js";
import type { ApplyModelConfigurationInput } from "../model-config/contracts.js";
import {
  runModelSetup,
  runVoiceSetup,
  type ModelSetupDependencies,
  type VoiceSetupDependencies,
} from "./model-setup.js";

export interface ConfigCommandDependencies
  extends ModelSetupDependencies, Pick<VoiceSetupDependencies, "validateGroq"> {
  readonly apply: (input: ApplyModelConfigurationInput) => Promise<unknown>;
}

export async function runInteractiveConfigCommand(
  dependencies: ConfigCommandDependencies,
): Promise<unknown> {
  const { apiKey, model, provider, reasoning } = await runModelSetup(dependencies);
  const groqApiKey = await runVoiceSetup({ ...dependencies, purpose: "reconfigure" });
  const config = buildModelProviderConfig(provider, model, reasoning, groqApiKey !== null);
  return await dependencies.apply({
    configBytes: Buffer.from(`${JSON.stringify(config, null, 2)}\n`, "utf8"),
    ...(groqApiKey === null ? {} : { groqApiKey }),
    modelApiKey: apiKey,
  });
}
