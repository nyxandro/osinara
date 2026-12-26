/**
 * One run of the installation for tests: a scripted person, a server in a temporary directory, Telegram
 * and the internet in memory.
 *
 * Exports:
 * - `createTestContext`: an `InstallContext` that works out of the box, with everything asked, shown and
 *   logged remembered next to it. Any part is replaced through `overrides`; the server disappears by
 *   itself when the test ends.
 * - `FakeTelegram`: one bot behind the real Bot API client, with refusals on demand.
 * - `releaseBundle`: the shipped files under a made-up version; `GOOD_SERVER`: facts nobody objects to.
 *
 * A question without an answer in the script fails the test, so an unexpected question cannot pass.
 */
import { readFileSync } from "node:fs";

import { onTestFinished } from "vitest";

import type { InstallLog, PromptOption } from "../contracts.js";
import { createTestHost } from "../docker-setup/setup-host.test-support.js";
import { describeError } from "../errors.js";
import { catalogModel } from "../model-setup-test-helpers.js";
import type { HostFacts } from "../preflight/host-facts.js";
import { createFakeServer, type FakeServer } from "../state/fake-server.test-support.js";
import { STARTED_AT } from "../state/installation.test-support.js";
import { cancelled, type InstallContext } from "./context.js";
import type { ReleaseBundle } from "./release-files.js";

export const BOT_TOKEN = `1234567890:${"A".repeat(35)}`;
export const BOT_USERNAME = "osinara_test_bot";
export const PUBLIC_IPV4 = "46.4.10.20";
export const RELEASE_VERSION = "0.91.0";
export const MODEL_KEY = "sk-model-key-1";

const GIGABYTE = 1024 ** 3;
const infra = (path: string): Buffer => readFileSync(new URL(`../../../infra/${path}`, import.meta.url));
const shippedCompose = readFileSync(new URL("../../../compose.production.yaml", import.meta.url));

export const GOOD_SERVER: HostFacts = {
  applicationDisk: { device: 1, freeBytes: 40 * GIGABYTE, path: "/opt", totalBytes: 50 * GIGABYTE },
  architecture: "x64",
  containerType: "none",
  cpuCount: 4,
  glibcVersion: "2.39",
  imageDisk: { device: 1, freeBytes: 40 * GIGABYTE, path: "/var/lib/docker", totalBytes: 50 * GIGABYTE },
  isRoot: true,
  memoryBytes: 8 * GIGABYTE,
  missingCommands: [],
  os: { id: "ubuntu", idLike: ["debian"], prettyName: "Ubuntu 24.04.3 LTS", versionId: "24.04" },
  portListeners: [],
  swapBytes: 0,
  systemdRunning: true,
};

/** The image digests are made of the version, so files of two releases never look alike. */
export function releaseBundle(version: string = RELEASE_VERSION): ReleaseBundle {
  const digit = String(Number(version.replaceAll(".", "")) % 10);
  const image = (name: string, letter: string): string =>
    `ghcr.io/nyxandro/${name}@sha256:${(letter + digit).repeat(32)}`;
  return {
    compose: Buffer.concat([shippedCompose, Buffer.from(`# ${version}\n`)]),
    manifest: Buffer.from(JSON.stringify({
      commitSha: "1".repeat(40),
      composeSha256: "2".repeat(64),
      images: {
        app: image("osinara-app", "a"),
        edge: image("osinara-edge", "b"),
        sandboxEgressProxy: image("osinara-sandbox-egress-proxy", "c"),
        sandboxRunner: image("osinara-sandbox-runner", "d"),
        sandboxRuntime: image("osinara-sandbox-runtime", "e"),
      },
      schemaVersion: 1,
      version,
    })),
    traefikCompose: infra("traefik/compose.yaml"),
    traefikRoute: infra("traefik/dynamic/osinara.yaml"),
    version,
  };
}

export class FakeTelegram {
  /** Methods in the order they were called, for example `setWebhook`. */
  public readonly calls: string[] = [];
  public hasCustomCertificate = false;
  public lastError: { readonly at: Date; readonly message: string } | null = null;
  /** Runs before every answer; throwing means the network failed. */
  public onCall: (method: string) => Promise<void> | void = () => undefined;
  /** Non-null: Telegram answers every call with this status. */
  public refusal: { readonly description: string; readonly status: number } | null = null;
  public webhookUrl = "";

