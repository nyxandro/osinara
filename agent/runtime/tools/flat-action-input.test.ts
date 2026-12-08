/**
 * `flatActionInput`: a tool's actions as one flat object for the model, checked by the exact union.
 *
 * Constructs covered:
 * - The model sees one object whose properties carry their types: the model hub converts a call's values by them.
 * - Each action still takes exactly its own fields, with their own requirements.
 * - Every field names the actions that take it and where it is required; a field two actions describe differently
 *   is described once per action; a field two actions type differently stops the tool from being built.
 */
import { asSchema } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { flatActionInput } from "./flat-action-input.js";

const canRead = z.boolean().describe("Members see the chat");
const actions = z.discriminatedUnion("action", [
  z.object({ action: z.literal("status") }).strict(),
  z.object({ action: z.literal("link"), canRead, chat: z.string().describe("The chat to link") }).strict(),
  z.object({ action: z.literal("update"), canRead, limit: z.number().int().optional().describe("How many") }).strict(),
]);

async function modelSchema(schema: z.ZodType): Promise<Record<string, unknown>> {
  return await asSchema(schema).jsonSchema as Record<string, unknown>;
}

describe("flatActionInput", () => {
  it("shows the model one object whose fields keep their types", async () => {
    const schema = await modelSchema(flatActionInput(actions));

    expect(schema).not.toHaveProperty("oneOf");
    expect(schema).not.toHaveProperty("anyOf");
    expect(schema).toMatchObject({
      additionalProperties: false,
      properties: {
        action: { enum: ["status", "link", "update"], type: "string" },
        canRead: { description: "link (required), update (required): Members see the chat", type: "boolean" },
        chat: { description: "link (required): The chat to link", type: "string" },
        limit: { description: "update: How many", type: "integer" },
      },
      required: ["action"],
      type: "object",
    });
  });

  it("takes each action with exactly its own fields", () => {
    const input = flatActionInput(actions);

    expect(input.parse({ action: "link", canRead: false, chat: "chat5" })).toEqual({ action: "link", canRead: false, chat: "chat5" });
    expect(input.parse({ action: "status" })).toEqual({ action: "status" });
    expect(input.safeParse({ action: "link", canRead: "false", chat: "chat5" }).success).toBe(false);
    expect(input.safeParse({ action: "link", canRead: true }).success).toBe(false);
    expect(input.safeParse({ action: "status", canRead: true }).success).toBe(false);
    expect(input.safeParse({ action: "unlink" }).success).toBe(false);
  });

  it("names the actions that take a field, even one without a description", async () => {
    const bare = z.discriminatedUnion("action", [
      z.object({ action: z.literal("a"), id: z.string() }).strict(),
      z.object({ action: z.literal("b"), id: z.string().optional() }).strict(),
    ]);

    const schema = await modelSchema(flatActionInput(bare));

    expect(schema).toMatchObject({ properties: { id: { description: "a (required), b", type: "string" } } });
  });

  it("describes a field per action when the actions describe it differently", async () => {
    const texts = z.discriminatedUnion("action", [
      z.object({ action: z.literal("send"), text: z.string().describe("The message") }).strict(),
      z.object({ action: z.literal("upload"), text: z.string().optional().describe("A caption") }).strict(),
    ]);

    const schema = await modelSchema(flatActionInput(texts));

    expect(schema).toMatchObject({ properties: { text: { description: "send (required): The message; upload: A caption", type: "string" } } });
  });

  it("refuses to build when two actions give a field different types", () => {
    const clash = z.discriminatedUnion("action", [
      z.object({ action: z.literal("a"), id: z.string() }).strict(),
      z.object({ action: z.literal("b"), id: z.number() }).strict(),
    ]);

    expect(() => flatActionInput(clash)).toThrow(/AGENT_TOOL_FLAT_INPUT_CONFLICT/u);
  });
});
