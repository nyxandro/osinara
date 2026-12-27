/**
 * The conversation header OpenCode Go requires on every request.
 *
 * Exports:
 * - `conversationOptions`: names the conversation of a model call for the transport.
 * - `takeOpenCodeSession`: the header for that call, and its options without our own entry.
 * - `isOpenCodeTransport`: whether a transport talks to OpenCode.
 *
 * Go answers 400 `MissingSessionID` before it even checks the key, and routes a conversation to a warm
 * prompt cache by this value (https://opencode.ai/docs/console/harnesses, checked 2026-12-24). Calls
 * outside a conversation, a question about an image or the installer's check, share one id per process.
 */
import { randomUUID } from "node:crypto";

import type { SharedV4ProviderOptions } from "@ai-sdk/provider";

import type { AgentModelTransport } from "./model-provider-config-schema.js";

const HEADER = "x-opencode-session";
const OPTIONS_KEY = "osinara";
const PROCESS_SESSION = randomUUID();

export function isOpenCodeTransport({ baseUrl }: Pick<AgentModelTransport, "baseUrl">): boolean {
  return new URL(baseUrl).hostname === "opencode.ai";
}

export function conversationOptions(sessionId: string): SharedV4ProviderOptions {
  return { [OPTIONS_KEY]: { conversation: sessionId } };
}

export function takeOpenCodeSession(options: SharedV4ProviderOptions | undefined): {
  headers: Record<string, string>;
  providerOptions: SharedV4ProviderOptions;
} {
  const { [OPTIONS_KEY]: own, ...providerOptions } = options ?? {};
  const conversation = typeof own?.conversation === "string" ? own.conversation : PROCESS_SESSION;
  return { headers: { [HEADER]: `ses_${conversation}` }, providerOptions };
}
