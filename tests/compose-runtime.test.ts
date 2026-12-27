/**
 * Docker Compose runtime wiring regression tests.
 *
 * Constructs covered:
 * - Local E5 runtime is immutable and resource bounded.
 * - Removed antivirus infrastructure cannot return to the runtime.
 * - PDF processing stays inside the normal sandbox instead of a parallel service.
 * - Docker socket, runner control plane, egress proxy, tools, and connectors' credential volumes remain isolated.
 * - Native skill package assets are shipped in the production agent image.
 * - Production agent runtime includes system CA roots for native integration binaries.
 * - Node application services explicitly select the production runtime image stage.
 * - Agent containers map one selected-provider secret into the provider-neutral runtime boundary.
 * - The controller-compatible retired memory worker exposes stabilized readiness without work.
 * - Nginx re-resolves the agent service after Docker replaces its container IP.
 * - A timed-out database health check cannot leave an orphan that PostgreSQL reads as a crash.
 */
import { existsSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { CONNECTOR_DECLARATIONS } from "../agent/connectors/declarations.js";
import {
  MEMORY_EMBEDDING_WORKER_READY_PATH,
  MEMORY_EMBEDDING_WORKER_STALE_MILLISECONDS,
} from "../agent/lib/memory-config.js";

interface PackageManifest {
  name: string;
}

const projectRoot = new URL("../", import.meta.url);
const REMOVED_DOCUMENT_PARSER_PATHS = [
  "agent/lib/attachments/document-parser-client.ts",
  "agent/lib/workspaces/workspace-pdf-inspection.ts",
  "agent/tools/inspect_workspace_pdf.ts",
  "services/document-parser/server.mjs",
] as const;
const REMOVED_ANTIVIRUS_PATHS = [
  "agent/lib/attachments/clamav-scanner.ts",
  "agent/lib/attachments/clamav-scanner.test.ts",
] as const;

/**
 * Peak resident memory of the embedding service under a saturating load, measured on a six-core
 * host with the pinned image and model. Memory is set by the number of math threads and barely
 * moves with the CPU budget: two and three cores differed by eleven megabytes, one and three math
 * threads by four hundred. Three threads do not fit a gigabyte at all — the container is killed
 * while it is still loading the model.
 */
const MEASURED_PEAK_MEGABYTES: Readonly<Record<number, number>> = { 1: 820, 2: 870, 3: 1250 };

/**
 * What the production embedding service holds after hours of ordinary traffic, two math threads:
 * 808 MB resident plus 295 MB it had pushed to swap itself, 7 h 20 min after the v0.41.0 release
 * (08.10, #352). The short saturating load behind the peak above never reaches this. Inside a
 * 1024 MB limit the idle tokenizer pages went to swap on the slow disk, and the first search after
 * a quiet half hour spent 7 to 18 seconds paging them back in — on 08.10 past the 30-second ceiling.
 */
const MEASURED_PRODUCTION_FOOTPRINT_MEGABYTES = 1103;

interface EmbeddingService {
  clientBatchSize: number;
  concurrentRequests: number;
  cpus: number;
  mathThreads: number;
  memoryLimitMegabytes: number;
}

function embeddingService(file: string): EmbeddingService {
  const compose = readFileSync(new URL(file, projectRoot), "utf8");
  const start = compose.indexOf("\n  memory-embedding:\n");
  const rest = compose.slice(start + 1);
  const next = rest.indexOf("\n  memory-");
  const block = next === -1 ? rest : rest.slice(0, next);
  const flag = (name: string) => {
    const value = block.match(new RegExp(`- --${name}\\n\\s+- "?(\\d+)"?`, "u"))?.[1];
    if (value === undefined) throw new Error(`${file}: --${name} is not set on memory-embedding`);
    return Number(value);
  };
  const setting = (pattern: RegExp, name: string) => {
    const value = block.match(pattern)?.[1];
    if (value === undefined) throw new Error(`${file}: ${name} is not set on memory-embedding`);
    return Number(value);
  };
  return {
    clientBatchSize: flag("max-client-batch-size"),
    concurrentRequests: flag("max-concurrent-requests"),
    cpus: setting(/\bcpu_quota: (\d+)/u, "cpu_quota") / setting(/\bcpu_period: (\d+)/u, "cpu_period"),
    mathThreads: setting(/OMP_NUM_THREADS: "(\d+)"/u, "OMP_NUM_THREADS"),
    memoryLimitMegabytes: setting(/mem_limit: (\d+)m/u, "mem_limit"),
  };
}

/** Top-level service block of a Compose file, up to the next service at the same indentation. */
function serviceBlock(file: string, name: string): string {
  const compose = readFileSync(new URL(file, projectRoot), "utf8");
  const start = compose.indexOf(`\n  ${name}:\n`);
  if (start === -1) throw new Error(`${file}: service ${name} is missing`);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-zA-Z0-9._-]+:\n/u);
  return `${next === -1 ? rest : rest.slice(0, next + 1)}\n`;
}

