/**
 * The application as one composition: the runtime, its channels, the HTTP server and the scheduler.
 *
 * Export:
 * - `startApplication`: starts everything on the given database connection settings and returns a
 *   handle that stops the server and the scheduler. `agent/main.ts` runs it as the process; the
 *   end-to-end test runs the same composition with a scripted model and test doubles of Telegram
 *   and the sandbox runner.
 *
 * Start, in order:
 * 1. The runner lock: one agent process per database; a second one stops here with
 *    `AGENT_RUNTIME_ALREADY_RUNNING`. Then the owner-approved network access grants and the
 *    granted sandbox API keys are published again from the database for the sandbox egress proxy.
 * 2. The runtime: Osinara's agent, the model call, sandboxes, compaction, and an observer per
 *    channel (Telegram delivers, the memory review only records how its turn ended).
 * 3. Recovery: turns an earlier process left running continue from the journal, and what it left
 *    unreported (a card not shown, an end not reported) is reported.
 * 4. The HTTP server: the Telegram webhook, the internal drain the ingress worker calls, the Google
 *    OAuth callback, the internal API key usage route the egress proxy calls and the health check;
 *    then connectors' addresses, and a page saying the service is down on those of a failed one.
 * 5. Background tasks (#519): their own dispatcher, outside the deploy admission; their questions and
 *    outcomes reach the chat on the wake-up slot.
 * 6. The minute scheduler: reminders and approval timeouts, scheduled runs, memory review, the
 *    software update check, the reminders' Google Calendar, and recovery again for turns whose
 *    start a deploy held back; then connectors' schedules.
 *
 * The addresses and schedules are put together before step 3, so a connector's one named like the
 * core's stops the start before any work (`AGENT_CONNECTOR_CORE_NAME_CONFLICT`).
 */
