/**
 * Transactions and named locks for connectors (#596).
 *
 * Exports:
 * - `withTransaction`: one transaction on one pooled connection, rolled back on any error.
 * - `withConnectorLock`: waits for the connector's lock on `key`, then runs one transaction under it.
 * - `tryWithConnectorLock`: the same without waiting; a lock held elsewhere answers `busy`, so background
 *   work never queues ahead of a person.
 *
 * The lock is a session-level advisory lock on the same connection as the transaction, so the row locks
 * taken inside and the lock itself are held by one connection and never wait for a second one from the pool.
 * The connector's name is part of the lock's key: two connectors locking the same workspace do not block
 * each other.
 */
import type { PoolClient } from "pg";

import { CONNECTOR_LOCK_HASH_SEED } from "../config.js";
import { database } from "./database.js";

const BUSY = Symbol("connector-lock-busy");

export async function withTransaction<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
  const client = await database().connect();
  try {
    await client.query("BEGIN");
    const value = await work(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function underLock<T>(connector: string, key: string, wait: boolean, work: (tx: PoolClient) => Promise<T>): Promise<T | typeof BUSY> {
  const lockKey = `${connector}:${key}`;
  const client = await database().connect();
  let locked = false;
  try {
    if (wait) {
      await client.query("SELECT pg_advisory_lock(hashtextextended($1, $2))", [lockKey, CONNECTOR_LOCK_HASH_SEED]);
    } else {
      const attempt = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, $2)) AS locked",
        [lockKey, CONNECTOR_LOCK_HASH_SEED],
      );
      if (!attempt.rows[0]!.locked) return BUSY;
    }
    locked = true;
    await client.query("BEGIN");
    const value = await work(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    if (locked) await client.query("ROLLBACK");
    throw error;
  } finally {
    try {
      if (locked) await client.query("SELECT pg_advisory_unlock(hashtextextended($1, $2))", [lockKey, CONNECTOR_LOCK_HASH_SEED]);
    } finally {
      client.release();
    }
  }
}

export async function withConnectorLock<T>(connector: string, key: string, work: (tx: PoolClient) => Promise<T>): Promise<T> {
  return await underLock(connector, key, true, work) as T;
}

export async function tryWithConnectorLock<T>(
  connector: string,
  key: string,
  work: (tx: PoolClient) => Promise<T>,
): Promise<{ readonly busy: true } | { readonly busy: false; readonly value: T }> {
  const result = await underLock(connector, key, false, work);
  return result === BUSY ? { busy: true } : { busy: false, value: result as T };
}
