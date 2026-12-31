/**
 * Alert rule contract tests.
 *
 * An alert that fires when nothing is wrong costs more than no alert at all: the duty reader
 * learns to skip this project, and the one alert that matters goes unread with the rest.
 *
 * Constructs covered:
 * - Scheduler heartbeat rules hold longer than the chain that delays the metric after a release.
 * - A connector that failed to load, to take in a secret or to give its tools raises an alert at once,
 *   on codes the application actually writes (#596).
 * - Every rule watching the embedding family ignores the codes that report normal operation.
 * - The worker announces itself through the shared constant instead of a second literal.
 * - The error burst ignores the sandbox proxy's records of connections that ended normally and of a
 *   site that did not open: one site is not an alert, a whole day of them is (#499).
 * - The alert on a day without a single opened site reads only the proxy's minute tally, waits for a
 *   full day of it, and stays silent on a day without attempts.
 * - The critical queue alert fires on a message nobody is serving, not on a chat busy with its own
 *   long turn; the long turn itself is a warning.
 * - Messages that keep failing in one chat raise a warning whatever the chat's pace.
 * - A scheduled scenario that failed or whose delivery is unconfirmed raises a warning.
 * - Every exporter metric the state rules read is one the exporter actually publishes.
 * - The memory log rules count only fields the application writes into the lines they count, and
 *   the memory usage alert reads only series those rules record, a silent stretch as zero.
 *
 * The rules are YAML installed on another host, so they are read as text here for the same reason
 * `production-deploy-window.test.ts` does: the two halves of each contract live in different files
 * and break silently.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { MEMORY_EMBEDDING_LIFECYCLE_CODES } from "../agent/lib/memory-config.js";
import {
  SANDBOX_EGRESS_ROUTINE_CODES,
  SANDBOX_EGRESS_SITE_FAILURE_CODES,
  SANDBOX_EGRESS_SITE_METRICS_CODE,
  SANDBOX_EGRESS_UPSTREAM_PROXY_FAILED_CODE,
} from "../services/sandbox-egress-proxy/egress-log.js";

const projectRoot = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, projectRoot), "utf8");

/**
 * How long the heartbeat metric can legitimately stay away after a release, from the moment the
 * deployment closes its noise window. Each step is bounded by configuration:
 *
 * - up to 60s until the next whole minute, because each dispatcher is `cron: "* * * * *"`;
 * - up to 60s of aggregation, because the log rule group runs at `interval: 1m`;
 * - up to 30s of evaluation, because this alert group runs at `interval: 30s`.
 *
 * The first cycle's own duration sits on top and has no bound in configuration: the memory review
 * dispatcher drains whatever the downtime accumulated. The hold therefore has to exceed these
 * three minutes with room to spare, not merely reach them.
 */
const RESUME_CHAIN_MINUTES = 3;
// A hold is a delay on a real outage too. Past ten minutes this alert would report later than
// OsinaraIngressStuck, which waits ten, and the family would notice before the alert did.
const MAX_HOLD_MINUTES = 10;

const rules = read("infra/monitoring/rules/metrics/osinara.yaml");
const stateRules = read("infra/monitoring/rules/metrics/osinara-state.yaml");
const exporter = read("infra/monitoring/collector/sql-exporter.yaml");
const logRules = read("infra/monitoring/rules/logs/osinara.yaml");

/** The files that write each log line the log rules count by its fields, read as text like the rules. */
const COUNTED_LINE_WRITERS: Record<string, readonly string[]> = {
  AGENT_MEMORY_RETRIEVAL_METRICS: [
    "agent/lib/prompt/turn-blocks.ts",
    "agent/lib/memory-observability.ts",
    // The branch diagnostics spread into the line are declared here.
    "agent/lib/memory-retrieval.ts",
  ],
  AGENT_MEMORY_USAGE_DIRECTIVE: ["agent/lib/memory-usage-report.ts"],
  AGENT_MODEL_CALL_METRICS: ["agent/lib/model-call-metrics.ts"],
  AGENT_ATTACHMENT_UNRECEIVED: ["agent/lib/attachments/telegram-workspace-attachments.ts"],
  AGENT_VOICE_UNRECEIVED: ["agent/lib/telegram-durable-ingress.ts"],
  [SANDBOX_EGRESS_SITE_METRICS_CODE]: ["services/sandbox-egress-proxy/egress-site-meter.ts"],
};

