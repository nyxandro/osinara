/**
 * Proves the public address before anything big is downloaded.
 *
 * Exports:
 * - `proveAddress`: `edge` and HTTPS alone, then a certificate the whole internet trusts. Let's Encrypt
 *   connects to port 443 from outside to issue it, so the certificate also proves the port is open.
 * - `ownCertificate`: our certificate of a bare IP address, undefined for a name.
 *
 * Key constructs:
 * - The state file names the address and the files follow it, so a program cut off between the two
 *   repairs the files on the next run.
 * - sslip.io shares one certificate quota among all its users. When it is exhausted the installation
 *   moves to the bare IP by itself, visibly: no action of the person could help.
 */
import { join } from "node:path";

import { waitForTrustedHttps, type HttpsFailure } from "../address/https-proof.js";
import { createSelfSignedCertificate } from "../address/self-signed-certificate.js";
import type { StepHandle } from "../contracts.js";
import { InstallerError } from "../errors.js";
import { OWN_CERTIFICATE_KEY_PATH, OWN_CERTIFICATE_PATH } from "../host-contracts.js";
import { ENV_PATH, TLS_DIR } from "../host-layout.js";
import { pullImages } from "../images/image-pull.js";
import { describePorts, INSTALLER_PORTS } from "../preflight/host-ports.js";
import { EDGE_NETWORK } from "../state/docker-resources.js";
import { ensureFile, pathOn } from "../state/durable-files.js";
import { updateInstallationState, type InstallationState } from "../state/installation-state.js";
import { askAddress, ipAddress } from "./address-question.js";
import { stopForNow, type InstallContext } from "./context.js";
import type { DockerStack } from "./docker-stack.js";
import { replaceEnvironmentAddress, tlsFiles, type ChosenAddress } from "./release-files.js";
import { attemptStep, recordFailure, rethrowIfStopped } from "./retry.js";

const STEP = "public-https";
/** A certificate usually takes seconds; a refusal ends the wait at once. */
const CERTIFICATE_TIMEOUT_MS = 3 * 60 * 1_000;
const ENVIRONMENT_MODE = 0o600;
const FORWARDING_CODE = "OSINARA_INSTALL_EXTERNAL_PROXY_MISROUTED";
const GATEWAY_ERRORS: ReadonlySet<number> = new Set([502, 503, 504]);
/** `edge` has only just been started. */
const FORWARDING_ATTEMPTS = 6;
const FORWARDING_PAUSE_MS = 2_000;

/** The address does not work; `failure` says why in words. */
class AddressRefusal extends InstallerError {
  public constructor(public readonly failure: HttpsFailure) {
    super(failure.code, failure.message, { cause: failure.cause, hint: failure.hint });
  }
}

function isSharedNameExhausted({ addressKind, tlsMode }: InstallationState, error: unknown): boolean {
  if (addressKind !== "sslip" || tlsMode !== "managed" || !(error instanceof AddressRefusal)) return false;
  return error.failure.acme?.kind === "rate-limited" && error.failure.acme.limit === "shared-name";
}

type AddressAction = "change" | "ip" | "retry" | "stop" | "trust";

function addressOf({ addressKind, hostname, tlsMode }: InstallationState): ChosenAddress {
  return { hostname, kind: addressKind, tlsMode };
}

export async function ownCertificate(
  context: Pick<InstallContext, "host" | "now" | "run">, state: InstallationState,
): Promise<string | undefined> {
  if (state.addressKind !== "ip") return undefined;
  const { host, now, run } = context;
  const { certificatePem } = await createSelfSignedCertificate({
    certificatePath: pathOn(host, OWN_CERTIFICATE_PATH),
    ip: state.hostname,
    keyPath: pathOn(host, OWN_CERTIFICATE_KEY_PATH),
    now,
    run,
  });
  return certificatePem;
}

/** Brings the files in line with the address in the state; right files are left alone. */
async function applyAddress({ bundle, host }: InstallContext, state: InstallationState): Promise<void> {
  const environmentPath = pathOn(host, ENV_PATH);
  const environment = replaceEnvironmentAddress(await host.fs.readFile(environmentPath), state.hostname);
  await ensureFile(host, environmentPath, environment, ENVIRONMENT_MODE);
  for (const { bytes, mode, path } of tlsFiles(bundle, addressOf(state))) {
    await ensureFile(host, join(pathOn(host, TLS_DIR), path), bytes, mode);
  }
}

async function changeAddress(context: InstallContext, address: ChosenAddress): Promise<InstallationState> {
  return await updateInstallationState(context.host, {
    addressKind: address.kind, hostname: address.hostname, lastError: null, tlsMode: address.tlsMode,
  });
}

