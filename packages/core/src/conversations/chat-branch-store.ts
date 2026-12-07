/**
 * The rows a chat's working branch reads and writes beyond what the conversation and
 * isolation-environment modules already offer (chesswin-factory#45). Kept here, not added
 * to those modules: their exports are mocked across upstream's tests, and every export
 * they gained would have to be added to each of those mocks.
 */
import type { IsolationEnvironmentRow } from '@archon/isolation';
import { ISOLATION_ENV_ID_METADATA_KEY } from '@archon/workflows/schemas/run-metadata';
import { getDialect, pool } from '../db/connection';
import * as isolationEnvDb from '../db/isolation-environments';

/** A conversation bound to an environment, with what says whether it is still in use. */
export interface EnvConversation {
  id: string;
  /** What a running turn is registered under (`turn-control`). */
  platform_conversation_id: string;
  title: string | null;
  /** SQLite hands booleans back as 0/1. */
  hidden: boolean | number;
  deleted_at: Date | string | null;
}

/** Every conversation bound to `envId`, other than `exceptId`. */
export async function listConversationsOnEnv(
  envId: string,
  exceptId: string
): Promise<readonly EnvConversation[]> {
  const result = await pool.query<EnvConversation>(
    `SELECT id, platform_conversation_id, title, hidden, deleted_at FROM remote_agent_conversations
     WHERE isolation_env_id = $1 AND id <> $2
     ORDER BY created_at`,
    [envId, exceptId]
  );
  return result.rows;
}

/** A conversation is in use until it is deleted or hidden (the engine's archive). */
export function isConversationInUse(conversation: EnvConversation): boolean {
  return conversation.deleted_at === null && !conversation.hidden;
}

/** The active environment of `codebaseId` whose checkout is on `branch`, if any. */
export async function findActiveEnvOnBranch(
  codebaseId: string,
  branch: string
): Promise<IsolationEnvironmentRow | null> {
  const result = await pool.query<{ id: string }>(
    `SELECT id FROM remote_agent_isolation_environments
     WHERE codebase_id = $1 AND branch_name = $2 AND status = 'active'
     ORDER BY created_at DESC
     LIMIT 1`,
    [codebaseId, branch]
  );
  const id = result.rows[0]?.id;
  // Read back through the owning module, which normalizes metadata on SQLite.
  return id === undefined ? null : isolationEnvDb.getById(id);
}

/** Detach every conversation but `exceptId` from `envId`: they no longer work there. */
export async function detachOtherConversations(envId: string, exceptId: string): Promise<void> {
  await pool.query(
    `UPDATE remote_agent_conversations
     SET isolation_env_id = NULL, cwd = NULL, updated_at = ${getDialect().now()}
     WHERE isolation_env_id = $1 AND id <> $2`,
    [envId, exceptId]
  );
}

/** The metadata key naming the conversation that owns a chat environment. */
export const CHAT_BRANCH_OWNER_KEY = 'chatBranchOwner';

/**
 * Make `conversationId` the environment's owner, if the owner is still `expectedOwner` (null:
 * none recorded) and the environment is still active: one conditional UPDATE, so of two
 * chats that saw the same free holder only one gets it. `metadata` is merged in with it.
 * Returns whether this call won.
 */
export async function claimEnvOwner(
  envId: string,
  conversationId: string,
  expectedOwner: string | null,
  metadata: Record<string, unknown>
): Promise<boolean> {
  const dialect = getDialect();
  const result = await pool.query(
    `UPDATE remote_agent_isolation_environments
     SET metadata = ${dialect.jsonMerge('metadata', 1)}
     WHERE id = $2 AND status = 'active'
       AND COALESCE(${dialect.jsonText('metadata', CHAT_BRANCH_OWNER_KEY)}, '') = $3`,
    [
      JSON.stringify({ ...metadata, [CHAT_BRANCH_OWNER_KEY]: conversationId }),
      envId,
      expectedOwner ?? '',
    ]
  );
  return result.rowCount === 1;
}

/** The environment's checkout was renamed onto `branch` (the worktree stays where it is). */
export async function renameEnvBranch(
  envId: string,
  branch: string,
  workflowId: string
): Promise<void> {
  const result = await pool.query(
    `UPDATE remote_agent_isolation_environments
     SET branch_name = $1, workflow_id = $2
     WHERE id = $3 AND status = 'active'`,
    [branch, workflowId, envId]
  );
  if (result.rowCount !== 1) throw new Error(`Environment ${envId} is no longer active`);
}

/** The newest run that worked in `env`, whatever its status: who to name as its previous owner. */
export async function findLastRunOnEnv(
  env: Pick<IsolationEnvironmentRow, 'id' | 'codebase_id' | 'working_path'>
): Promise<{ id: string; status: string } | null> {
  const result = await pool.query<{ id: string; status: string }>(
    `SELECT id, status FROM remote_agent_workflow_runs
     WHERE codebase_id = $1
       AND (working_path = $2 OR ${getDialect().jsonText('metadata', ISOLATION_ENV_ID_METADATA_KEY)} = $3)
     ORDER BY started_at DESC
     LIMIT 1`,
    [env.codebase_id, env.working_path, env.id]
  );
  return result.rows[0] ?? null;
}