/** The log fields one LogsQL rule reads: its filters, its grouping and what it sums. */
function logRuleFields(expression: string): string[] {
  const filters = [...expression.matchAll(/\b([A-Za-z]+):"/gu)].map((match) => match[1]!);
  const grouping = [...expression.matchAll(/\bby \(([^)]*)\)/gu)]
    .flatMap((match) => match[1]!.split(",").map((field) => field.trim()));
  const sums = [...expression.matchAll(/\bsum\((\w+)\)/gu)].map((match) => match[1]!);
  // `project` and `code` are stream labels the collector attaches, not fields the line carries.
  return [...new Set([...filters, ...grouping, ...sums])]
    .filter((field) => field !== "project" && field !== "code");
}

function alertBlocks(name: string, source = rules): string[] {
  return source
    .split(/^ *- alert: /mu)
    .slice(1)
    .filter((block) => block.split("\n", 1)[0]!.trim() === name);
}

/**
 * The value of one key of the rule itself, read at the indentation of `expr:`, with a folded
 * scalar's continuation lines included. Text inside annotations sits deeper and never matches.
 */
function ruleField(block: string, key: string): string | null {
  const lines = block.split("\n");
  const indent = /^( +)expr:/mu.exec(block)?.[1];
  if (indent === undefined) return null;
  const start = lines.findIndex((line) => line.startsWith(`${indent}${key}:`));
  if (start === -1) return null;
  const inline = lines[start]!.slice(indent.length + key.length + 1).trim();
  if (!/^[>|]-?$/u.test(inline)) return inline;
  const continuation: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && !line.startsWith(`${indent} `)) break;
    continuation.push(line.trim());
  }
  return continuation.join(" ").trim();
}

/** Whether the rule counts a code, named outright or inside an alternation with `AGENT_` factored out. */
function watchesCode(block: string, code: string): boolean {
  const expression = ruleField(block, "expr") ?? "";
  if (expression.includes(`code="${code}"`)) return true;
  const suffix = code.replace(/^AGENT_/u, "");
  return /code=~"AGENT_\(([^"]+)\)"/u.exec(expression)?.[1]?.split("|").includes(suffix) === true;
}

/** The application's source files, tests left out. */
function applicationSources(): string[] {
  return ["agent", "scripts", "services"]
    .flatMap((root) => readdirSync(new URL(root, projectRoot), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts") && !entry.name.includes(".test"))
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8")));
}

function holdMinutes(block: string): number | null {
  const hold = ruleField(block, "for")?.match(/^(\d+)(m|s)$/u);
  if (hold === null || hold === undefined) return null;
  return hold[2] === "s" ? Number(hold[1]) / 60 : Number(hold[1]);
}

/**
 * A rule may drop a code by naming it outright or by leaving it out of an alternation that has
 * the shared `AGENT_` prefix factored out. Both forms are in use, and both count.
 */
function excludesCode(block: string, code: string): boolean {
  const expression = ruleField(block, "expr") ?? "";
  if (expression.includes(`code!="${code}"`)) return true;
  const suffix = code.replace(/^AGENT_/u, "");
  return /code!~"AGENT_\(([^"]+)\)"/u.exec(expression)?.[1]?.split("|").includes(suffix) === true;
}

describe("reading a rule", () => {
  it("counts an exclusion only inside the rule's own expression", () => {
    // A runbook that quotes the matcher must not pass for the rule actually applying it.
    const block = [
      "OsinaraExample",
      "        expr: >-",
      "          sum(log_code_lines_1m{code=~\"AGENT_MEMORY_EMBEDDING_.+\"}[5m]) > 0",
      "        annotations:",
      "          runbook: 'see code!=\"AGENT_MEMORY_EMBEDDING_WORKER_STARTED\"'",
      "",
    ].join("\n");

    expect(excludesCode(block, "AGENT_MEMORY_EMBEDDING_WORKER_STARTED")).toBe(false);
  });

  it("reads the hold of the rule, not a duration mentioned in its text", () => {
    const block = [
      "OsinaraExample",
      "        expr: up == 0",
      "        annotations:",
      "          description: 'for: 30m is what an older version used'",
      "",
    ].join("\n");

    expect(holdMinutes(block)).toBeNull();
  });
});

