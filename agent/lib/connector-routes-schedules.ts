/**
 * Connectors' HTTP addresses and minute schedules beside the core's (#596).
 *
 * Exports:
 * - `withConnectorRoutes`: the core's routes, then each loaded connector's, then a 503 page on every
 *   address a failed connector declared that nobody answers yet.
 * - `withConnectorSchedules`: the core's schedules, then each loaded connector's. A connector's task gives
 *   only its work; the core runs it inside the release's admission gate and reports its heartbeat after the
 *   work completed, the order every core dispatcher keeps (`schedule-heartbeat.ts`). While a connector is
 *   down since start, `connector-load-failed` logs its failure again every five minutes: the start logged it
 *   once, and the alert reads a 15-minute window, so without the repeat it would resolve while the service
 *   is still gone until a release.
 *
 * A failed connector's address keeps answering, so an old sign-in link gets a page that says the
 * service is down rather than a bare 404; its handler never runs, so nothing the link carries is used.
 * The loader already checks names between connectors; the core's names are checked here, at the start,
 * because the loader cannot know them. A name taken from the core stops the start with
 * `AGENT_CONNECTOR_CORE_NAME_CONFLICT`.
 */
import type { ConnectorSchedule } from "../connectors/host/contract.js";
import type { FailedConnector, LoadedConnector } from "../connectors/loaded-connectors.js";
import type { RuntimeSchedule } from "../runtime/scheduler.js";
import { HEALTH_ROUTE, type RuntimeRoute } from "../runtime/server.js";
import { AppError } from "./app-error.js";
import { withRuntimeAdmission } from "./runtime-maintenance.js";
import { withConnectorScheduleHeartbeat } from "./schedule-heartbeat.js";

const UNAVAILABLE_CODE = "AGENT_CONNECTOR_UNAVAILABLE";
const LOAD_FAILED_SCHEDULE = "connector-load-failed";
// Within the alert's 15-minute window even when one minute of the scheduler is lost (it does not catch up).
const LOAD_FAILED_CRON = "*/5 * * * *";

interface Connectors {
  readonly failed: readonly FailedConnector[];
  readonly loaded: readonly LoadedConnector[];
}

const routeKey = (route: { readonly method: string; readonly path: string }) => `${route.method} ${route.path}`;

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function unavailablePage(title: string): Response {
  const text = escapeHtml(`Подключение «${title}» сейчас недоступно из-за сбоя на сервере. Попробуйте позже. Код: ${UNAVAILABLE_CODE}`);
  const heading = "Подключение недоступно";
  const body = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${heading}</title><body><main><h1>${heading}</h1><p>${text}</p><p>Можно закрыть эту страницу и вернуться в Telegram.</p></main></body></html>`;
  return new Response(body, {
    headers: {
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'",
      "content-type": "text/html; charset=utf-8",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
    status: 503,
  });
}

function unavailableRoutes(connector: FailedConnector): RuntimeRoute[] {
  const { declaration, reason } = connector;
  return declaration.routePaths.map(({ method, path }) => ({
    async handle() {
      console.warn(JSON.stringify({ code: "AGENT_CONNECTOR_ROUTE_UNAVAILABLE", connector: declaration.name, method, path, reason }));
      return unavailablePage(declaration.title);
    },
    method,
    path,
  }));
}

export function withConnectorRoutes(core: readonly RuntimeRoute[], connectors: Connectors): RuntimeRoute[] {
  const taken = new Set([...core.map(routeKey), `GET ${HEALTH_ROUTE}`, `POST ${HEALTH_ROUTE}`]);
  const handled = connectors.loaded.flatMap(({ declaration, runtime }) =>
    (runtime.routes ?? []).map((route) => ({ connector: declaration.name, route })));
  const unavailable = connectors.failed.flatMap((failed) =>
    unavailableRoutes(failed).map((route) => ({ connector: failed.declaration.name, route })));
  for (const { connector, route } of [...handled, ...unavailable]) {
    if (taken.has(routeKey(route))) {
      throw new AppError(
        "AGENT_CONNECTOR_CORE_NAME_CONFLICT",
        `Подключение «${connector}» назвало адрес так же, как ядро: ${routeKey(route)}. Переименуйте адрес подключения`,
      );
    }
  }
  // Loading already refused a second connector on a loaded one's address (`name_conflict`), so loaded routes
  // never repeat. A refused or twice-installed connector still declares that address: its 503 page stands
  // only where nobody answers yet, or the server would refuse the duplicate and stop the start.
  const answered = new Set(handled.map(({ route }) => routeKey(route)));
  const pages = unavailable.filter(({ route }) => {
    if (answered.has(routeKey(route))) return false;
    answered.add(routeKey(route));
    return true;
  });
  return [...core, ...handled.map(({ route }) => route), ...pages.map(({ route }) => route)];
}

function loadFailedRepeat(failed: readonly FailedConnector[]): RuntimeSchedule[] {
  if (failed.length === 0) return [];
  return [{
    cron: LOAD_FAILED_CRON,
    name: LOAD_FAILED_SCHEDULE,
    run() {
      for (const { declaration, reason } of failed) {
        console.error(JSON.stringify({ code: "AGENT_CONNECTOR_LOAD_FAILED", connector: declaration.name, reason, repeated: true }));
      }
    },
  }];
}

export function withConnectorSchedules(core: readonly RuntimeSchedule[], connectors: Connectors): RuntimeSchedule[] {
  const taken = new Set([...core.map((schedule) => schedule.name), LOAD_FAILED_SCHEDULE]);
  const added = connectors.loaded.flatMap(({ declaration, runtime }) =>
    (runtime.schedules ?? []).map((schedule) => ({ connector: declaration.name, schedule })));
  for (const { connector, schedule } of added) {
    if (taken.has(schedule.name)) {
      throw new AppError(
        "AGENT_CONNECTOR_CORE_NAME_CONFLICT",
        `Подключение «${connector}» назвало задачу по расписанию так же, как ядро: ${schedule.name}. Переименуйте задачу подключения`,
      );
    }
  }
  return [...core, ...added.map(({ schedule }) => connectorTask(schedule)), ...loadFailedRepeat(connectors.failed)];
}

function connectorTask(schedule: ConnectorSchedule): RuntimeSchedule {
  return {
    cron: schedule.cron,
    name: schedule.name,
    run({ waitUntil }) {
      waitUntil(withRuntimeAdmission("ordinary", () => withConnectorScheduleHeartbeat(schedule.name, () => schedule.run())));
    },
  };
}
