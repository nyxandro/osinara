/**
 * The conversation before the installation.
 *
 * Constructs covered:
 * - A bot that already works elsewhere is taken over only with consent; its webhook is only read here.
 * - Telegram that does not answer: the token is not typed again.
 * - The last question: install, everything anew, or leave.
 */
import { describe, expect, it } from "vitest";

import { describePorts } from "../preflight/host-ports.js";
import { askAnswers, findPublicIpv4 } from "./answers.js";
import { CANCELLED_CODE } from "../errors.js";
import {
  BOT_TOKEN, createTestContext, FakeTelegram, MODEL_KEY, PUBLIC_IPV4, type Answer, type TestContext,
} from "./install-context.test-support.js";

const OTHER_TOKEN = `2234567890:${"B".repeat(35)}`;
/** Provider, its key, no voice, no domain. */
const REST: readonly Answer[] = ["openrouter", MODEL_KEY, "", ""];

interface Talk extends TestContext {
  readonly result: ReturnType<typeof askAnswers>;
}

function talk(answers: readonly Answer[], prepare: (bot: FakeTelegram) => void = () => undefined): Talk {
  const telegramBot = new FakeTelegram();
  prepare(telegramBot);
  const test = createTestContext({ answers, telegramBot });
  const result = askAnswers(test.context, { publicIpv4: PUBLIC_IPV4, readPorts: async () => describePorts([]) });
  return { ...test, result };
}

describe("the bot", () => {
  it("that is free is taken without a question", async () => {
    const test = talk([BOT_TOKEN, ...REST, "install"]);

    await expect(test.result).resolves.toMatchObject({
      address: { kind: "sslip" }, bot: { token: BOT_TOKEN }, groqApiKey: null, model: { apiKey: MODEL_KEY, provider: "openrouter" },
    });
    expect(test.asked.filter(({ kind }) => kind === "confirm")).toEqual([]);
    expect(test.redacted).toEqual(expect.arrayContaining([BOT_TOKEN, MODEL_KEY]));
  });

  it("of another program is taken over only after an agreement, and nothing is changed there yet", async () => {
    const test = talk([BOT_TOKEN, "yes", ...REST, "install"], (bot) => { bot.webhookUrl = "https://shop.example.com/hook"; });

    await expect(test.result).resolves.toMatchObject({ bot: { token: BOT_TOKEN } });
    expect(test.asked[1]).toMatchObject({ defaultValue: "no", kind: "confirm" });
    expect(test.shown.find(({ kind }) => kind === "warning")?.text).toContain("shop.example.com");
    expect(test.telegramBot.calls).toEqual(["getWebhookInfo"]);
  });

  it("of another program stays there by default, and another token is asked for", async () => {
    const test: Talk = talk([BOT_TOKEN, "", () => {
      test.telegramBot.webhookUrl = "";
      return OTHER_TOKEN;
    }, ...REST, "install"], (bot) => { bot.webhookUrl = "https://shop.example.com/hook"; });

    await expect(test.result).resolves.toMatchObject({ bot: { token: OTHER_TOKEN } });
    expect(test.telegramBot.calls).toEqual(["getWebhookInfo", "getWebhookInfo"]);
  });

  it.each([`https://${PUBLIC_IPV4}/v1/telegram`, "https://46-4-10-20.sslip.io/v1/telegram"])(
    "that an earlier installation on this server has connected is not foreign: %s", async (url) => {
      const test = talk([BOT_TOKEN, ...REST, "install"], (bot) => { bot.webhookUrl = url; });

      await expect(test.result).resolves.toMatchObject({ bot: { token: BOT_TOKEN } });
      expect(test.asked.filter(({ kind }) => kind === "confirm")).toEqual([]);
    },
  );

  it("of a neighbour with a similar name is foreign", async () => {
    const test = talk([BOT_TOKEN, "yes", ...REST, "install"], (bot) => {
      bot.webhookUrl = "https://46-4-10-20.sslip.io.example.com/v1/telegram";
    });

    await expect(test.result).resolves.toMatchObject({ bot: { token: BOT_TOKEN } });
  });

  it("is asked about again without retyping its token when Telegram did not answer", async () => {
    let calls = 0;
    const test = talk([BOT_TOKEN, "retry", ...REST, "install"], (bot) => {
      bot.onCall = () => {
        calls += 1;
        if (calls === 1) throw new TypeError("fetch failed");
      };
    });

    await expect(test.result).resolves.toMatchObject({ bot: { token: BOT_TOKEN } });
    expect(test.failures).toHaveLength(1);
    expect(test.asked.filter(({ kind }) => kind === "secret")).toHaveLength(3);
  });
});

describe("the last question", () => {
  it("asks everything anew and returns only the new answers", async () => {
    const test = talk([BOT_TOKEN, ...REST, "again", OTHER_TOKEN, "deepseek", "sk-other", "gsk_1", "", "install"]);

    await expect(test.result).resolves.toMatchObject({
      bot: { token: OTHER_TOKEN }, groqApiKey: "gsk_1", model: { apiKey: "sk-other", provider: "deepseek" },
    });
    expect(test.unusedAnswers()).toBe(0);
  });

  it("lets the person leave", async () => {
    await expect(talk([BOT_TOKEN, ...REST, "exit"]).result).rejects.toMatchObject({ code: CANCELLED_CODE });
  });
});

describe("findPublicIpv4", () => {
  const silent = (state: { broken: boolean }) => ["one", "two"].map((id) => ({
    id,
    observe: async () => {
      if (state.broken) throw new Error("ETIMEDOUT");
      return PUBLIC_IPV4;
    },
  }));

  it("is repeated while the person wants to", async () => {
    const state = { broken: true };
    const test = createTestContext({ answers: [() => {
      state.broken = false;
      return "retry";
    }], publicIpv4Sources: silent(state) });

    await expect(findPublicIpv4(test.context)).resolves.toBe(PUBLIC_IPV4);
    expect(test.failures).toHaveLength(1);
  });

  it("ends when the person stops", async () => {
    const test = createTestContext({ answers: ["stop"], publicIpv4Sources: silent({ broken: true }) });

    await expect(findPublicIpv4(test.context)).rejects.toMatchObject({ code: CANCELLED_CODE });
  });
});
