/**
 * Production release contract test fixtures.
 *
 * Exports:
 * - `resolvedComposeSecurityFixture`: accepted resolved release Compose security surface; the agent mounts
 *   each installed connector's volume at `/app/<volume>`.
 * - `CONNECTOR_VOLUMES`: the installed connectors' volumes.
 * - `executeComposeSecurityPredicate`: invokes the real root deployment jq predicate.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { CONNECTOR_DECLARATIONS } from "../agent/connectors/declarations.js";

const projectRoot = new URL("../", import.meta.url);

export const CONNECTOR_VOLUMES: readonly string[] = CONNECTOR_DECLARATIONS.flatMap((connector) => connector.infra.volumes);

export function resolvedComposeSecurityFixture(): Record<string, unknown> {
  const logging = { driver: "json-file", options: { "max-file": "5", "max-size": "20m" } };
  const volume = (source: string, target: string, type = "volume", readOnly = false) => ({
    read_only: readOnly,
    source,
    target,
    type,
  });
  const service = (extra: Record<string, unknown> = {}) => ({ logging, ...extra });

  // The fixture mirrors `docker compose config --format json`, not authored YAML shorthand.
  return {
    services: {
      agent: service({
        depends_on: {
          migrate: { condition: "service_completed_successfully", required: true },
        },
        volumes: [
          ...CONNECTOR_VOLUMES.map((name) => volume(name, `/app/${name}`)),
          volume("network-access", "/app/network-access"),
          volume("workspace-data", "/app/workspaces"),
          volume("/opt/osinara/agent-model-providers.json", "/app/config/agent-model-providers.json", "bind", true),
        ],
      }),
      edge: service({
        networks: { "app-network": null, "edge-frontend": null },
        ports: [{ host_ip: "127.0.0.1", published: "8082", target: 80 }],
      }),
      "memory-embedding": service({
        volumes: [volume("memory-embedding-model-e5", "/data")],
      }),
      "memory-embedding-worker": service(),
      migrate: service(),
      postgres: service({ volumes: [volume("postgres-data", "/var/lib/postgresql/data")] }),
      "sandbox-egress-proxy": service({
        networks: { "app-network": null, "sandbox-egress": { aliases: ["sandbox-trusted-egress-proxy"] } },
        volumes: [volume("network-access", "/app/network-access", "volume", true)],
      }),
      "sandbox-runner": service({
        volumes: [
          volume("/var/run/docker.sock", "/var/run/docker.sock", "bind"),
          volume("tool-environments", "/runner/tools"),
          volume("workspace-data", "/runner/workspaces"),
        ],
      }),
      "sandbox-runtime-image": service(),
      "telegram-ingress-worker": service(),
    },
  };
}

export function executeComposeSecurityPredicate(config: Record<string, unknown>): void {
  execFileSync("bash", [
    "-c",
    'source "$1"; validate_resolved_compose_security -',
    "bash",
    fileURLToPath(new URL("scripts/production-deploy/release.sh", projectRoot)),
  ], { input: JSON.stringify(config), stdio: ["pipe", "pipe", "pipe"] });
}
