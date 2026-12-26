/**
 * Transactional Google Workspace execution authorization.
 *
 * Exports:
 * - `withGoogleWorkspaceExecutionAccount`: holds membership, workspace, account, and credential
 *   read locks through the caller's credentialed side effect, waiting for the profile.
 * - `tryWithGoogleWorkspaceExecutionAccount`: the same without waiting: a profile already in use
 *   (by the model) answers `busy`, so background work never queues ahead of a person.
 * - `withFormerPersonAccount`: the account of a person whose access is closed, only to clean up after them (#642):
 *   there is no live right to check any more.
 *
 * The profile's lock is the connector's lock on the workspace (`withConnectorLock`), the one OAuth link
 * creation takes too.
 */
import { type PoolClient, tryWithConnectorLock, withConnectorLock } from "../../host/database.js";
import { assertGoogleWorkspaceAccess } from "./google-integration-access.js";
import {
  type DecryptedGoogleAccount,
  GOOGLE_CONNECTOR_NAME,
  type GoogleIntegrationAuthorization,
} from "./google-integration-contract.js";
import {
  type CredentialRow,
  googleAccountFromRow,
} from "./google-integration-persistence.js";
import { decryptGoogleToken } from "./google-token-crypto.js";

const GOOGLE_WORKSPACE_PROVIDER = "google_workspace";

function decryptedAccount(row: CredentialRow, encryptionKey: string): DecryptedGoogleAccount {
  return {
    ...googleAccountFromRow(row),
    accessToken: decryptGoogleToken({
      authTag: row.access_token_auth_tag,
      ciphertext: row.access_token_ciphertext,
      nonce: row.access_token_nonce,
    }, encryptionKey),
    accessTokenExpiresAt: row.access_token_expires_at,
    refreshToken: decryptGoogleToken({
      authTag: row.refresh_token_auth_tag,
      ciphertext: row.refresh_token_ciphertext,
      nonce: row.refresh_token_nonce,
    }, encryptionKey),
    scopes: row.scopes,
  };
}

/**
 * One connection owns both the profile's lock and the row-level authorization locks, so nothing waits for a
 * second pooled connection while the credentialed command runs.
 */
async function profileAccount<T>(
  tx: PoolClient,
  auth: GoogleIntegrationAuthorization,
  encryptionKey: string,
  operation: (account: DecryptedGoogleAccount | null) => Promise<T>,
): Promise<T> {
  await assertGoogleWorkspaceAccess(tx, auth, false);
  return await operation(await lockedAccount(tx, auth.workspaceId, encryptionKey));
}

async function lockedAccount(tx: PoolClient, workspaceId: string, encryptionKey: string): Promise<DecryptedGoogleAccount | null> {
  const result = await tx.query<CredentialRow>(
    `SELECT account.id, account.external_account_id, account.display_name, account.status,
            account.is_default, account.scopes,
            credential.refresh_token_ciphertext, credential.refresh_token_nonce,
            credential.refresh_token_auth_tag, credential.access_token_ciphertext,
            credential.access_token_nonce, credential.access_token_auth_tag,
            credential.access_token_expires_at
     FROM integration_accounts AS account
     JOIN integration_credentials AS credential ON credential.account_id = account.id
     WHERE account.workspace_id = $1 AND account.provider = $2
       AND account.is_default AND account.status = 'active'
     FOR SHARE OF account, credential`,
    [workspaceId, GOOGLE_WORKSPACE_PROVIDER],
  );
  const row = result.rows[0];
  return row ? decryptedAccount(row, encryptionKey) : null;
}

export async function withGoogleWorkspaceExecutionAccount<T>(
  auth: GoogleIntegrationAuthorization,
  encryptionKey: string,
  operation: (account: DecryptedGoogleAccount | null) => Promise<T>,
): Promise<T> {
  return await withConnectorLock(GOOGLE_CONNECTOR_NAME, auth.workspaceId, (tx) => profileAccount(tx, auth, encryptionKey, operation));
}

export async function tryWithGoogleWorkspaceExecutionAccount<T>(
  auth: GoogleIntegrationAuthorization,
  encryptionKey: string,
  operation: (account: DecryptedGoogleAccount | null) => Promise<T>,
): Promise<{ busy: true } | { busy: false; value: T }> {
  return await tryWithConnectorLock(GOOGLE_CONNECTOR_NAME, auth.workspaceId, (tx) => profileAccount(tx, auth, encryptionKey, operation));
}

export async function withFormerPersonAccount<T>(
  workspaceId: string,
  encryptionKey: string,
  operation: (account: DecryptedGoogleAccount | null) => Promise<T>,
): Promise<T> {
  return await withConnectorLock(GOOGLE_CONNECTOR_NAME, workspaceId, async (tx) =>
    await operation(await lockedAccount(tx, workspaceId, encryptionKey)));
}
