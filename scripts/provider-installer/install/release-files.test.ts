/**
 * Files an installation writes to `/opt/osinara`.
 *
 * Constructs covered:
 * - `buildEnvironment`: the closed set of names, values kept literally, a value that would break the file.
 * - `replaceEnvironmentAddress`: another address changes one line and nothing else (property).
 * - `environmentValue`: reads back what was written and refuses a missing value.
 * - `tlsFiles`: an external proxy never gets our own Traefik.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { isInstallerError } from "../errors.js";
import { releaseBundle } from "./install-context.test-support.js";
import {
  buildEnvironment, environmentValue, replaceEnvironmentAddress, tlsFiles, type EnvironmentValues,
} from "./release-files.js";

const REQUIRED_NAMES = [
  "DATABASE_URL", "INVITATION_SIGNING_SECRET", "MODEL_API_KEY", "OSINARA_SERVER_ADDRESSES", "POSTGRES_PASSWORD",
  "PUBLIC_BASE_URL", "SANDBOX_API_KEY_ENCRYPTION_KEY", "TELEGRAM_BOT_TOKEN", "TELEGRAM_BOT_USERNAME",
  "TELEGRAM_WEBHOOK_SECRET_TOKEN",
];

function values(overrides: Partial<EnvironmentValues> = {}): EnvironmentValues {
  return {
    botToken: `1234567890:${"A".repeat(35)}`,
    botUsername: "osinara_test_bot",
    groqApiKey: null,
    hostname: "bot.example.com",
    modelApiKey: "sk-model",
    publicIpv4: "46.4.10.20",
    secrets: {
      invitationSigningSecret: "i".repeat(43),
      postgresPassword: "p".repeat(43),
      sandboxApiKeyEncryptionKey: "s".repeat(43),
      telegramWebhookSecretToken: "t".repeat(43),
    },
    ...overrides,
  };
}

const namesOf = (environment: Buffer): string[] =>
  environment.toString("utf8").trimEnd().split("\n").map((line) => line.slice(0, line.indexOf("=")));

function codeOf(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (isInstallerError(error)) return error.code;
    throw error;
  }
  throw new Error("nothing was refused");
}

describe("buildEnvironment", () => {
  it("writes exactly the agreed names, Groq only when its key was given", () => {
    expect(namesOf(buildEnvironment(values())).sort()).toEqual(REQUIRED_NAMES);
    expect(namesOf(buildEnvironment(values({ groqApiKey: "gsk_1" }))).sort())
      .toEqual([...REQUIRED_NAMES, "GROQ_API_KEY"].sort());
  });

  it("binds the database, the address and this server to the given values", () => {
    const environment = buildEnvironment(values());

    expect(environmentValue(environment, "DATABASE_URL")).toBe(`postgresql://osinara:${"p".repeat(43)}@postgres:5432/osinara`);
    expect(environmentValue(environment, "POSTGRES_PASSWORD")).toBe("p".repeat(43));
    expect(environmentValue(environment, "PUBLIC_BASE_URL")).toBe("https://bot.example.com");
    expect(environmentValue(environment, "OSINARA_SERVER_ADDRESSES")).toBe("46.4.10.20");
  });

  it("keeps characters that a shell or Compose could replace", () => {
    const key = "$HOME${PATH}\\n\\$a`id`#\"%";

    expect(buildEnvironment(values({ modelApiKey: key })).toString("utf8")).toContain(`\nMODEL_API_KEY='${key}'\n`);
  });

  it.each([["a quote", "sk-'x"], ["a line break", "sk\nPOSTGRES_PASSWORD='x"], ["a carriage return", "sk\r"], ["nothing", ""]])(
    "refuses a value with %s", (_what, modelApiKey) => {
      expect(codeOf(() => buildEnvironment(values({ modelApiKey })))).toBe("OSINARA_INSTALL_ENVIRONMENT_VALUE_INVALID");
    },
  );
});

/** Whatever an owner may have added by hand around the lines of the installer. */
const strangerLine = fc.oneof(
  fc.string({ unit: "grapheme" }),
  fc.stringMatching(/^[A-Z_]{1,12}=.{0,20}$/u),
  fc.constantFrom("", "# PUBLIC_BASE_URL='https://old.example.com'", "PUBLIC_BASE_URL_OLD='x'", "X='$1$&$`'"),
).filter((line) => !/[\r\n\u2028\u2029]/u.test(line) && !line.startsWith("PUBLIC_BASE_URL="));
const hostname = fc.domain().map((name) => name.toLowerCase());

describe("replaceEnvironmentAddress", () => {
  it("changes the address and no other byte", () => {
    fc.assert(fc.property(
      fc.array(strangerLine), fc.array(strangerLine), hostname, hostname, fc.boolean(),
      (before, after, from, to, endsWithNewline) => {
        const file = (name: string): Buffer =>
          Buffer.from(`${[...before, `PUBLIC_BASE_URL='https://${name}'`, ...after].join("\n")}${endsWithNewline ? "\n" : ""}`);

        expect(replaceEnvironmentAddress(file(from), to).equals(file(to))).toBe(true);
      },
    ));
  });

  it("refuses a file without the address instead of adding one", () => {
    expect(codeOf(() => replaceEnvironmentAddress(Buffer.from("# PUBLIC_BASE_URL='https://a.example'\n"), "b.example")))
      .toBe("OSINARA_OPERATION_ENVIRONMENT_INVALID");
  });
});

describe("environmentValue", () => {
  it("reads back every value that can be written", () => {
    const text = fc.string({ minLength: 1, unit: "grapheme" }).filter((value) => !/['"\r\n\0]/u.test(value));
    fc.assert(fc.property(text, text, (modelApiKey, groqApiKey) => {
      const environment = buildEnvironment(values({ groqApiKey, modelApiKey }));

      expect(environmentValue(environment, "MODEL_API_KEY")).toBe(modelApiKey);
      expect(environmentValue(environment, "GROQ_API_KEY")).toBe(groqApiKey);
    }));
  });

  it("reads the unquoted lines of release.env and does not mix up similar names", () => {
    const environment = Buffer.from("OSINARA_EDGE_IMAGE_OLD=a\nOSINARA_EDGE_IMAGE=b@sha256:c\n");

    expect(environmentValue(environment, "OSINARA_EDGE_IMAGE")).toBe("b@sha256:c");
  });

  it.each(["A=1\n", "MODEL_API_KEY=\n", "MODEL_API_KEY=''\n", "# MODEL_API_KEY='x'\n"])("refuses %j", (text) => {
    expect(codeOf(() => environmentValue(Buffer.from(text), "MODEL_API_KEY"))).toBe("OSINARA_OPERATION_ENVIRONMENT_INVALID");
  });
});

describe("tlsFiles", () => {
  const paths = (tlsMode: "external" | "managed") =>
    tlsFiles(releaseBundle(), { hostname: "bot.example.com", kind: "domain", tlsMode }).map(({ path }) => path);

  it("gives our own Traefik only to a server whose ports it holds", () => {
    expect(paths("managed")).toEqual([".env", "compose.yaml", "dynamic/osinara.yaml"]);
    expect(paths("external")).toEqual([".env", "dynamic/osinara.yaml"]);
  });
});