/** A size key in megabytes; a key written in any other form fails instead of being skipped. */
function megabytes(block: string, key: string): number | undefined {
  const line = block.match(new RegExp(`\\n {4}${key}: (.+)\\n`, "u"))?.[1];
  if (line === undefined) return undefined;
  const value = line.match(/^(\d+)m$/u)?.[1];
  if (value === undefined) throw new Error(`${key}: ${line} is not written in megabytes`);
  return Number(value);
}

const PROTECTED_SERVICES = ["postgres", "agent", "memory-embedding"] as const;

/** The PostgreSQL service of every stack. The image's entrypoint execs the server as PID 1. */
const POSTGRES_SERVICES = [
  ["compose.production.yaml", "postgres"],
  ["compose.yaml", "postgres"],
  ["compose.test.yaml", "postgres"],
  ["compose.memory-golden-eval.yaml", "db"],
] as const;

/** A health check duration key in whole seconds; any other form fails instead of being skipped. */
function healthCheckSeconds(block: string, key: string): number {
  const line = block.match(new RegExp(`\\n {6}${key}: (.+)\\n`, "u"))?.[1];
  if (line === undefined) throw new Error(`healthcheck ${key} is not set`);
  const value = line.match(/^(\d+)s$/u)?.[1];
  if (value === undefined) throw new Error(`healthcheck ${key}: ${line} is not written in seconds`);
  return Number(value);
}