  public readonly fetch: typeof globalThis.fetch = async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    this.calls.push(method);
    await this.onCall(method);
    if (this.refusal !== null) {
      const { description, status } = this.refusal;
      return Response.json({ description, error_code: status, ok: false }, { status });
    }
    if (method === "setWebhook") {
      const { body } = init!;
      this.hasCustomCertificate = body instanceof FormData;
      this.webhookUrl = body instanceof FormData
        ? String(body.get("url")) : (JSON.parse(String(body)) as { url: string }).url;
      return Response.json({ ok: true, result: true });
    }
    if (method === "deleteWebhook") {
      this.webhookUrl = "";
      return Response.json({ ok: true, result: true });
    }
    if (method !== "getWebhookInfo") throw new Error(`unexpected Telegram method ${method}`);
    return Response.json({
      ok: true,
      result: {
        has_custom_certificate: this.hasCustomCertificate,
        pending_update_count: 0,
        url: this.webhookUrl,
        ...(this.lastError === null ? {} : {
          last_error_date: Math.floor(this.lastError.at.getTime() / 1_000),
          last_error_message: this.lastError.message,
        }),
      },
    });
  };
}

/**
 * `""` accepts the suggestion (or skips an optional question), `"yes"` and `"no"` answer a yes/no question,
 * an option is chosen by its value. A function acts while the question is open and then answers.
 */
export type Answer = string | (() => Promise<string> | string);

export interface AskedQuestion {
  readonly defaultValue?: string;
  readonly kind: "confirm" | "search" | "secret" | "select" | "text";
  readonly message: string;
  readonly options?: readonly string[];
}

export interface TestStep {
  readonly details: string[];
  outcome: "done" | "failed" | "running";
  readonly title: string;
}

export interface TestContextOverrides extends Partial<InstallContext> {
  readonly answers?: readonly Answer[];
  readonly server?: FakeServer;
  readonly telegramBot?: FakeTelegram;
}

export interface TestContext {
  readonly asked: AskedQuestion[];
  readonly context: InstallContext;
  readonly events: { readonly details: Readonly<Record<string, unknown>>; readonly event: string }[];
  /** Codes of the errors shown on the screen, in order. */
  readonly failures: string[];
  readonly redacted: string[];
  readonly server: FakeServer;
  /** Everything printed except errors. */
  readonly shown: { readonly kind: "heading" | "info" | "success" | "warning"; readonly text: string }[];
  readonly steps: TestStep[];
  /** Like Ctrl+C: open and later questions end with the same error the commands are stopped with. */
  readonly stop: () => void;
  readonly telegramBot: FakeTelegram;
  readonly unusedAnswers: () => number;
}

function createPrompts(
  script: readonly Answer[], asked: AskedQuestion[], signal: AbortSignal,
): { readonly prompts: InstallContext["prompts"]; readonly unusedAnswers: () => number } {
  const remaining = [...script];
  const answerTo = async (question: AskedQuestion): Promise<string> => {
    asked.push(question);
    signal.throwIfAborted();
    const answer = remaining.shift();
    if (answer === undefined) throw new Error(`unexpected question: ${JSON.stringify(question)}`);
    const text = typeof answer === "string" ? answer : await answer();
    signal.throwIfAborted();
    return text;
  };
  const pick = async <T extends string>(question: AskedQuestion, options: readonly PromptOption<T>[]): Promise<T> => {
    const answer = await answerTo({ ...question, options: options.map(({ value }) => value) });
    const wanted = answer === "" ? question.defaultValue : answer;
    const option = options.find(({ value }) => value === wanted);
    if (option === undefined) throw new Error(`no option ${JSON.stringify(wanted)} in ${JSON.stringify(question)}`);
    return option.value;
  };
  const type = async (question: AskedQuestion, { optional = false, validate }: {
    readonly optional?: boolean;
    readonly validate?: (value: string) => Promise<string | null> | string | null;
  } = {}): Promise<string> => {
    for (;;) {
      const answer = await answerTo(question);
      if (answer === "" && optional) return answer;
      if ((await validate?.(answer) ?? null) === null) return answer;
    }
  };
  return {
    prompts: {
      confirm: async (message, options) => {
        const defaultValue = options?.defaultAnswer === undefined ? undefined : options.defaultAnswer ? "yes" : "no";
        return await pick({ defaultValue, kind: "confirm", message }, [
          { label: "", value: "yes" }, { label: "", value: "no" },
        ]) === "yes";
      },
      searchSelect: async (message, { all }) => await pick({ kind: "search", message }, all),
      secret: async (message, options) => await type({ kind: "secret", message }, options),
      select: async (message, options, settings) =>
        await pick({ defaultValue: settings?.defaultValue, kind: "select", message }, options),
      text: async (message, options) => await type({ kind: "text", message }, options),
    },
    unusedAnswers: () => remaining.length,
  };
}