import { createTelegramIngress, telegramChannelHooks, telegramTurnEvents } from "./channels/telegram.js";
import { googleOAuthRoutes } from "./channels/google-oauth.js";
import { FAILED_CONNECTORS, LOADED_CONNECTORS } from "./connectors/loaded-connectors.js";
import { createMemoryReviewStart, MEMORY_REVIEW_CHANNEL_KIND, memoryReviewTurnEvents } from "./channels/memory-review.js";
import { privateQuestionObserver } from "./channels/private-question.js";
import { syncPrivateQuestionCommands } from "./lib/private-questions/private-question-commands.js";
import { createPrivateQuestionIngress } from "./lib/private-questions/private-question-ingress.js";
import { PRIVATE_QUESTION_CHANNEL_KIND } from "./lib/private-questions/private-question-turn.js";
import { SANDBOX_RUNNER_BASE_URL, TELEGRAM_INGRESS_LEASE_MS } from "./config.js";
import { createScheduleCheckRunner } from "./lib/agent-schedules/agent-schedule-check-runner.js";
import { AGENT_SCHEDULE_CONVERSATION_ADMISSION_MILLISECONDS } from "./lib/agent-schedules/agent-schedule-config.js";
import type { ScheduledChatStart } from "./lib/agent-schedules/agent-schedule-dispatcher.js";
import { createConversationWakeupProcessor } from "./lib/conversation-wakeups/conversation-wakeup-drain.js";
import { closeBackgroundTaskBrowser } from "./lib/background-tasks/background-task-browser.js";
import { createBackgroundTaskDispatcher } from "./lib/background-tasks/background-task-dispatcher.js";
import { createBackgroundTaskEventProcessor } from "./lib/background-tasks/background-task-events.js";
import { BACKGROUND_TASK_CHANNEL_KIND } from "./lib/background-tasks/background-task-session.js";
import { backgroundTaskObserver } from "./lib/background-tasks/background-task-turn-events.js";
import { conversationWakeupRepository } from "./lib/conversation-wakeups/conversation-wakeup-repository.js";
import { createConversationWakeupTurn } from "./lib/conversation-wakeups/conversation-wakeup-turn-start.js";
import { database, openDedicatedConnection } from "./lib/database.js";
import { networkAccessPublisher } from "./lib/network-access/network-access-projection.js";
import { apiKeyPublisher } from "./lib/api-keys/api-key-projection.js";
import { apiKeyUsageRoute } from "./lib/api-keys/api-key-usage-route.js";
import { withConnectorRoutes, withConnectorSchedules } from "./lib/connector-routes-schedules.js";
import { handleBotMembershipUpdate } from "./lib/group-connection/group-connection-membership.js";
import { isTelegramGroupDisconnected } from "./lib/group-connection/group-connection-repository.js";
import { withRuntimeAdmission } from "./lib/runtime-maintenance.js";
import { SandboxRunnerClient } from "./lib/sandbox-runner/runner-client.js";
import { AppError } from "./lib/app-error.js";
import { createApprovalTimeoutResolver } from "./lib/telegram-hitl/approval-timeout.js";
import { finalizeTimedOutPrompt } from "./lib/telegram-hitl/approval-timeout-prompt.js";
import { approvalTimeoutRepository } from "./lib/telegram-hitl/approval-timeout-repository.js";
import type { RuntimeAgent } from "./runtime/agent-definition.js";
import { createTurnDispatcher, type TurnDispatcher } from "./runtime/dispatch.js";
import { respondInSession } from "./runtime/respond.js";
import { acquireRunnerLock } from "./runtime/runner-lock.js";
import { startScheduler } from "./runtime/scheduler.js";
import { startRuntimeServer } from "./runtime/server.js";
import { registerTelegramGroupSendGate } from "./runtime/telegram/api.js";
import { createTelegramChannel, telegramWebhookRoutes } from "./runtime/telegram/telegram-channel.js";
import { handleWidgetQuery } from "./lib/widgets/widget-press.js";
import { widgetWebhookSecret } from "./lib/widgets/widget-webhook-secret.js";
import { summarizeWithModel } from "./runtime/turn/compaction.js";
import { lifecycleTurnObserver } from "./runtime/turn/lifecycle-observer.js";
import { callStepModel } from "./runtime/turn/model-call.js";
import { routeTurnObservers } from "./runtime/turn/observer-routing.js";
import { createSessionSandboxes } from "./sandbox.js";
import { agentScheduleCheckDispatchSchedule } from "./schedules/agent-schedule-check-dispatch.js";
import { calendarMirrorDispatchSchedule } from "./schedules/calendar-mirror-dispatch.js";
import { agentScheduleDispatchSchedule } from "./schedules/agent-schedule-dispatch.js";
import { memoryReviewDispatchSchedule } from "./schedules/memory-review-dispatch.js";
import { reminderDispatchSchedule } from "./schedules/reminder-dispatch.js";
import { answerResendNoticesSchedule } from "./schedules/answer-resend-notices.js";
import { softwareUpdateCheckSchedule } from "./schedules/software-update-check.js";
import { turnResumeAccess } from "./lib/turn-resume-access.js";

export const TELEGRAM_WEBHOOK_ROUTE = "/v1/telegram";
export const TELEGRAM_DRAIN_ROUTE = "/v1/telegram-drain";
// A waiting turn checks again this often when no turn of this process signals that its session moved on.
const TURN_WAIT_MILLISECONDS = 1_000;
// How long the start waits for reports of turns an earlier process left unreported.
const STARTUP_REPORTS_WAIT_MILLISECONDS = 30_000;
// How often background tasks are looked for, and how soon a stop request cuts a task's step.
const BACKGROUND_TASK_POLL_MILLISECONDS = 3_000;

async function readRuntimePhase(): Promise<string> {
  const result = await database().query<{ phase: string }>("SELECT phase FROM runtime_maintenance WHERE singleton");
  const phase = result.rows[0]?.phase;
  if (phase === undefined) throw new AppError("AGENT_RUNTIME_MAINTENANCE_MISSING", "Не удалось проверить готовность обработки запросов");
  return phase;
}

export interface ApplicationOptions {
  readonly agent: RuntimeAgent;
  readonly botToken: string;
  readonly botUsername: string;
  readonly host: string;
  /**
   * Another process took the runner lock while this one had lost its connection: this process
   * must stop at once, or both would run the same turns.
   */
  readonly onRunnerLockTaken: () => void;
  readonly port: number;
  /**
   * This process's identity in the turn journal. One agent process runs at a time (the runner
   * lock): turns claimed under any other runner id are taken over at start and every minute.
   */
  readonly runnerId: string;
  readonly sandboxRunnerBaseUrl: string;
  readonly webhookSecretToken: string;
}

