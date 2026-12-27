/**
 * Where Telegram will find this server: a question about a domain, and facts about ports 80 and 443.
 *
 * Exports:
 * - `askAddress`: a checked address. Free ports mean Osinara serves HTTPS itself; taken ports mean the
 *   program that holds them has to pass requests on, and that is proven before going further.
 * - `ipAddress`: the bare IP with our own certificate, the way that needs nobody's permission.
 *
 * Nothing here ends the program: a wrong record or an unready proxy is checked again without retyping.
 */
import { networkInterfaces } from "node:os";

import { checkCustomDomain } from "../address/domain-check.js";
import { normalizeDomainInput, readableDomain } from "../address/domain-name.js";
import { explanationError, type Explanation } from "../address/explanation.js";
import { normalizeSslipHostname } from "../address/public-ip.js";
import { isInstallerError } from "../errors.js";
import { probeExternalProxy } from "../external-proxy-probe.js";
import { INSTALLER_PORTS, type PortReport } from "../preflight/host-ports.js";
import { stopForNow, type InstallContext } from "./context.js";
import type { ChosenAddress } from "./release-files.js";
import { rethrowIfStopped } from "./retry.js";

type AddressContext = Pick<
  InstallContext, "domainResolver" | "fetch" | "log" | "output" | "progress" | "prompts" | "signal"
>;

export interface AddressQuestion {
  readonly publicIpv4: string;
  /** Looks at the ports again, so freeing them in another window is noticed. */
  readonly readPorts: () => Promise<Pick<PortReport, "http" | "https">>;
}

export function ipAddress(publicIpv4: string): ChosenAddress {
  return { hostname: publicIpv4, kind: "ip", tlsMode: "managed" };
}

function ownIpv6(): string[] {
  return Object.values(networkInterfaces()).flatMap((entries) =>
    (entries ?? []).filter(({ family, internal }) => family === "IPv6" && !internal).map(({ address }) => address));
}

/** Null when the person decides to do without a domain after all. */
async function askManagedDomain(context: AddressContext, publicIpv4: string, first: string): Promise<string | null> {
  const { domainResolver: resolver, log, output, progress, prompts } = context;
  let input = first;
  for (;;) {
    const checked = await progress.step("Проверяю домен", () =>
      checkCustomDomain({ input, ownIpv6: ownIpv6(), publicIpv4, resolver }));
    if (checked.ok) return checked.hostname;
    // The refusal quotes what was typed, and a key pasted into the wrong question is typed text too.
    log.redact(input);
    log.write("DOMAIN_REFUSED", { cause: checked.cause, code: checked.code });
    output.failure(explanationError(checked));
    const next = await prompts.select("Что делаем с доменом?", [
      ...(checked.retryable ? [{ label: "Проверить ещё раз", value: "retry" as const }] : []),
      { label: "Ввести другой домен", value: "other" as const },
      { label: "Обойтись без домена", value: "none" as const },
    ], { defaultValue: checked.retryable ? "retry" : "other" });
    if (next === "none") return null;
    if (next === "other") input = await prompts.text("Домен");
  }
}

async function askManagedAddress(context: AddressContext, publicIpv4: string): Promise<ChosenAddress> {
  const { output, prompts } = context;
  output.info("Боту нужен адрес в интернете. Если у вас есть домен, создайте в его настройках запись типа A на");
  output.info(`${publicIpv4} и введите его имя. Без домена бот тоже работает: просто нажмите Enter.`);
  const input = await prompts.text("Домен", { optional: true, skipMeaning: "без домена" });
  const hostname = input === "" ? null : await askManagedDomain(context, publicIpv4, input);
  if (hostname !== null) return { hostname, kind: "domain", tlsMode: "managed" };
  return { hostname: normalizeSslipHostname(publicIpv4), kind: "sslip", tlsMode: "managed" };
}

async function askExternalHostname(context: AddressContext, publicIpv4: string): Promise<ChosenAddress> {
  const { output, prompts } = context;
  output.info("Введите домен, который ваш веб-сервер передаст боту. Без домена возьму бесплатное имя sslip.io.");
  let problem: Explanation | null = null;
  for (;;) {
    if (problem !== null) output.failure(explanationError(problem));
    const input = await prompts.text("Домен для бота", { optional: true, skipMeaning: "имя sslip.io" });
    if (input === "") return { hostname: normalizeSslipHostname(publicIpv4), kind: "sslip", tlsMode: "external" };
    context.log.redact(input);
    const name = normalizeDomainInput(input);
    if (name.ok) return { hostname: name.hostname, kind: "domain", tlsMode: "external" };
    problem = name;
  }
}

/** Null when the ports became free or the person wants them checked again. */
async function askExternalAddress(context: AddressContext, publicIpv4: string): Promise<ChosenAddress | null> {
  const { fetch, log, output, progress, prompts } = context;
  let address = await askExternalHostname(context, publicIpv4);
  for (;;) {
    const { hostname } = address;
    try {
      const proof = await progress.step(`Проверяю https://${readableDomain(hostname)}`, () =>
        probeExternalProxy({ fetch, hostname, listenPort: INSTALLER_PORTS.edge }));
      log.write("EXTERNAL_PROXY_PROOF", { hostname, proof });
      if (proof === "upstream-missing") {
        output.info("Веб-сервер отвечает, но за этим именем пока никого не нашёл. Дойдут ли запросы до Osinara, проверю сразу после её первого запуска.");
      }
      return address;
    } catch (error) {
      rethrowIfStopped(context, error);
      if (!isInstallerError(error)) throw error;
      output.failure(error);
    }
    const next = await prompts.select("Что делаем дальше?", [
      { label: "Прокси настроен, проверить ещё раз", value: "retry" },
      { label: "Ввести другой домен", value: "other" },
      { label: "Порты 80 и 443 освобождены, пусть HTTPS обслуживает Osinara", value: "ports" },
      { label: "Остановиться и продолжить позже", value: "stop" },
    ], { defaultValue: "retry" });
    if (next === "ports") return null;
    if (next === "stop") throw stopForNow();
    if (next === "other") address = await askExternalHostname(context, publicIpv4);
  }
}

export async function askAddress(context: AddressContext, question: AddressQuestion): Promise<ChosenAddress> {
  const { output, prompts } = context;
  for (;;) {
    const { http, https } = await question.readPorts();
    const taken = [http.explanation, https.explanation].filter((text) => text !== null);
    if (taken.length === 0) return await askManagedAddress(context, question.publicIpv4);
    output.warning(`${taken.join(". ")}. Osinara принимает сообщения Telegram через них`);
    const next = await prompts.select("Как поступить?", [
      { label: "Эта программа — мой веб-сервер, пусть передаёт запросы бота в Osinara", value: "external" },
      { label: "Программа освободила порты, проверить ещё раз", value: "retry" },
      { label: "Остановиться и продолжить позже", value: "stop" },
    ], { defaultValue: "external" });
    if (next === "stop") throw stopForNow();
    if (next === "external") {
      const address = await askExternalAddress(context, question.publicIpv4);
      if (address !== null) return address;
    }
  }
}