function createProgress(steps: TestStep[]): InstallContext["progress"] {
  return {
    step: async (title, run) => {
      const step: TestStep = { details: [], outcome: "running", title };
      steps.push(step);
      try {
        const result = await run({ update: (detail) => void step.details.push(detail) });
        step.outcome = "done";
        return result;
      } catch (error) {
        step.outcome = "failed";
        throw error;
      }
    },
  };
}

/** Must be called inside a running test or its `beforeEach`. */
export function createTestContext(overrides: TestContextOverrides = {}): TestContext {
  const { answers = [], server: givenServer, telegramBot = new FakeTelegram(), ...parts } = overrides;
  const server = givenServer ?? createFakeServer();
  if (givenServer === undefined) onTestFinished(() => server.dispose());

  const controller = new AbortController();
  const signal = parts.signal ?? controller.signal;
  const asked: AskedQuestion[] = [];
  const events: TestContext["events"] = [];
  const failures: string[] = [];
  const redacted: string[] = [];
  const shown: TestContext["shown"] = [];
  const steps: TestStep[] = [];
  const { prompts, unusedAnswers } = createPrompts(answers, asked, signal);
  const log: InstallLog = {
    path: "/var/log/osinara-install.log",
    redact: (secret) => void redacted.push(secret),
    write: (event, details = {}) => void events.push({ details, event }),
  };
  const show = (kind: TestContext["shown"][number]["kind"]) => (text: string): void => void shown.push({ kind, text });
  let elapsedMs = 0;
  let secrets = 0;
  const unexpected = (what: string) => async (): Promise<never> => {
    throw new Error(`unexpected question to ${what}`);
  };
  const silentDns = {
    id: "dns", resolve4: unexpected("DNS"), resolve6: unexpected("DNS"),
    resolveCname: unexpected("DNS"), resolveNs: unexpected("DNS"),
  };

  const context: InstallContext = {
    bundle: releaseBundle(),
    checkKey: async () => ({ kind: "accepted" }),
    collectFacts: async () => GOOD_SERVER,
    domainResolver: { findZone: unexpected("DNS"), local: silentDns, publicObservers: [silentDns] },
    engine: { imageExists: async () => true, pull: unexpected("Docker Engine: pull") },
    // The probes of the preflight only want an answer, whatever it is.
    fetch: async () => new Response(null, { status: 200 }),
    generateSecret: () => {
      secrets += 1;
      return `secret-${secrets}-${"s".repeat(34)}`;
    },
    getTelegramMe: async (token) => ({
      ok: true, result: { id: Number(token.split(":")[0]), is_bot: true, username: BOT_USERNAME },
    }),
    host: server.host,
    listModels: async () => [catalogModel()],
    log,
    monotonicClock: () => elapsedMs,
    newInstallId: () => "5f0e6a52-6f53-4f39-9d8e-0d7a7b2c1e11",
    now: () => new Date(Date.parse(STARTED_AT) + elapsedMs),
    output: {
      failure: (error) => void failures.push(describeError(error).code),
      heading: show("heading"),
      info: show("info"),
      success: show("success"),
      warning: show("warning"),
    },
    progress: createProgress(steps),
    prompts,
    publicIpv4Sources: ["one", "two"].map((id) => ({ id, observe: async () => PUBLIC_IPV4 })),
    requestHealth: async () => ({ status: 200, tls: "trusted" }),
    run: server.run,
    setupHost: createTestHost({ executables: ["/usr/bin/docker", "/usr/bin/dockerd"] }),
    signal,
    // Time passes only by waiting; a stopped program wakes up with an error, as the real timer does.
    sleep: async (milliseconds) => {
      signal.throwIfAborted();
      elapsedMs += milliseconds;
      await new Promise((resolve) => setImmediate(resolve));
      signal.throwIfAborted();
    },
    telegram: { fetch: telegramBot.fetch, timeoutMs: 1_000 },
    validateGroq: async () => undefined,
    validateModel: async () => undefined,
    ...parts,
  };
  return {
    asked, context, events, failures, redacted, server, shown, steps,
    stop: () => controller.abort(cancelled()), telegramBot, unusedAnswers,
  };
}