export interface RunningApplication {
  readonly port: number;
  /**
   * No new requests or schedule cycles; running work, background turns included, gets
   * `graceMilliseconds` and is never cancelled. The runner lock goes with the process: a turn still
   * running here after the grace is not taken over by a next process while this one runs it.
   */
  stop(graceMilliseconds: number): Promise<void>;
}

/**
 * A person's answer arrives through the server, so it must not close a parked turn before that
 * turn's report. A report stuck on Telegram does not keep the bot closed: past the bound it goes
 * on in the background, as reports of later minutes do.
 */
async function reportsBeforeRequests(dispatcher: TurnDispatcher): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), STARTUP_REPORTS_WAIT_MILLISECONDS); });
  const settled = await Promise.race([dispatcher.reportsIdle().then(() => "done" as const), bound]);
  clearTimeout(timer);
  if (settled === "late") console.warn(JSON.stringify({ code: "AGENT_RUNTIME_START_REPORTS_PENDING" }));
}

export async function startApplication(options: ApplicationOptions): Promise<RunningApplication> {
  const db = database();
  const runnerLock = await acquireRunnerLock(openDedicatedConnection, options.onRunnerLockTaken);
  // The sandbox egress proxy reads only the published grant file; rebuild it from the database
  // before any turn can run, which also repairs a publication lost to a crash.
  await networkAccessPublisher.publish();
  await apiKeyPublisher.publish();
  // Before anything can send: no write reaches a group the owner disconnected, whatever path (#465).
  registerTelegramGroupSendGate(async (chatId) => !await isTelegramGroupDisconnected(chatId));
  const telegram = createTelegramChannel({
    botToken: options.botToken,
    botUsername: options.botUsername,
    database: db,
    events: telegramTurnEvents,
    ...telegramChannelHooks,
  });
  // Turns and monitor checks open a chat's sandbox the same way, from the same verified identity.
  const sessionSandboxes = createSessionSandboxes({ baseUrl: options.sandboxRunnerBaseUrl, database: db });
  const runtime = {
    agent: options.agent,
    callModel: callStepModel,
    database: db,
    observer: routeTurnObservers({
      [BACKGROUND_TASK_CHANNEL_KIND]: backgroundTaskObserver(),
      [MEMORY_REVIEW_CHANNEL_KIND]: lifecycleTurnObserver(memoryReviewTurnEvents),
      [PRIVATE_QUESTION_CHANNEL_KIND]: privateQuestionObserver,
      telegram: telegram.observer,
    }),
    runnerId: options.runnerId,
    sandbox: sessionSandboxes,
    summarize: summarizeWithModel,
  };
  const dispatcher = createTurnDispatcher({
    // A turn that already exists may finish while a deploy drains, never once it is frozen.
    admit: (work) => withRuntimeAdmission("callback", work),
    // Recovery finishes an interrupted turn only while its person and chat still have access (#542).
    resumeAccess: turnResumeAccess,
    runnerLock,
    runtime,
    waitMilliseconds: TURN_WAIT_MILLISECONDS,
  });
  // Background tasks (#519) run their turns on their own signal and outside the deploy admission.
  const sandboxRunner = new SandboxRunnerClient(SANDBOX_RUNNER_BASE_URL);
  const backgroundTasks = createBackgroundTaskDispatcher({
    closeTaskBrowser: (task) => closeBackgroundTaskBrowser(sandboxRunner, task),
    holdsRunnerLock: () => runnerLock.ensureHeld(),
    now: () => new Date(),
    pollMilliseconds: BACKGROUND_TASK_POLL_MILLISECONDS,
    readPhase: readRuntimePhase,
    runtime,
  });

  const createWakeupTurn = createConversationWakeupTurn({
    admissionMilliseconds: AGENT_SCHEDULE_CONVERSATION_ADMISSION_MILLISECONDS,
    database: db,
    now: () => new Date(),
    repository: conversationWakeupRepository,
  });
  const ingress = createTelegramIngress({
    dispatch: telegram.dispatch,
    privateQuestions: createPrivateQuestionIngress({ database: db, runTurn: dispatcher.run }),
    // A background task's question or outcome takes the wake-up slot only when no wake-up is due.
    processConversationWakeup: async ({ slots }) => await createConversationWakeupProcessor({
      createTurn: createWakeupTurn,
      leaseMilliseconds: TELEGRAM_INGRESS_LEASE_MS,
      repository: conversationWakeupRepository,
      runTurn: dispatcher.run,
      slots,
    })() || await createBackgroundTaskEventProcessor({ database: db, now: () => new Date(), runTurn: dispatcher.run, slots })(),
    runTurn: dispatcher.run,
  });
  const startInChat: ScheduledChatStart = async (target, message, { auth }) => {
    const started = await telegram.receive(target, message, { auth, kind: "scheduled" });
    dispatcher.start(started.turnId);
    return { sessionId: started.sessionId };
  };

  // Built before anything runs: a connector address or schedule named like the core's stops the start here.
  const routes = withConnectorRoutes([
    ...telegramWebhookRoutes({
      drainRoute: TELEGRAM_DRAIN_ROUTE,
      onBotMembership: (membership, context) => handleBotMembershipUpdate(membership, (work) => context.waitUntil(work)),
      onDrain: (context) => ingress.drain(context),
      onVerifiedUpdate: (context) => ingress(context),
      onWidgetQuery: async (raw, context) => {
        // A press is decided and written like a reply button's arrival: never while the application is
        // frozen for a backup. The error answers the webhook with 500, so Telegram delivers it again.
        const handled = await withRuntimeAdmission("callback", async () => { await handleWidgetQuery(raw); return true; });
        if (handled === null) throw new AppError("AGENT_WIDGET_QUERY_DEFERRED", "Нажатие в виджете отложено до конца обслуживания");
        await ingress.drain(context);
      },
      route: TELEGRAM_WEBHOOK_ROUTE,
      webhookSecretToken: options.webhookSecretToken,
      widgetSecretToken: widgetWebhookSecret(options.webhookSecretToken),
    }),
    ...googleOAuthRoutes(),
    apiKeyUsageRoute,
  ], { failed: FAILED_CONNECTORS, loaded: LOADED_CONNECTORS });
  const schedules = withConnectorSchedules([
    reminderDispatchSchedule({
      resolveTimedOutApprovals: createApprovalTimeoutResolver({
        finalizePrompt: finalizeTimedOutPrompt,
        repository: approvalTimeoutRepository,
        respond: (input) => respondInSession({ database: db, dispatcher }, input),
      }),
    }),
    agentScheduleDispatchSchedule(startInChat),
    agentScheduleCheckDispatchSchedule(createScheduleCheckRunner({ openSandbox: sessionSandboxes })),
    memoryReviewDispatchSchedule(createMemoryReviewStart({ database: db, dispatcher })),
    softwareUpdateCheckSchedule(),
    calendarMirrorDispatchSchedule(),
    answerResendNoticesSchedule(),
    { cron: "* * * * *", name: "turn-recovery", run: ({ waitUntil }) => waitUntil(dispatcher.recover()) },
  ], LOADED_CONNECTORS);

  await dispatcher.recover();
  backgroundTasks.start();
  // The `/me` menu follows the groups; a change made while the bot was down is caught up here. It never
  // rejects and must not hold the server back while Telegram is slow.
  void syncPrivateQuestionCommands("startup");
  await reportsBeforeRequests(dispatcher);
  const server = await startRuntimeServer({ host: options.host, port: options.port, routes });
  const scheduler = startScheduler({ schedules });
  console.info(JSON.stringify({ code: "AGENT_RUNTIME_STARTED", port: server.port }));
  return {
    port: server.port,
    async stop(graceMilliseconds) {
      // A task's turn is cut with the process and taken over by the next one; no new turn starts now.
      backgroundTasks.stop();
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const grace = new Promise<void>((resolve) => { graceTimer = setTimeout(resolve, graceMilliseconds); });
      await Promise.all([
        scheduler.stop(graceMilliseconds),
        server.close(graceMilliseconds),
        // Scheduled, recovered and reported turns run in the background, outside any request.
        Promise.race([dispatcher.idle(), grace]),
      ]);
      clearTimeout(graceTimer);
    },
  };
}
