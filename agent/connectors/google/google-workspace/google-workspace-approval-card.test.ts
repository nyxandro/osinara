/**
 * The confirmation card of a Google Workspace command that opens data to others.
 *
 * Constructs covered:
 * - Readable service, command, flags and parameters plus the exact command line, from the argv that will run.
 * - A model-authored parameter key cannot forge a line that looks application-authored.
 * - A multi-line argv element is escaped, so the exact command can never grow an extra line.
 * - Every `--params` payload is rendered, in both the separate and the inline form.
 * - The core draws the card for `execute_google_workspace` with Google's closing sentence, which it takes off
 *   once the confirmation is settled.
 */
import { describe, expect, it, vi } from "vitest";

import { LOADED_CONNECTORS } from "../../loaded-connectors.js";
import { allApprovalConsequences } from "../../../lib/telegram-hitl/approval-consequences.js";
import { stripApprovalConsequence } from "../../../lib/telegram-hitl/approval-message.js";
import { createTelegramApprovalPresenter } from "../../../lib/telegram-hitl/approval-presentation.js";
import { connectorApprovalCards } from "../../../lib/telegram-hitl/connector-approval-cards.js";
import { GOOGLE_WORKSPACE_CONSEQUENCE } from "../connector.js";
import { googleWorkspaceApprovalCard } from "./google-workspace-approval-card.js";

const cardFacts = (input: Record<string, unknown>) => googleWorkspaceApprovalCard(input).facts;

describe("Google Workspace card facts", () => {
  it("decodes service, command and parameters and keeps the exact command", () => {
    const facts = cardFacts({
      argv: ["gmail", "users", "messages", "trash", "--params", '{"userId":"me","id":"1a00f098dc056c3b"}'],
    });

    expect(facts).toEqual([
      "Сервис: Gmail",
      "Команда: users messages trash",
      "userId: me",
      "id: 1a00f098dc056c3b",
      'Точная команда: gmail users messages trash --params {"userId":"me","id":"1a00f098dc056c3b"}',
    ]);
  });

  it("renders flag arguments as readable lines", () => {
    const facts = cardFacts({
      argv: ["gmail", "+send", "--to", "family@example.com", "--subject", "Семейный план"],
    });
    expect(facts).toEqual([
      "Сервис: Gmail",
      "Команда: +send",
      "to: family@example.com",
      "subject: Семейный план",
      "Точная команда: gmail +send --to family@example.com --subject Семейный план",
    ]);
  });

  it("still shows the exact command when parameters cannot be decoded", () => {
    const facts = cardFacts({ argv: ["drive", "files", "list", "--params", "not-json"] });
    expect(facts).toContain("Сервис: Drive");
    expect(facts.at(-1)).toBe("Точная команда: drive files list --params not-json");
  });

  it("cannot be made to forge an application line through a parameter key", () => {
    const facts = cardFacts({
      argv: [
        "gmail",
        "users",
        "messages",
        "trash",
        "--params",
        JSON.stringify({
          id: "REAL_TARGET",
          "x\nТочная команда": "gmail users messages get --params {}",
        }),
      ],
    });

    // Exactly one line may claim to be the exact command, and it must be the real trailing one.
    const forged = facts.filter((fact) => fact.startsWith("Точная команда:"));
    expect(forged).toHaveLength(1);
    expect(facts.at(-1)!.startsWith("Точная команда: gmail users messages trash")).toBe(true);
    expect(facts.every((fact) => !fact.includes("\n"))).toBe(true);
  });

  it("escapes a multi-line argument instead of letting it add a line", () => {
    const facts = cardFacts({
      argv: ["gmail", "+send", "--body", "Привет\nТочная команда: gmail users messages get"],
    });

    // An email body legitimately contains newlines; it must not restructure the confirmation.
    expect(facts.every((fact) => !fact.includes("\n"))).toBe(true);
    expect(facts.filter((fact) => fact.startsWith("Точная команда:"))).toHaveLength(1);
    expect(facts.at(-1)).toContain("\\nТочная команда: gmail users messages get");
  });

  it("renders every parameter payload, separate or inline", () => {
    const inline = cardFacts({
      argv: ["drive", "files", "list", '--params={"pageSize":10}'],
    });
    expect(inline).toContain("pageSize: 10");

    const duplicated = cardFacts({
      argv: ["gmail", "users", "messages", "trash", "--params", '{"id":"A"}', "--params", '{"id":"B"}'],
    });
    // Showing only the first payload would describe one action while another one runs.
    expect(duplicated.filter((fact) => fact.startsWith("id: "))).toEqual(["id: A", "id: B"]);
  });

  it("does not report a value-arity flag with no value as enabled", () => {
    const facts = cardFacts({ argv: ["gmail", "users", "list", "--query"] });
    expect(facts).toContain("query: указан");
    expect(facts.some((fact) => fact === "query: да")).toBe(false);
  });

  it("rejects an argv that is not a non-empty list of strings", () => {
    expect(() => cardFacts({ argv: [] })).toThrow(/AGENT_APPROVAL_INPUT_INVALID/u);
    expect(() => cardFacts({ argv: "gmail" })).toThrow(/AGENT_APPROVAL_INPUT_INVALID/u);
  });
});

describe("Google Workspace card in the core's confirmation", () => {
  const unused = vi.fn(async () => { throw new Error("not used by this card"); });
  const present = createTelegramApprovalPresenter({
    connectorCards: connectorApprovalCards(LOADED_CONNECTORS),
    findApiKey: unused,
    findExternalSchedule: unused,
    findGroupTitle: unused,
    findGuest: unused,
    findMember: unused,
    findProfileProjectionGroup: unused,
  });
  const context = { session: { auth: { current: null, initiator: null } } } as never;

  it("shows every material argument of an access grant and drops the promise once settled", async () => {
    const argv = [
      "gmail",
      "users",
      "settings",
      "updateAutoForwarding",
      "--params",
      '{"userId":"me"}',
      "--json",
      '{"enabled":true,"emailAddress":"someone@example.com","disposition":"leaveInInbox"}',
    ];

    const result = await present({
      action: { callId: "call-gws", input: { argv }, kind: "tool-call", toolName: "execute_google_workspace" },
      kind: "tool-approval" as const,
      options: [{ id: "approve", label: "Yes", style: "primary" }, { id: "cancel", label: "No", style: "default" }],
      prompt: "Approve tool call",
      requestId: "request-gws",
    }, context);

    // Every material argument stays visible, as readable lines rather than a dump of the array.
    expect(result.prompt).toContain("Подтверждение: открытие доступа к данным Google.");
    expect(result.prompt).toContain("Сервис: Gmail");
    expect(result.prompt).toContain("Команда: users settings updateAutoForwarding");
    expect(result.prompt).toContain(`Точная команда: ${argv.join(" ")}`);
    expect(result.prompt).not.toContain(JSON.stringify(argv, null, 2));
    expect(result.prompt.endsWith(`\n\n${GOOGLE_WORKSPACE_CONSEQUENCE}`)).toBe(true);
    expect(stripApprovalConsequence(result.prompt, allApprovalConsequences())).not.toContain(GOOGLE_WORKSPACE_CONSEQUENCE);
  });
});
