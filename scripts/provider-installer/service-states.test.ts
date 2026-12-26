/**
 * `docker compose ps` in words.
 *
 * Constructs covered:
 * - `parseServiceStates`: the array of older Compose, the lines of newer ones, nothing at all.
 * - `describeServiceTroubles`: which states are trouble, in the order of the expected services.
 */
import { describe, expect, it } from "vitest";

import { describeServiceTroubles, ONE_SHOT_SERVICES, parseServiceStates, type ServiceState } from "./service-states.js";

const state = (Service: string, overrides: Partial<ServiceState> = {}): ServiceState =>
  ({ ExitCode: 0, Health: "healthy", Service, State: "running", ...overrides });
const troubled = (expected: readonly string[], found: readonly ServiceState[]): string[] =>
  describeServiceTroubles(expected, found).map(({ service }) => service);

describe("parseServiceStates", () => {
  const both = [state("agent"), state("edge", { ExitCode: 1, Health: "", State: "exited" })];

  it.each([
    ["one array", JSON.stringify(both)],
    ["a line per container", both.map((entry) => JSON.stringify(entry)).join("\n")],
    ["lines with extra fields and a final line break", `${both.map((entry) => JSON.stringify({ ...entry, Name: "x" })).join("\n")}\n`],
  ])("reads %s", (_form, text) => {
    expect(parseServiceStates(Buffer.from(text))).toEqual(both);
  });

  it.each(["", "\n", "[]"])("reads %j as no containers", (text) => {
    expect(parseServiceStates(Buffer.from(text))).toEqual([]);
  });

  it("does not accept an answer without a state", () => {
    expect(() => parseServiceStates(Buffer.from("{\"Service\":\"agent\"}"))).toThrow();
  });
});

describe("describeServiceTroubles", () => {
  it.each([
    ["running without a health check", { Health: "" }],
    ["running and healthy", {}],
  ])("%s is fine", (_name, overrides) => {
    expect(troubled(["agent"], [state("agent", overrides)])).toEqual([]);
  });

  it.each([
    ["still starting", { Health: "starting" }],
    ["unhealthy", { Health: "unhealthy" }],
    ["restarting", { ExitCode: 1, Health: "", State: "restarting" }],
    ["stopped without an error", { Health: "", State: "exited" }],
    ["created and never started", { Health: "", State: "created" }],
  ])("%s is trouble", (_name, overrides) => {
    expect(troubled(["agent"], [state("agent", overrides)])).toEqual(["agent"]);
  });

  it.each(ONE_SHOT_SERVICES)("%s succeeds by exiting, and only without an error", (service) => {
    const exited = (ExitCode: number) => [state(service, { ExitCode, Health: "", State: "exited" })];

    expect(troubled([service], exited(0))).toEqual([]);
    expect(troubled([service], exited(1))).toEqual([service]);
  });

  it("names a missing service, keeps the expected order and ignores strangers", () => {
    const found = [state("other", { State: "exited" }), state("edge", { Health: "unhealthy" }), state("agent")];

    expect(troubled(["postgres", "agent", "edge"], found)).toEqual(["postgres", "edge"]);
  });
});