describe("osinara alert rules", () => {
  it("holds the scheduler heartbeat alerts longer than a release takes to report", () => {
    const blocks = alertBlocks("OsinaraSchedulerHeartbeatMissing");

    // One per minute dispatcher, the core's and each connector task's; which tasks those are is checked
    // both ways in `connector-infrastructure.test.ts`. All of them fire together, because all of them
    // wait on the same restart.
    const schedules = blocks.map((block) => /^ +schedule: (\S+)$/mu.exec(block)?.[1]);
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    expect(new Set(schedules).size, "one rule per dispatcher").toBe(blocks.length);
    for (const block of blocks) {
      const hold = holdMinutes(block);
      expect(hold, `rule fires on a single evaluation:\n${block}`).not.toBeNull();
      expect(hold!, "hold must outlast the resume chain").toBeGreaterThan(RESUME_CHAIN_MINUTES);
      expect(hold!, "hold delays a real outage too").toBeLessThanOrEqual(MAX_HOLD_MINUTES);
    }
  });

  it.each(["OsinaraEmbeddingFailed", "OsinaraErrorBurst"])(
    "keeps %s off every code that reports normal operation",
    (alert) => {
      const [block] = alertBlocks(alert);

      expect(block, `the alert this guards has been renamed`).toBeDefined();
      expect(MEMORY_EMBEDDING_LIFECYCLE_CODES.length).toBeGreaterThan(0);
      for (const code of MEMORY_EMBEDDING_LIFECYCLE_CODES) {
        // Both rules match their family broadly, which is right for the codes that are failures
        // and wrong for the one that says the indexer is alive.
        expect(excludesCode(block!, code), `${alert} still counts ${code}`).toBe(true);
      }
    },
  );

  it("keeps OsinaraErrorBurst off the proxy records of connections that ended normally", () => {
    const [block] = alertBlocks("OsinaraErrorBurst");

    // A browser in the sandbox closes connections constantly: over two weeks of production the
    // proxy wrote 1255 such records, against 21 real rejections.
    expect(SANDBOX_EGRESS_ROUTINE_CODES.length).toBeGreaterThan(0);
    for (const code of SANDBOX_EGRESS_ROUTINE_CODES) {
      expect(excludesCode(block!, code), `OsinaraErrorBurst still counts ${code}`).toBe(true);
    }
  });

  it("keeps OsinaraErrorBurst off the one line every web search writes", () => {
    const [block] = alertBlocks("OsinaraErrorBurst");
    expect(excludesCode(block!, "WEB_SEARCH_METRICS")).toBe(true);
  });

  it("keeps OsinaraErrorBurst off a site that did not open", () => {
    const [block] = alertBlocks("OsinaraErrorBurst");

    // Three unreachable sites in one answer are the outside world, not a failure of the assistant;
    // the owner wants an alert only when no site opened for a whole day (#499).
    expect(SANDBOX_EGRESS_SITE_FAILURE_CODES.length).toBeGreaterThan(0);
    for (const code of SANDBOX_EGRESS_SITE_FAILURE_CODES) {
      expect(excludesCode(block!, code), `OsinaraErrorBurst still counts ${code}`).toBe(true);
    }
    // The host's Xray inbound failing is our own path, not a site, and stays an alert.
    expect(excludesCode(block!, SANDBOX_EGRESS_UPSTREAM_PROXY_FAILED_CODE)).toBe(false);
  });

  it("raises OsinaraSitesUnreachable only for a full day of attempts with nothing opened", () => {
    const [block] = alertBlocks("OsinaraSitesUnreachable");
    expect(block, "the alert this guards has been renamed").toBeDefined();
    const recorded = new Map([...logRules.matchAll(/^ *- record: (osinara_[a-z0-9_]+)\n *expr: '([^']*)'/gmu)]
      .map((match) => [match[1]!, match[2]!]));
    const expression = ruleField(block!, "expr") ?? "";
    const series = [...new Set([...expression.matchAll(/osinara_[a-z0-9_]+/gu)].map((match) => match[0]))];

    // The tally is the proxy's minute line: every site the bot reads, browses or fetches goes through it.
    expect(series.sort()).toEqual(["osinara_sandbox_egress_failed_1m", "osinara_sandbox_egress_opened_1m"]);
    for (const name of series) {
      expect(recorded.get(name), `${name} is not recorded`).toContain(`code:"${SANDBOX_EGRESS_SITE_METRICS_CODE}"`);
    }
    expect(recorded.get("osinara_sandbox_egress_opened_1m")).toContain("sum(opened)");
    expect(recorded.get("osinara_sandbox_egress_failed_1m")).toContain("sum(failed)");
    // A day with nothing opened, but only a day with attempts: a quiet day is not an outage.
    expect(expression).toMatch(/sum_over_time\(osinara_sandbox_egress_opened_1m\[24h\]\)\) == 0/u);
    expect(expression).toMatch(/sum_over_time\(osinara_sandbox_egress_failed_1m\[24h\]\)\) > 0/u);
    // Recording rules do not fill the past: until the hub holds a whole day of the tally, the window
    // would read an hour after installation as a day without a single opened site.
    expect(expression).toMatch(/count_over_time\(osinara_sandbox_egress_opened_1m\[1h\] offset 23h\)\) > 0/u);
  });

  // A photo, file or voice message that did not come through no longer fails the message: the agent
  // tells the person and nothing goes to the owner (16.11.2026), so OsinaraIngressFailing stops
  // seeing these. This alert is how the duty reader still learns of a run of them.
  it("raises OsinaraIncomingFilesUnreceived on a run of files Telegram or recognition failed", () => {
    const [block] = alertBlocks("OsinaraIncomingFilesUnreceived");
    expect(block, "the alert this guards has been renamed").toBeDefined();
    const recorded = new Map([...logRules.matchAll(/^ *- record: (osinara_[a-z0-9_]+)\n *expr: '([^']*)'/gmu)]
      .map((match) => [match[1]!, match[2]!]));

    expect(ruleField(block!, "expr")).toBe(
      'sum(sum_over_time({__name__=~"osinara_(attachment|voice)_unreceived_1m"}[1h])) >= 3',
    );
    // Only a failure outside the file counts: a file over 20 MB or a recording without speech is not one.
    expect(recorded.get("osinara_attachment_unreceived_1m")).toContain('code:"AGENT_ATTACHMENT_UNRECEIVED" reason:~"^telegram_failure$"');
    expect(recorded.get("osinara_voice_unreceived_1m"))
      .toContain('code:"AGENT_VOICE_UNRECEIVED" reason:~"^(telegram_failure|recognition_unavailable|interrupted)$"');
    // The lines it reads are its own signal, not part of the error burst.
    const [burst] = alertBlocks("OsinaraErrorBurst");
    for (const code of ["AGENT_ATTACHMENT_UNRECEIVED", "AGENT_VOICE_UNRECEIVED"]) {
      expect(excludesCode(burst!, code), `OsinaraErrorBurst still counts ${code}`).toBe(true);
    }
  });

  // #589: an answer whose send broke is no longer a failed turn and sends the owner nothing; the chat
  // gets a notice with a "send again" button. When that notice did not reach the chat either, nobody
  // but the duty reader can learn the answer was lost.
  it("raises OsinaraAnswerResendNoticeFailed when the notice of a broken answer did not reach its chat", () => {
    const [block] = alertBlocks("OsinaraAnswerResendNoticeFailed");
    expect(block, "the alert this guards has been renamed").toBeDefined();
    expect(ruleField(block!, "expr")).toBe(
      'sum(sum_over_time(log_code_lines_1m{project="osinara-production", code="AGENT_TELEGRAM_RESEND_NOTICE_FAILED"}[15m])) > 0',
    );
    expect(read("agent/lib/answer-resend/answer-resend-notices.ts")).toContain('"AGENT_TELEGRAM_RESEND_NOTICE_FAILED"');
    // The course of an offer and a chat that refused the bot are no errors of the application.
    const [burst] = alertBlocks("OsinaraErrorBurst");
    for (const code of [
      "AGENT_ANSWER_RESEND_OFFERED", "AGENT_ANSWER_RESEND_NOTICE_SENT", "AGENT_ANSWER_RESENT", "AGENT_ANSWER_RESEND_SESSION_GONE",
      "AGENT_TELEGRAM_RESEND_NOTICE_REFUSED", "AGENT_ANSWER_RESEND_FORBIDDEN", "AGENT_ANSWER_RESEND_REFUSED", "AGENT_ANSWER_RESEND_UNCLEAR",
    ]) {
      expect(excludesCode(burst!, code), `OsinaraErrorBurst still counts ${code}`).toBe(true);
    }
    for (const code of ["AGENT_TELEGRAM_RESEND_NOTICE_FAILED", "AGENT_ANSWER_RESEND_FAILED", "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS"]) {
      expect(excludesCode(burst!, code), `OsinaraErrorBurst no longer counts ${code}`).toBe(false);
    }
  });

  // A dropped or refused connection gets no answer from the hub, so no AGENT_MODEL_TRANSIENT_RESPONSE
  // line: on 14.11.2026 151 failed calls went by without OsinaraModelTransientBurst (#492).
  it("holds OsinaraModelDown from a failed model call until the first successful one (#541)", () => {
    // 17.11.2026 the hub was down an hour; with no one writing, the bot made no calls, and the burst alert
    // went out after ten minutes. This one stays until a call succeeds after the failure.
    const [block] = alertBlocks("OsinaraModelDown");
    expect(block, "the alert this guards has been renamed").toBeDefined();
    expect(ruleField(block!, "expr"))
      .toBe("max(tlast_over_time(osinara_model_call_failed_1m[12h])) - 60 > time() - min(osinara_model_last_success_age_seconds)");
    expect(ruleField(block!, "for")).toBe("5m");
    expect(exporter).toContain("metric_name: osinara_model_last_success_age_seconds");
  });

  it("raises OsinaraWorkspaceDeletionFailed on the first parked workspace deletion (#538)", () => {
    const [block] = alertBlocks("OsinaraWorkspaceDeletionFailed");
    expect(block, "the alert this guards has been renamed").toBeDefined();
    expect(ruleField(block!, "expr"))
      .toBe('sum(sum_over_time(log_code_lines_1m{project="osinara-production", code="AGENT_WORKSPACE_DELETION_FAILED"}[15m])) > 0');
    expect(read("agent/lib/workspaces/workspace-deletion.ts")).toContain('code: "AGENT_WORKSPACE_DELETION_FAILED"');
  });

  it("raises OsinaraModelCallsFailing on failed model calls, a lost connection included", () => {
    const [block] = alertBlocks("OsinaraModelCallsFailing");
    expect(block, "the alert this guards has been renamed").toBeDefined();
    const recorded = new Map([...logRules.matchAll(/^ *- record: (osinara_[a-z0-9_]+)\n *expr: '([^']*)'/gmu)]
      .map((match) => [match[1]!, match[2]!]));

    expect(ruleField(block!, "expr")).toBe("sum(sum_over_time(osinara_model_call_failed_1m[10m])) > 5");
    expect(recorded.get("osinara_model_call_failed_1m"))
      .toBe('project:"osinara-production" code:"AGENT_MODEL_CALL_METRICS" outcome:"failed" | stats by (outcome) count() as value');
    // The wrapper writes "failed" for a call that did not start and for one cut off mid-answer, and
    // "cancelled" for a call its turn stopped, which the alert leaves out (#573 added the failure's
    // fields, so the choice lives in one helper used on every thrown path).
    const writer = read("agent/lib/model-call-metrics.ts");
    expect(writer).toContain('signal?.aborted ? { outcome: "cancelled" } : { outcome: "failed", ...errorCauseFields(error, { providerText }) }');
    expect(writer.match(/\.\.\.thrownOutcome\(params\.abortSignal, error\)/gu)).toHaveLength(2);
    expect(writer).toContain("catch (error) { recordThrown(error);");
    expect(writer).toContain('if (part.type === "error") recordThrown(part.error, true);');
  });

  it("reports an indexing failure only from the indexer, not from a turn reading memory", () => {
    const [block] = alertBlocks("OsinaraEmbeddingFailed");
    const expression = ruleField(block!, "expr") ?? "";

    // The agent writes the same AGENT_MEMORY_EMBEDDING_PROVIDER_* codes when a search cannot
    // reach the service. 08.10 such a read failure fired this alert, and its runbook sent the duty
    // reader to an indexer with no failed job (#352); OsinaraMemorySemanticBranchDown owns reads.
    expect(expression).toContain('service="memory-embedding-worker"');
  });

  it("watches background tasks through metrics the collector exports from the view (#519)", () => {
    const expected = {
      OsinaraBackgroundTaskQueueStalled: "osinara_background_task_queue_stalled_age_seconds > 600",
      OsinaraBackgroundTaskStuck: "osinara_background_task_stuck_age_seconds > 900",
      OsinaraBackgroundTaskUnreported: "osinara_background_task_unreported_age_seconds > 900",
    };
    for (const [alert, condition] of Object.entries(expected)) {
      const [block] = alertBlocks(alert, stateRules);
      // The whole condition before the deploy grace, so a changed threshold (> 6000) fails too.
      const [threshold, grace] = (ruleField(block!, "expr") ?? "").replace(/\s+/gu, " ").trim().split(" unless ");
      expect(threshold, alert).toBe(condition);
      expect(grace, alert).toBe('on() deploy_window_end_timestamp_seconds{project="osinara-production"} + 600 > time()');
      expect(exporter).toContain(`metric_name: ${condition.split(" ")[0]}`);
    }
    expect(exporter).toContain("FROM monitoring_background_tasks");
    // A place frees seconds before the next pass takes the queued task: one scrape must not page.
    expect(holdMinutes(alertBlocks("OsinaraBackgroundTaskQueueStalled", stateRules)[0]!)).toBe(2);
  });

  it("keeps OsinaraErrorBurst off every line the application writes as information", () => {
    const [block] = alertBlocks("OsinaraErrorBurst");
    // Written with console.info and still counted: a dispatcher still busy when the next minute
    // comes is the first sign of an overloaded host (#336), not routine.
    const countedOnPurpose = new Set(["AGENT_SCHEDULE_CYCLE_SKIPPED"]);
    const sources = applicationSources();
    // A connector writes its information through `connectorLog(name).info("CODE", …)`.
    const informational = new Set(sources.flatMap((source) => [
      ...source.matchAll(/console\.info\(\s*JSON\.stringify\(\s*\{\s*code:\s*"(AGENT_[A-Z_]+)"/gu),
      ...source.matchAll(/\.info\(\s*"(AGENT_[A-Z_]+)"/gu),
    ].map((match) => match[1]!)));

    // Every release restarts the runtime and recovers its turns; counting those lines lit the
    // burst alert on a healthy deployment (#320) and would hide a real failure among them.
    expect(informational.size).toBeGreaterThan(10);
    for (const code of informational) {
      if (countedOnPurpose.has(code)) continue;
      expect(excludesCode(block!, code), `OsinaraErrorBurst counts the routine ${code}`).toBe(true);
    }
  });

  it("alerts at once on a connector that failed to load, to take in a secret or to give its tools", () => {
    // The application keeps working without a failed connector, so nothing else would show the failure.
    const watched: Record<string, readonly string[]> = {
      OsinaraConnectorFailing: ["AGENT_CONNECTOR_CAPTURE_FAILED", "AGENT_CONNECTOR_TOOLS_FAILED"],
      OsinaraConnectorLoadFailed: ["AGENT_CONNECTOR_LOAD_FAILED"],
    };
    const sources = applicationSources().join("\n");

    for (const [alert, codes] of Object.entries(watched)) {
      const blocks = alertBlocks(alert);
      expect(blocks, alert).toHaveLength(1);
      // At once: the first line is the failure itself, there is no passing state to wait out.
      expect(holdMinutes(blocks[0]!), alert).toBeNull();
      for (const code of codes) {
        expect(watchesCode(blocks[0]!, code), `${alert} does not count ${code}`).toBe(true);
        // Renaming the code in the application would leave the alert blind without a sound.
        expect(sources, `no application file writes ${code}`).toContain(`"${code}"`);
      }
    }
  });

  it("raises OsinaraBitrix24PollFailing on a quarter of an hour of failed polls, naming real causes (#597)", () => {
    const blocks = alertBlocks("OsinaraBitrix24PollFailing");
    expect(blocks).toHaveLength(1);
    const expression = ruleField(blocks[0]!, "expr") ?? "";
    // The poll runs once a minute: fifteen failures in fifteen minutes is every poll of them, not a passing refusal.
    expect(expression).toMatch(/\[15m\]\)\) >= 15$/u);
    expect(watchesCode(blocks[0]!, "AGENT_BITRIX24_POLL_FAILED")).toBe(true);
    const sources = applicationSources().join("\n");
    expect(sources).toContain('"AGENT_BITRIX24_POLL_FAILED"');
    // The on-call agent decides by these codes whether to open an issue; a renamed code would mislead it.
    const runbook = /runbook: '([^']+)'/u.exec(blocks[0]!)?.[1] ?? "";
    const named = [...runbook.matchAll(/AGENT_BITRIX24_[A-Z_]+/gu)].map((match) => match[0]);
    expect(named.length).toBeGreaterThan(4);
    for (const code of named) expect(sources, `no application file writes ${code}`).toContain(`"${code}"`);
  });

  it("announces the worker through the shared constant, not a second literal", () => {
    const worker = read("scripts/memory-embedding-worker.ts")
      + read("scripts/memory-embedding/worker-loop.ts");

    // Two copies of the same code drift apart silently: the rule would keep excluding the old
    // spelling while the worker wrote the new one, and the alert would fire on a healthy start.
    expect(worker).toContain("code: MEMORY_EMBEDDING_WORKER_STARTED_CODE");
    for (const code of MEMORY_EMBEDDING_LIFECYCLE_CODES) {
      expect(worker, `${code} is spelled out a second time here`).not.toContain(`"${code}"`);
    }
  });
});