/** One attempt: null when the address works, otherwise why it does not. */
async function tryAddress(
  context: InstallContext, stack: DockerStack, state: InstallationState, step: StepHandle,
): Promise<HttpsFailure | null> {
  const { log, monotonicClock, now, requestHealth, sleep } = context;
  const managed = state.tlsMode === "managed";
  await applyAddress(context, state);
  const ca = await ownCertificate(context, state);
  await stack.startEdge();
  let attemptStartedAt = now();
  if (managed) {
    const { wasRunning } = await stack.startProxy();
    const ready = wasRunning ? await requestHealth({
      ca, connectTo: "127.0.0.1", url: `https://${state.hostname}/v1/health`,
    }) : null;
    // Traefik asks for a certificate once per start: after a refusal only a restart asks again.
    if (ready !== null && ready.tls !== "trusted") {
      attemptStartedAt = now();
      await stack.restartProxy();
    }
  }
  const startedAt = monotonicClock();
  const proof = await waitForTrustedHttps({
    attemptStartedAt,
    ca,
    clock: now,
    expect: "any-response",
    hostname: state.hostname,
    onWait: ({ last }) => {
      log.write("HTTPS_WAIT", { elapsedMs: monotonicClock() - startedAt, last });
      step.update(state.addressKind === "ip" ? "запускаю" : "жду сертификат");
    },
    readProxyLogs: managed ? stack.proxyLogs : null,
    requestHealth,
    sleep,
    timeoutMs: CERTIFICATE_TIMEOUT_MS,
  });
  if (proof.ok) return managed ? null : await proveForwarding(context, state);
  log.write("HTTPS_FAILED", { failure: proof.failure });
  return proof.failure;
}

/**
 * Somebody else's proxy answers with its own valid certificate even when it finds nobody behind the name.
 * `edge` already runs and answers "404" to `/` by itself, so a gateway error here means that requests do
 * not reach it, and nothing downloaded later would change that.
 */
async function proveForwarding(
  { log, requestHealth, sleep }: InstallContext, { hostname }: InstallationState,
): Promise<HttpsFailure | null> {
  for (let attempt = 1; ; attempt += 1) {
    const last = await requestHealth({ url: `https://${hostname}/` });
    if (last.status !== undefined && !GATEWAY_ERRORS.has(last.status)) return null;
    log.write("FORWARDING_MISSING", { attempt, last });
    if (attempt === FORWARDING_ATTEMPTS) {
      return {
        cause: new Error(`GET https://${hostname}/: status=${last.status ?? "none"} ${last.error ?? ""}`.trim()),
        code: FORWARDING_CODE,
        hint: `Если веб-сервер работает прямо на сервере, направьте имя на 127.0.0.1:${INSTALLER_PORTS.edge}. `
          + `Если он сам в Docker, выполните docker network connect ${EDGE_NETWORK} ИМЯ_ЕГО_КОНТЕЙНЕРА и направьте имя на http://edge:80. Если веб-сервер сам проверяет, жива ли Osinara, он прав: она запустится позже, поэтому просто продолжайте`,
        kind: "unhealthy",
        last,
        message: `Веб-сервер принимает https://${hostname}, но до Osinara запросы не доходят`,
      };
    }
    await sleep(FORWARDING_PAUSE_MS);
  }
}

function isForwardingUnproven(error: unknown): boolean {
  return error instanceof AddressRefusal && error.code === FORWARDING_CODE;
}

async function askAddressAction(
  context: InstallContext, state: InstallationState, error: unknown,
): Promise<AddressAction> {
  const managed = state.tlsMode === "managed";
  return await context.prompts.select<AddressAction>("Что делаем дальше?", [
    { label: "Попробовать ещё раз", value: "retry" },
    ...(managed ? [{ label: "Указать другой домен или обойтись без домена", value: "change" as const }] : []),
    // A proxy that checks the assistant itself answers "503" until it runs; the last step asks again.
    ...(isForwardingUnproven(error)
      ? [{ label: "Веб-сервер настроен правильно, продолжить", value: "trust" as const }] : []),
    ...(managed && state.addressKind !== "ip"
      ? [{ label: "Работать по IP-адресу, без имени", value: "ip" as const }] : []),
    { label: "Остановиться и продолжить позже", value: "stop" },
  ], { defaultValue: "retry" });
}

export async function proveAddress(
  context: InstallContext, stack: DockerStack, initial: InstallationState, publicIpv4: string,
): Promise<InstallationState> {
  const { engine, log, monotonicClock, output, signal, sleep } = context;
  let state = initial;
  await attemptStep(context, "address-images", "Готовлю защищённое соединение", async (step) => {
    await applyAddress(context, state);
    const images = [await stack.edgeImage(), ...(state.tlsMode === "managed" ? await stack.proxyImages() : [])];
    await pullImages({ client: engine, clock: monotonicClock, images, log, signal, sleep, step });
  });

  for (;;) {
    const current = state;
    let error: unknown;
    try {
      await context.progress.step(`Включаю адрес https://${current.hostname}`, async (step) => {
        const failure = await tryAddress(context, stack, current, step);
        // Thrown so that the step is shown as failed; the reason travels with it.
        if (failure !== null) throw new AddressRefusal(failure);
      });
      return current;
    } catch (caught) {
      rethrowIfStopped(context, caught);
      error = caught;
    }

    if (isSharedNameExhausted(current, error)) {
      output.warning("Бесплатные имена sslip.io сейчас не получают сертификаты: их общий лимит на всех исчерпан. Перехожу на адрес по IP");
      output.info("Бот будет работать как обычно. Для Google Почты и Календаря позже понадобится домен.");
      state = await changeAddress(context, ipAddress(publicIpv4));
      continue;
    }
    await recordFailure(context, STEP, error);
    output.failure(error);
    const next = await askAddressAction(context, current, error);
    if (next === "stop") throw stopForNow();
    if (next === "trust") return current;
    if (next === "ip") state = await changeAddress(context, ipAddress(publicIpv4));
    if (next === "change") {
      // Ports 80 and 443 are already held by our own Traefik, so they count as free here.
      const address = await askAddress(context, { publicIpv4, readPorts: async () => describePorts([]) });
      state = await changeAddress(context, address);
    }
  }
}