describe("Docker Compose runtime wiring", () => {
  it("lets the sandbox egress proxy name an optional upstream proxy for Russian sites (#489)", () => {
    for (const file of ["compose.yaml", "compose.production.yaml"]) {
      // An optional host binding, like the model's: without it every site stays direct.
      expect(serviceBlock(file, "sandbox-egress-proxy"), file)
        .toContain("      SANDBOX_EGRESS_UPSTREAM_PROXY_URL: ${SANDBOX_EGRESS_UPSTREAM_PROXY_URL-}\n");
    }
  });

  // #560: a binding of the deployment, required — the agent and the proxy refuse to start without it.
  it("hands this server's own addresses to the agent and the sandbox egress proxy", () => {
    for (const file of ["compose.yaml", "compose.production.yaml"]) {
      for (const service of ["agent", "sandbox-egress-proxy"]) {
        expect(serviceBlock(file, service), `${file} ${service}`).toContain(
          "      OSINARA_SERVER_ADDRESSES: ${OSINARA_SERVER_ADDRESSES:?OSINARA_SERVER_ADDRESSES must list this server's IPv4 addresses}\n",
        );
      }
    }
  });

  it("wires the agent straight to the selected provider", () => {
    const localCompose = readFileSync(new URL("compose.yaml", projectRoot), "utf8");
    const productionCompose = readFileSync(new URL("compose.production.yaml", projectRoot), "utf8");
    for (const compose of [localCompose, productionCompose]) {
      const agent = compose.slice(
        compose.indexOf("\n  agent:\n"),
        compose.indexOf("\n  sandbox-runtime-image:\n"),
      );
      expect(agent).toContain(
        "      MODEL_API_KEY: ${MODEL_API_KEY:?MODEL_API_KEY is required}\n",
      );
      expect(agent).toContain("      GROQ_API_KEY: ${GROQ_API_KEY-}\n");
      expect(agent).toContain("      ELEVENLABS_API_KEY: ${ELEVENLABS_API_KEY-}\n");
      expect(agent).toContain("      KLIPY_API_KEY: ${KLIPY_API_KEY-}\n");
      // An optional host binding: a server that cannot reach its provider directly names a proxy (#485).
      expect(agent).toContain("      MODEL_PROXY_URL: ${MODEL_PROXY_URL-}\n");
    }
    expect(localCompose).not.toContain("MODEL_UPSTREAM_API_KEY");
    expect(productionCompose).not.toContain("MODEL_UPSTREAM_API_KEY");
    expect(productionCompose).toContain(
      "- /opt/osinara/agent-model-providers.json:/app/config/agent-model-providers.json:ro",
    );
    expect(productionCompose).not.toContain("/opt/osinara/model-providers.json");
  });

  it.each(["compose.yaml", "compose.production.yaml"])(
    "pins the multilingual E5 model in %s",
    (file) => {
      const compose = readFileSync(new URL(file, projectRoot), "utf8");

      expect(compose).toContain("      - intfloat/multilingual-e5-small\n");
      expect(compose).toContain("      - 614241f622f53c4eeff9890bdc4f31cfecc418b3\n");
      expect(compose).toContain("      - --auto-truncate=false\n");
    },
  );

  it.each(["compose.yaml", "compose.production.yaml"])(
    "leaves room in %s for a client batch and the searches beside it",
    (file) => {
      const service = embeddingService(file);

      // A client batch occupies one queue slot per input. At a limit equal to the batch size one
      // indexing batch fills the queue, and a search arriving beside it is refused outright rather
      // than queued: the turn loses its semantic branch and the person sees forgetfulness. Measured
      // on a saturating indexer, a limit equal to the batch refused 15 searches out of 60; twice
      // the batch refused none.
      expect(service.concurrentRequests).toBeGreaterThanOrEqual(2 * service.clientBatchSize);
    },
  );

  it.each(["compose.yaml", "compose.production.yaml"])(
    "gives %s a core beyond the math threads for tokenization and intake",
    (file) => {
      const service = embeddingService(file);

      // On one core an indexing batch held the service for 2.8 seconds and a search arriving then
      // waited behind it, 5 to 22 seconds against a 30-second client ceiling. Tokenization and
      // request intake need a core the math threads do not occupy.
      expect(service.cpus).toBeGreaterThan(service.mathThreads);
    },
  );

  it("never promises a container more cores than a small server has", () => {
    // Docker refuses to create a container with `cpus` above the server's own count, so on a two-core
    // server the installation died after the whole download (#647). A quota has no such check.
    for (const file of ["compose.yaml", "compose.production.yaml"]) {
      expect(readFileSync(new URL(file, projectRoot), "utf8")).not.toMatch(/^\s+cpus:/mu);
    }
  });

  it.each(["compose.yaml", "compose.production.yaml"])(
    "keeps the memory limit in %s above what its thread count needs",
    (file) => {
      const service = embeddingService(file);
      const peak = MEASURED_PEAK_MEGABYTES[service.mathThreads];

      expect(peak, `no measurement for ${service.mathThreads} math threads`).toBeDefined();
      // Raising threads without raising the limit does not degrade: the container never finishes
      // loading the model, and semantic search is gone until someone reads the logs.
      expect(service.memoryLimitMegabytes).toBeGreaterThanOrEqual(Math.ceil(peak! * 1.15));
    },
  );

  it("lets the production embedding service keep its whole working set in memory", () => {
    const block = serviceBlock("compose.production.yaml", "memory-embedding");

    // A limit below the footprint makes the service its own neighbour: it swaps itself out with
    // the host idle and five gigabytes free. The reservation covers the same footprint so that,
    // under host pressure, the kernel takes these pages only after every unprotected one.
    expect(megabytes(block, "mem_limit")!).toBeGreaterThanOrEqual(
      Math.ceil(MEASURED_PRODUCTION_FOOTPRINT_MEGABYTES * 1.15),
    );
    expect(megabytes(block, "mem_reservation")!).toBeGreaterThanOrEqual(
      MEASURED_PRODUCTION_FOOTPRINT_MEGABYTES,
    );
  });

  it.each(PROTECTED_SERVICES)(
    "protects the working memory of production %s from neighbours on the host",
    (name) => {
      const block = serviceBlock("compose.production.yaml", name);
      const reservation = megabytes(block, "mem_reservation");
      const limit = megabytes(block, "mem_limit");

      // Development shares this host. Under its peaks the kernel reclaimed the bot as readily as
      // the tests, the database stopped accepting connections within five seconds and three times
      // restarted itself (#253). mem_reservation becomes cgroup memory.low: what the service holds
      // below it is taken only once every unprotected neighbour has given up its share.
      expect(reservation, `${name} has no mem_reservation`).toBeDefined();
      expect(reservation!).toBeGreaterThan(0);
      if (limit !== undefined) expect(reservation!).toBeLessThan(limit);
    },
  );

  it("keeps every production service in the slice the host protects, sized to the reservations", () => {
    const compose = readFileSync(new URL("compose.production.yaml", projectRoot), "utf8");
    const services = compose.slice(compose.indexOf("\nservices:\n"), compose.indexOf("\nvolumes:\n"));
    const names = [...services.matchAll(/\n {2}([a-zA-Z0-9._-]+):\n/gu)].map((match) => match[1]!);
    const deployGuide = readFileSync(new URL("docs/production-deployment.md", projectRoot), "utf8");

    // A reservation counts only up to what its parent protects. Outside osinara.slice a service
    // would sit in system.slice, whose protection is zero, and share any surplus with development.
    for (const name of names) {
      expect(serviceBlock("compose.production.yaml", name), name).toContain("\n    cgroup_parent: osinara.slice\n");
    }
    // The host setting is typed by hand from the guide; the sum keeps the two from drifting apart.
    const total = PROTECTED_SERVICES
      .map((name) => megabytes(serviceBlock("compose.production.yaml", name), "mem_reservation")!)
      .reduce((sum, value) => sum + value, 0);
    expect(deployGuide).toContain(`systemctl set-property osinara.slice MemoryLow=${total}M`);
  });

  it("keeps antivirus and the separate document parser out of the runtime", () => {
    const compose = readFileSync(new URL("compose.yaml", projectRoot), "utf8");
    const dockerfile = readFileSync(new URL("Dockerfile", projectRoot), "utf8");

    expect(compose.toLowerCase()).not.toContain("clamav");
    expect(compose).not.toContain("attachment-scanning");
    expect(compose).toContain("    read_only: true\n");
    expect(compose).toContain("      - no-new-privileges:true\n");
    expect(compose).not.toContain("document-parser");
    expect(compose).not.toContain("document-processing");
    expect(dockerfile).not.toContain("AS document-parser");
    expect(dockerfile).toContain("      poppler-utils \\\n");

    // Keep the removed parallel processing path out of the production source tree.
    for (const removedPath of REMOVED_DOCUMENT_PARSER_PATHS) {
      expect(existsSync(new URL(removedPath, projectRoot)), removedPath).toBe(false);
    }
    for (const removedPath of REMOVED_ANTIVIRUS_PATHS) {
      expect(existsSync(new URL(removedPath, projectRoot)), removedPath).toBe(false);
    }
  });

  it("keeps Docker control out of the agent and sandbox egress out of the app network", () => {
    const compose = readFileSync(new URL("compose.yaml", projectRoot), "utf8");
    const agent = compose.slice(
      compose.indexOf("\n  agent:\n"),
      compose.indexOf("\n  sandbox-runtime-image:\n"),
    );
    const runnerStart = compose.lastIndexOf("\n  sandbox-runner:\n");
    const runner = compose.slice(
      runnerStart,
      compose.indexOf("\n  sandbox-egress-proxy:\n", runnerStart),
    );

    expect(agent).not.toContain("/var/run/docker.sock");
    expect(runner).toContain("      - /var/run/docker.sock:/var/run/docker.sock\n");
    // A connector's data volume belongs to the agent alone; the runner starts its program with a
    // token for one command and never holds the volume.
    for (const volume of CONNECTOR_DECLARATIONS.flatMap((connector) => connector.infra.volumes)) {
      expect(agent).toContain(`      - ${volume}:/app/${volume}\n`);
      expect(runner).not.toContain(volume);
    }
    expect(runner).toContain("      - tool-environments:/runner/tools\n");
    expect(runner).toContain("      - sandbox-control\n");
    expect(runner).not.toContain("      - sandbox-egress\n");
    expect(compose).toContain("  sandbox-control:\n    internal: true\n");
    expect(compose).toContain("  sandbox-egress:\n    internal: true\n");
  });

  it.each(["compose.yaml", "compose.production.yaml"])(
    "gives the egress proxy in %s the API key encryption key and never the integration key",
    (file) => {
      const compose = readFileSync(new URL(file, projectRoot), "utf8");
      const start = compose.indexOf("\n  sandbox-egress-proxy:\n");
      const rest = compose.slice(start + 1);
      const proxy = rest.slice(0, rest.search(/\n {2}[a-z][a-z0-9-]*:\n/u));

      // The proxy faces sandbox traffic: a compromise there must not open the connectors' tokens.
      expect(proxy).toContain("SANDBOX_API_KEY_ENCRYPTION_KEY");
      expect(proxy).not.toContain("INTEGRATION_TOKEN_ENCRYPTION_KEY");
    },
  );

  it("ships native skill package assets in the production runtime", () => {
    const dockerfile = readFileSync(new URL("Dockerfile", projectRoot), "utf8");

    expect(dockerfile).toContain("COPY --from=build /app/agent ./agent\n");
    expect(dockerfile).not.toContain("COPY --from=build /app/resources ./resources\n");
  });

  it("installs system CA roots in the production agent runtime", () => {
    const dockerfile = readFileSync(new URL("Dockerfile", projectRoot), "utf8");
    const runtime = dockerfile.slice(
      dockerfile.indexOf("FROM node-base AS runtime"),
      dockerfile.indexOf("FROM nginx:", dockerfile.indexOf("FROM node-base AS runtime")),
    );

    // OAuth refresh and other HTTPS boundaries require the OS trust store in production.
    expect(runtime).toContain("ca-certificates");
    expect(runtime).toContain("rm -rf /var/lib/apt/lists/*");
  });

  // The agent cuts a GIF's middle frame with these tools (`agent/lib/attachments/animation-still.ts`),
  // and the tests cut real files with the same build.
  it("ships the image's own FFmpeg build, its sandbox and its license in the agent runtime and the test image", () => {
    const dockerfile = readFileSync(new URL("Dockerfile", projectRoot), "utf8");
    const stage = (name: string) => {
      const start = dockerfile.indexOf(` AS ${name}\n`);
      const end = dockerfile.indexOf("\nFROM ", start);
      return dockerfile.slice(start, end === -1 ? undefined : end);
    };
    // media-sandbox (services/media-sandbox/) runs every tool under Landlock and seccomp.
    const tools = "COPY --from=media-tools /opt/ffmpeg/bin/ffmpeg /opt/ffmpeg/bin/ffprobe /opt/ffmpeg/bin/media-sandbox /usr/local/bin/";

    expect(stage("runtime")).toContain(tools);
    expect(stage("runtime")).toContain(
      "COPY --from=media-tools /opt/ffmpeg/share/doc/ffmpeg/COPYING.LGPLv2.1 /usr/local/share/doc/ffmpeg/COPYING.LGPLv2.1",
    );
    expect(stage("test")).toContain(tools);
    expect(stage("media-tools")).toContain("sha256sum --check -");
    expect(stage("media-tools")).not.toContain("--enable-gpl");
    expect(stage("media-tools")).toContain("COPY services/media-sandbox/media-sandbox.c /tmp/media-sandbox.c");
    expect(stage("media-tools")).toContain("-static -Wall -Wextra -Werror -o /opt/ffmpeg/bin/media-sandbox /tmp/media-sandbox.c");
  });

  // The model's sandbox has no working package manager (no privileges), so tools it needs often
  // come with the image: on 04.11.2026 it looked for FFmpeg twice in a day, for audio and video (#463).
  it("ships Debian's FFmpeg in the sandbox runtime, where the model cannot install it", () => {
    const dockerfile = readFileSync(new URL("Dockerfile", projectRoot), "utf8");
    const start = dockerfile.indexOf(" AS sandbox-runtime\n");
    const sandbox = dockerfile.slice(start, dockerfile.indexOf("\nFROM ", start));

    expect(sandbox).toMatch(/apt-get install --no-install-recommends --yes \\\n(?: {6}[a-z0-9.+-]+ \\\n)* {6}ffmpeg \\\n/u);
    expect(sandbox).toContain("rm -rf /var/lib/apt/lists/*");
  });

  it("builds every Node application service from the runtime stage", () => {
    const compose = readFileSync(new URL("compose.yaml", projectRoot), "utf8");
    const workerEntrypoints = new Map([
      ["memory-embedding-worker", ".runtime/scripts/memory-embedding-worker.js"],
      ["telegram-ingress-worker", ".runtime/scripts/telegram-ingress-worker.js"],
    ]);

    // An explicit target prevents a later Dockerfile stage, such as Nginx edge, from silently
    // replacing the Node runtime when stages are reordered or appended.
    for (const serviceName of [
      "agent", "memory-embedding-worker", "telegram-ingress-worker",
    ]) {
      const serviceStart = compose.indexOf(`\n  ${serviceName}:\n`);
      const nextServiceOffset = compose.slice(serviceStart + 1).search(/\n  \S/);
      const serviceEnd = nextServiceOffset === -1
        ? undefined
        : serviceStart + nextServiceOffset + 1;
      const service = compose.slice(serviceStart, serviceEnd);

      expect(service, serviceName).toContain("      target: runtime\n");
      const workerEntrypoint = workerEntrypoints.get(serviceName);
      if (workerEntrypoint) {
        expect(service, serviceName).toContain(
          `    entrypoint: ["node", "${workerEntrypoint}"]\n`,
        );
      }
    }
  });

  it.each(POSTGRES_SERVICES)(
    "keeps orphaned processes away from the PostgreSQL server in %s",
    (file, name) => {
      const block = serviceBlock(file, name);

      // Docker kills a timed-out health check by its top process only. Under CMD-SHELL that was
      // the shell, and the pg_isready inside it passed to PID 1, the PostgreSQL server. Its exit
      // code 2, "no response", then read as a crashed backend: the server dropped every
      // connection and ran crash recovery on 28.10, 04.11 and 14.11 (#460). An init process
      // reaps any orphan instead, and pg_isready giving up before Docker leaves nothing to kill.
      expect(block, `${file}: ${name} runs without an init process`).toContain("\n    init: true\n");
      const test = block.match(/\n {6}test: (\[.*\])\n/u)?.[1];
      if (test === undefined) throw new Error(`${file}: ${name} has no health check command`);
      const command = JSON.parse(test) as string[];
      expect(command.slice(0, 2), `${file}: ${name} checks through a shell`).toEqual(["CMD", "pg_isready"]);
      const ownTimeoutFlag = command.indexOf("-t");
      expect(ownTimeoutFlag, `${file}: ${name} relies on the pg_isready default timeout`).toBeGreaterThan(1);
      const ownTimeout = Number(command[ownTimeoutFlag + 1]);
      expect(ownTimeout).toBeGreaterThan(0);
      expect(ownTimeout).toBeLessThan(healthCheckSeconds(block, "timeout"));
    },
  );

  it("lets a hung indexing worker become an unhealthy container", () => {
    // A live process doing nothing is the one failure this worker had no signal for: it exits
    // nothing, logs nothing, and the memories it should have indexed simply stop being findable.
    const compose = readFileSync(new URL("compose.production.yaml", projectRoot), "utf8");
    const serviceStart = compose.indexOf("\n  memory-embedding-worker:\n");
    const nextServiceOffset = compose.slice(serviceStart + 1).search(/\n  \S/u);
    const worker = compose.slice(
      serviceStart,
      nextServiceOffset === -1 ? undefined : serviceStart + nextServiceOffset + 1,
    );
    const workerScript = readFileSync(
      new URL("scripts/memory-embedding-worker.ts", projectRoot), "utf8",
    );

    expect(serviceStart).toBeGreaterThanOrEqual(0);
    expect(worker).toContain("healthcheck:");
    expect(worker).toContain(MEMORY_EMBEDDING_WORKER_READY_PATH);
    expect(worker).toContain(String(MEMORY_EMBEDDING_WORKER_STALE_MILLISECONDS));
    expect(workerScript).toContain("MEMORY_EMBEDDING_WORKER_READY_PATH");
    expect(workerScript).toContain("MEMORY_EMBEDDING_WORKER_STARTED_CODE");
  });

  it("runs no retired memory extraction worker in any stack", () => {
    for (const composeFile of ["compose.yaml", "compose.test.yaml", "compose.production.yaml"]) {
      const compose = readFileSync(new URL(composeFile, projectRoot), "utf8");
      expect(compose, composeFile).not.toContain("memory-extraction-worker");
    }
  });

  it("re-resolves the agent upstream after Docker replaces its container", () => {
    const nginx = readFileSync(new URL("infra/nginx.conf", projectRoot), "utf8");

    // Docker's embedded DNS must be queried after startup; a shared upstream zone lets Nginx
    // replace stale addresses without restarting the public webhook edge.
    expect(nginx).toContain("  resolver 127.0.0.11 valid=10s ipv6=off;\n");
    expect(nginx).toContain("    zone osinara_agent 64k;\n");
    expect(nginx).toContain("    server agent:3000 resolve;\n");
  });
});
