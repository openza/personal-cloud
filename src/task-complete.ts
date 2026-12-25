import {throwDailyQuota} from "./daily-quota.ts";
import {
  ContractError,
  canonicalize,
  computeCanonicalHash,
  type TaskCompleteMutation,
} from "./protocol.ts";
import { duplicateOrReuse, findReceipt, toReceipt, type Receipt } from "./mutation-receipt.ts";
import {planNextRound} from "./repeats.ts";
import {arraySql,taskRecordJson} from "./workspace-records.ts";

type TaskStateRow = {
  completion_state: string;
  entity_version: number;
};

export type CompleteOptions = {
  failAfterTaskUpdate?: boolean;
  now?: () => Date;
  /** Owner pages reserve the writes a repeating task's next round can cost. */
  writeBound?: number;
};

export async function applyTaskComplete(
  db: D1Database,
  mutation: TaskCompleteMutation,
  rawRequest: string,
  options: CompleteOptions = {},
): Promise<Receipt> {
  const canonicalRequest = canonicalize(rawRequest);
  const canonicalHash = await computeCanonicalHash(rawRequest);
  const existingReceipt = await findReceipt(db, mutation.mutationId);
  if (existingReceipt) return duplicateOrReuse(existingReceipt, canonicalHash);

  const sequence = await db.prepare(
    "SELECT last_sequence FROM device_sequences WHERE device_id = ?1",
  ).bind(mutation.deviceId).first<{ last_sequence: number }>();
  if (mutation.deviceSequence !== (sequence?.last_sequence ?? 0) + 1) {
    throw new ContractError("sequence_gap", "The device sequence is not the next expected value.");
  }

  const task = await findTask(db, mutation.entityId);
  if (!task) throw new ContractError("entity_not_found", "The task does not exist.");
  if (task.entity_version !== mutation.baseEntityVersion) {
    throw new ContractError("version_conflict", "The task changed after completion was prepared.");
  }
  if (task.completion_state !== "open") {
    throw new ContractError("invalid_transition", "Only an open task can be completed.");
  }

  const entityVersion = mutation.baseEntityVersion + 1;
  const acceptedAt = (options.now ?? (() => new Date()))().toISOString();
  const changePayload = canonicalize(JSON.stringify({
    task: {
      id: mutation.entityId,
      completionState: "completed",
      completedAt: mutation.payload.completedAt,
    },
  }));
  // A completion that names the local day asks the cloud to make an Openza repeat's next round.
  const repeat = mutation.payload.completedOn === undefined ? null
    : await planNextRound(db, mutation.entityId, mutation.payload.completedOn, mutation.mutationId, acceptedAt, options.writeBound);
  const statements: D1PreparedStatement[] = [
    db.prepare(`
      INSERT INTO device_sequence_claims (device_id, device_sequence, mutation_id)
      VALUES (?1, ?2, ?3)
    `).bind(mutation.deviceId, mutation.deviceSequence, mutation.mutationId),
    db.prepare(`
      INSERT INTO entity_version_claims (entity_id, base_entity_version, mutation_id)
      VALUES (?1, ?2, ?3)
    `).bind(mutation.entityId, mutation.baseEntityVersion, mutation.mutationId),
    db.prepare(`
      UPDATE tasks
      SET completion_state = 'completed', completed_at = ?1, entity_version = ?2
      WHERE id = ?3 AND entity_version = ?4 AND completion_state = 'open' AND deleted_at IS NULL
    `).bind(mutation.payload.completedAt, entityVersion, mutation.entityId, mutation.baseEntityVersion),
    ...repeat?.statements ?? [],
  ];

  if (options.failAfterTaskUpdate) {
    statements.push(db.prepare(
      "INSERT INTO cloud_state (singleton, next_change_seq) VALUES (1, 0)",
    ));
  }

  statements.push(
    repeat ? repeatChange(db, mutation.mutationId, mutation.entityId, entityVersion, acceptedAt, repeat.taskIds) : db.prepare(`
      INSERT INTO changes (
        change_seq, protocol_version, product, mutation_id, operation, entity_kind,
        entity_id, entity_version, payload_json, server_accepted_at
      )
      SELECT next_change_seq + 1, 1, 'tasks', ?1, 'task.completed',
             'task', ?2, ?3, ?4, ?5
      FROM cloud_state WHERE singleton = 1
    `).bind(mutation.mutationId, mutation.entityId, entityVersion, changePayload, acceptedAt),
    db.prepare(`INSERT INTO external_commands(task_id,command,state,requested_change_seq,updated_at,error_code)
      SELECT ?1,'complete','pending_desktop',change_seq,?2,NULL FROM changes
      WHERE mutation_id=?3 AND EXISTS(SELECT 1 FROM source_descriptors WHERE task_id=?1)
      ON CONFLICT(task_id) DO UPDATE SET command='complete',state='pending_desktop',
        requested_change_seq=excluded.requested_change_seq,updated_at=excluded.updated_at,error_code=NULL`)
      .bind(mutation.entityId,acceptedAt,mutation.mutationId),
    db.prepare(`
      INSERT INTO mutation_receipts (
        mutation_id, protocol_version, product, canonical_request, canonical_hash,
        entity_id, entity_version, change_seq, server_accepted_at
      )
      SELECT ?1, 1, 'tasks', ?2, ?3, ?4, ?5, change_seq, ?6
      FROM changes WHERE mutation_id = ?1
    `).bind(
      mutation.mutationId,
      canonicalRequest,
      canonicalHash,
      mutation.entityId,
      entityVersion,
      acceptedAt,
    ),
    db.prepare(`
      UPDATE cloud_state
      SET next_change_seq = (SELECT change_seq FROM changes WHERE mutation_id = ?1)
      WHERE singleton = 1
    `).bind(mutation.mutationId),
    db.prepare(`
      INSERT INTO device_sequences (device_id, last_sequence) VALUES (?1, ?2)
      ON CONFLICT(device_id) DO UPDATE SET last_sequence = excluded.last_sequence
      WHERE device_sequences.last_sequence + 1 = excluded.last_sequence
    `).bind(mutation.deviceId, mutation.deviceSequence),
  );

  try {
    await db.batch(statements);
  } catch (error) {throwDailyQuota(error);
    const racedReceipt = await findReceipt(db, mutation.mutationId);
    if (racedReceipt) return duplicateOrReuse(racedReceipt, canonicalHash);
    // The next round met a workspace rule (its Space or project changed meanwhile): a definite refusal.
    if (repeat && /active target (Space|project) required|UNIQUE constraint failed: tasks\.id/.test(String(error)))
      throw new ContractError("version_conflict", "This repeating task changed while it was being finished. Refresh and try again.");
    const currentTask = await findTask(db, mutation.entityId);
    if (!currentTask) throw new ContractError("entity_not_found", "The task does not exist.");
    if (currentTask.entity_version !== mutation.baseEntityVersion) {
      throw new ContractError("version_conflict", "The task changed after completion was prepared.");
    }
    if (currentTask.completion_state !== "open") {
      throw new ContractError("invalid_transition", "Only an open task can be completed.");
    }
    const racedSequence = await db.prepare(
      "SELECT last_sequence FROM device_sequences WHERE device_id = ?1",
    ).bind(mutation.deviceId).first<{ last_sequence: number }>();
    if ((racedSequence?.last_sequence ?? 0) + 1 !== mutation.deviceSequence) {
      throw new ContractError("sequence_gap", "The device sequence is not the next expected value.");
    }
    throw error;
  }

  const receipt = await findReceipt(db, mutation.mutationId);
  if (!receipt) throw new Error("The atomic completion finished without a durable receipt.");
  return toReceipt(receipt, "accepted");
}

/** One change carrying full records of the round and every task the repeat made or took back. */
export function repeatChange(db: D1Database, mutationId: string, entityId: string, entityVersion: number, acceptedAt: string, taskIds: string[]) {
  return db.prepare(`
    INSERT INTO changes(change_seq,protocol_version,product,mutation_id,operation,entity_kind,entity_id,entity_version,payload_json,server_accepted_at)
    SELECT next_change_seq+1,1,'tasks',?1,'workspace.changed','workspace',?2,?3,
      json_object('spaces',json('[]'),'projects',json('[]'),
        'tasks',json(${arraySql("tasks t", taskRecordJson("?4"), "t.id IN (SELECT value FROM json_each(?5))")}),
        'scopes',json('[]'),'catalog',json('[]'),'intents',json('[]'),'routes',json('[]')),
      ?4 FROM cloud_state WHERE singleton=1
  `).bind(mutationId, entityId, entityVersion, acceptedAt, JSON.stringify(taskIds));
}

async function findTask(db: D1Database, entityId: string): Promise<TaskStateRow | null> {
  return db.prepare("SELECT completion_state, entity_version FROM tasks WHERE id = ?1 AND deleted_at IS NULL")
    .bind(entityId).first<TaskStateRow>();
}