describe("osinara memory usage rules", () => {
  it("counts only fields the application writes into the lines it counts", () => {
    const records = logRules.split(/^ *- record: /mu).slice(1);
    let checked = 0;

    // A rule names a log field as plain text. Rename the field in the code and the series stays
    // empty forever: the alert built on it can never fire, and nothing reports that it went blind.
    for (const record of records) {
      const name = record.split("\n", 1)[0]!.trim();
      const expression = /expr: '([^']*)'/u.exec(record)?.[1] ?? "";
      const code = /\bcode:"([A-Z_]+)"/u.exec(expression)?.[1];
      const writers = code === undefined ? undefined : COUNTED_LINE_WRITERS[code];
      if (writers === undefined) continue;
      const source = writers.map(read).join("\n");
      for (const field of logRuleFields(expression)) {
        expect({ field, name, written: new RegExp(`\\b${field}\\b`, "u").test(source) })
          .toEqual({ field, name, written: true });
      }
      checked += 1;
    }
    expect(checked, "a counted rule was not checked: the rule file or this test went out of step")
      .toBeGreaterThanOrEqual(8);
  });

  it("keeps a selection that chose silence apart from a search that found nothing", () => {
    const expression = (name: string) => {
      const record = logRules.split(/^ *- record: /mu).find((one) => one.split("\n", 1)[0]!.trim() === name);
      return /expr: '([^']*)'/u.exec(record ?? "")?.[1] ?? null;
    };

    // OsinaraMemoryRetrievalEmpty reads a high empty share as a broken embedding service. A turn
    // that asked memory nothing stays empty on purpose (#341) and must not feed that ratio.
    expect(expression("osinara_memory_retrieval_empty_1m")).toContain('abstained:"false"');
    expect(expression("osinara_memory_retrieval_abstained_1m")).toContain('abstained:"true"');
  });

  it("counts as used only what the selection offered, so the share and its alert keep their meaning", () => {
    const record = logRules.split(/^ *- record: /mu)
      .find((one) => one.split("\n", 1)[0]!.trim() === "osinara_memory_used_1m");
    const expression = /expr: '([^']*)'/u.exec(record ?? "")?.[1] ?? "";

    // Since #339 the counter also takes records the model found itself; counting those against the
    // selection's offer would hide a selection that offers nothing an answer can use.
    expect(expression).toContain("sum(countedSelectionCount)");
  });

  it("raises OsinaraMemoryNeverUsed only on recorded series, reading a silent stretch as zero", () => {
    const [block] = alertBlocks("OsinaraMemoryNeverUsed");
    expect(block, "the alert this guards has been renamed").toBeDefined();
    const recorded = new Set(
      [...logRules.matchAll(/^ *- record: (osinara_[a-z0-9_]+)$/gmu)].map((match) => match[1]!),
    );
    const expression = ruleField(block!, "expr") ?? "";

    for (const [series] of expression.matchAll(/osinara_[a-z0-9_]+/gu)) {
      expect({ recorded: recorded.has(series), series }).toEqual({ recorded: true, series });
    }
    // Three days without a single usage line write no sample at all; without the zero the rule
    // would see no data and stay silent exactly when the line is gone.
    expect(expression).toContain("or vector(0)");
    expect(holdMinutes(block!), "a single evaluation must not page").not.toBeNull();
  });
});

