/**
 * Model question tests.
 *
 * Constructs covered:
 * - `chooseModel`: no question for one model, a plain list for a few, a search over all of many.
 * - `describeModel`: price, images, restrictions and shutdown date next to a name.
 */
import { describe, expect, it } from "vitest";

import { chooseModel, describeModel } from "./model-choice.js";
import { catalogModel, scriptedConversation } from "./model-setup-test-helpers.js";

const many = Array.from({ length: 400 }, (_value, index) => catalogModel({
  id: `vendor/${index}`,
  ...(index === 5 || index === 300 ? { isRecommended: true } : {}),
}));

async function choose(models: Parameters<typeof chooseModel>[0], answers: readonly string[]) {
  const conversation = scriptedConversation(answers);
  const model = await chooseModel(models, conversation.dependencies);
  return { asked: conversation.asked, model };
}

describe("chooseModel", () => {
  it("does not ask when there is nothing to choose from", async () => {
    await expect(choose([many[0]!], [])).resolves.toEqual({ asked: [], model: many[0] });
  });

  it("shows a few models as a plain list", async () => {
    const { asked, model } = await choose(many.slice(0, 3), ["vendor/2"]);

    expect(model).toBe(many[2]);
    expect(asked).toMatchObject([{ kind: "select", options: ["vendor/0", "vendor/1", "vendor/2"] }]);
  });

  it("puts the provider's recommendations over a search through the whole list", async () => {
    const { asked, model } = await choose(many, ["vendor/399"]);

    expect(model).toBe(many[399]);
    expect(asked[0]?.options).toHaveLength(400);
    expect(asked[0]?.recommended).toEqual(["vendor/5", "vendor/300"]);
  });

  it("starts with the first models of a provider that recommends nothing", async () => {
    const plain = many.map((model) => ({ ...model, isRecommended: false }));

    expect((await choose(plain, ["vendor/0"])).asked[0]?.recommended).toHaveLength(8);
  });
});

describe("describeModel", () => {
  it.each([
    [{ priceUsdPerMillionTokens: { input: 0.09999999999999999, output: 0.6 } }, ["$0.1 / $0.6", "картинки"]],
    [{ priceUsdPerMillionTokens: { input: 0, output: 0 }, restriction: "free-daily-limit" }, ["бесплатно", "мало запросов"]],
    [{ expiresOn: "2027-01-28" }, ["28.01.2027"]],
    [{ restriction: "trains-on-requests", supportsImageInput: false }, ["обучается", "только текст"]],
  ] as const)("mentions what matters in %j", (overrides, parts) => {
    const note = describeModel(catalogModel(overrides));

    for (const part of parts) expect(note).toContain(part);
  });
});
