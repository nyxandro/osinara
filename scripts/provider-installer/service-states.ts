/**
 * What `docker compose ps` says about Osinara's services, in words.
 *
 * Exports:
 * - `ONE_SHOT_SERVICES`: services whose success is to exit without an error.
 * - `ServiceState` / `parseServiceStates`: the JSON answer of old and new Compose versions.
 * - `describeServiceTroubles`: one phrase per service that is not doing its job.
 */
import { z } from "zod";

/** `restart: "no"` in `compose.production.yaml`: exiting without an error is their success. */
export const ONE_SHOT_SERVICES: readonly string[] = ["migrate", "sandbox-runtime-image"];

/** `Health` is empty for a service without a health check. */
const serviceStateSchema = z.object({ ExitCode: z.number(), Health: z.string(), Service: z.string(), State: z.string() });
export type ServiceState = z.infer<typeof serviceStateSchema>;

export interface ServiceTrouble {
  readonly description: string;
  readonly service: string;
}

/** Older Compose prints one array, newer ones a line per container. */
export function parseServiceStates(bytes: Buffer): ServiceState[] {
  const text = bytes.toString("utf8").trim();
  const entries = text.startsWith("[") ? text : `[${text.split("\n").filter((line) => line !== "").join(",")}]`;
  return z.array(serviceStateSchema).parse(JSON.parse(entries));
}

function troubleOf(name: string, found: ServiceState | undefined): string | null {
  if (found === undefined) return `${name}: не создана`;
  if (found.State === "running") {
    if (found.Health === "starting") return `${name}: ещё запускается`;
    return found.Health === "unhealthy" ? `${name}: запущена, но не отвечает` : null;
  }
  if (found.State === "exited" && found.ExitCode === 0 && ONE_SHOT_SERVICES.includes(name)) return null;
  return found.State === "restarting" ? `${name}: падает и запускается снова` : `${name}: остановлена`;
}

export function describeServiceTroubles(
  expected: readonly string[],
  found: readonly ServiceState[],
): ServiceTrouble[] {
  return expected.flatMap((service) => {
    const description = troubleOf(service, found.find(({ Service }) => Service === service));
    return description === null ? [] : [{ description, service }];
  });
}