describe("osinara state alert rules", () => {
  it("raises the critical queue alert only for a message nobody is serving", () => {
    const [block] = alertBlocks("OsinaraIngressStuck", stateRules);
    const expression = ruleField(block!, "expr") ?? "";

    // Group chatter that is only journaled queues behind a long turn in its own chat. Counting it
    // paged the owner about a silent assistant while every other chat was being answered (#272).
    expect(expression).toContain("osinara_ingress_stalled_oldest_age_seconds");
    expect(expression).not.toContain("osinara_ingress_oldest_pending_age_seconds");
    expect(block).toMatch(/severity: critical/u);
  });

  it("holds the critical queue alert past the moment a chat changes turns", () => {
    const [block] = alertBlocks("OsinaraIngressStuck", stateRules);
    const hold = holdMinutes(block!);

    // When a long turn ends, the chat's next message counts as unserved with its whole wait until
    // its own turn starts: milliseconds for chatter, seconds for a voice message being transcribed.
    // A single evaluation landing there must not page; two more at the group's 30s interval clear it.
    expect(hold, "a single evaluation can page").not.toBeNull();
    expect(hold!).toBeGreaterThanOrEqual(1);
    expect(hold!, "a hold delays a real outage too").toBeLessThanOrEqual(2);
  });

  it("reports a turn that runs too long as a warning, not as a silent assistant", () => {
    const [block] = alertBlocks("OsinaraTurnRunningLong", stateRules);

    expect(block, "the long-turn warning is missing").toBeDefined();
    expect(ruleField(block!, "expr")).toContain("osinara_ingress_longest_running_seconds");
    expect(block).toMatch(/severity: warning/u);
  });

  it("raises a warning when messages keep failing at the pace of an ordinary conversation", () => {
    const [block] = alertBlocks("OsinaraIngressFailing", stateRules);
    expect(block, "no rule watches messages that ended in failure").toBeDefined();
    const expression = ruleField(block!, "expr") ?? "";

    // A failed message is final at once, so the queue never stalls, and a chat writing a few
    // messages a minute never reaches a burst threshold: #306 lost 204 messages over three hours
    // while the burst alerts flickered with the group's pace (#307).
    expect(expression).toMatch(/^delta\(osinara_ingress_failed\[1h\]\) >= 2$/u);
    // The metric counts rows, not events: a manual recovery lowers it, and increase() would read
    // that drop as a counter reset and report the whole remaining count as new failures.
    expect(expression).not.toContain("increase(");
    expect(block).toMatch(/severity: warning/u);
  });

  it("reports a failed or unconfirmed scheduled scenario for the hour after it, not for a day", () => {
    const [block] = alertBlocks("OsinaraScheduleRunFailedRecently", stateRules);
    expect(block, "no rule watches failed scheduled scenarios").toBeDefined();
    const expression = ruleField(block!, "expr") ?? "";

    // Each such run is a scenario the family did not receive; both terminal states count.
    expect(expression).toContain("osinara_agent_schedule_runs_1h");
    expect(expression).toContain('status=~"failed|ambiguous"');
    expect(block).toMatch(/severity: warning/u);

    // A daily window kept an alert lit for a day after the scenarios recovered, and the duty
    // reader woke every hour to report nothing new (#493): the hour window alone reports each
    // failure, because the reader looks back further than an hour on every run.
    expect(stateRules).not.toContain("osinara_agent_schedule_runs_24h");
    expect(alertBlocks("OsinaraScheduleRunFailed", stateRules)).toHaveLength(0);
  });

  it("reads only metrics the exporter publishes", () => {
    const published = new Set(
      [...exporter.matchAll(/^ *- metric_name: (osinara_[a-z0-9_]+)$/gmu)].map((match) => match[1]!),
    );
    const blocks = stateRules.split(/^ *- alert: /mu).slice(1);
    expect(blocks.length).toBeGreaterThan(0);

    // The rules run on the hub and the exporter on the application server. A renamed metric on
    // either side leaves an alert that can never fire, and nothing reports it.
    for (const block of blocks) {
      const alert = block.split("\n", 1)[0]!.trim();
      for (const [metric] of (ruleField(block, "expr") ?? "").matchAll(/osinara_[a-z0-9_]+/gu)) {
        expect({ alert, metric, published: published.has(metric) })
          .toEqual({ alert, metric, published: true });
      }
    }
  });
});
