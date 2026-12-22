/** Durable admission holds survive connection loss until the owning work actually settles. */
import { AppError } from "./app-error.js";
import { database } from "./database.js";
import { recoverDatabaseBookkeeping } from "./database-recovery.js";
import { runtimeProcessIdentity } from "./runtime-admission-reconciliation.js";

const backendInstanceId = crypto.randomUUID();
/**
 * Admissions of this process whose work has not settled. An id joins before its holder row can exist
 * and leaves only after the work and the release attempt end, so a holder of this process that is not
 * here belongs to settled work whose release never reached the database (#553).
 */
const activeAdmissions = new Set<string>();

export function isRuntimeAdmissionActive(id: string): boolean {
  return activeAdmissions.has(id);
}

export async function readRuntimePhase(): Promise<string> {
  const result = await database().query<{ phase: string }>("SELECT phase FROM runtime_maintenance WHERE singleton");
  const phase = result.rows[0]?.phase;
  if (phase === undefined) throw new AppError("AGENT_RUNTIME_MAINTENANCE_MISSING", "Не удалось проверить готовность обработки запросов");
  return phase;
}

/** An update has asked the runtime to settle: work that can end now should not hold it. */
export async function isRuntimeUpdateWaiting(): Promise<boolean> {
  return await recoverDatabaseBookkeeping(readRuntimePhase) !== "ready";
}

export async function withRuntimeAdmission<T>(
  kind: "ordinary" | "callback",
  work: (admissionId: string) => Promise<T>,
): Promise<T | null> {
  const id = crypto.randomUUID();
  activeAdmissions.add(id);
  try {
    return await admitAndRun(id, kind, work);
  } finally {
    activeAdmissions.delete(id);
  }
}

async function admitAndRun<T>(
  id: string,
  kind: "ordinary" | "callback",
  work: (admissionId: string) => Promise<T>,
): Promise<T | null> {
  const owner = await runtimeProcessIdentity();
  const state = await recoverDatabaseBookkeeping(() => database().query<{ phase: string; id: string | null }>(
    `WITH config AS MATERIALIZED (
       SELECT phase FROM runtime_maintenance WHERE singleton FOR SHARE
     ), admitted AS (
        INSERT INTO runtime_admission_holders(id,kind,owner_instance_id,owner_hostname,owner_pid,owner_start_ticks)
        SELECT $1,$2,$3,$4,$5,$6 FROM config WHERE phase='ready' OR (phase='draining' AND $2='callback')
        ON CONFLICT(id) DO UPDATE SET id=excluded.id
       RETURNING id
     ) SELECT config.phase, (SELECT id FROM admitted) AS id FROM config`,
    [id, kind, backendInstanceId,owner.hostname,owner.pid,owner.startTicks],
  ));
  const phase = state.rows[0]?.phase;
  if (!phase || !["ready", "draining", "frozen"].includes(phase)) {
    throw new AppError("AGENT_RUNTIME_MAINTENANCE_MISSING", "Не удалось проверить готовность обработки запросов");
  }
  if (phase === "frozen" || phase === "draining" && kind === "ordinary") {
    // A previous INSERT may have committed before its acknowledgement was lost and phase changed.
    await recoverDatabaseBookkeeping(() => database().query("DELETE FROM runtime_admission_holders WHERE id=$1 AND owner_instance_id=$2", [id,backendInstanceId]));
    return null;
  }
  if (state.rows[0]?.id !== id) throw new AppError("AGENT_RUNTIME_ADMISSION_MISSING", "Не удалось зарегистрировать выполняемую операцию");
  try {
    return await work(id);
  } finally {
    await releaseHolder(id);
  }
}

/**
 * A holder that cannot be released here is released by the minute reconciliation once the database is
 * back (#553), so the failure is logged and the work's own outcome stands (#559): finished work reported
 * as failed made Telegram resend a pressed button that was already handled.
 */
async function releaseHolder(id: string): Promise<void> {
  try {
    await recoverDatabaseBookkeeping(() => database().query("DELETE FROM runtime_admission_holders WHERE id=$1", [id]));
  } catch (error) {
    console.error(JSON.stringify({
      code: "AGENT_RUNTIME_ADMISSION_RELEASE_FAILED",
      error: error instanceof Error ? error.message : String(error),
      holderId: id,
    }));
  }
}
