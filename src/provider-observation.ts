import {throwDailyQuota} from "./daily-quota.ts";
import {ContractError, canonicalize, computeCanonicalHash, type SourceTakeoverMutation, type SourceUnlinkMutation, type TaskProviderObservedCompletionMutation} from "./protocol.ts";
import {duplicateOrReuse, findReceipt, toReceipt, type Receipt} from "./mutation-receipt.ts";
import {arraySql, catalogJson, taskRecordJson} from "./workspace-records.ts";

type Observation = TaskProviderObservedCompletionMutation | SourceUnlinkMutation | SourceTakeoverMutation;
type Options = { now?: () => Date };

// The desktop reports what the connected app already did, so neither operation may ask it to do anything.
// Both publish workspace.changed: desktops turn a task.completed change into a request to the connected app.

export async function applyTaskProviderObservedCompletion(
  db: D1Database, mutation: TaskProviderObservedCompletionMutation, rawRequest: string, options: Options = {},
): Promise<Receipt> {
  const { completedAt, observedAt } = mutation.payload;
  // Without this the task would be completed again by a computer that has not heard of its reopening yet.
  const unseenReopen = `SELECT 1 FROM external_commands c JOIN changes r ON r.change_seq=c.requested_change_seq
    WHERE c.task_id=t.id AND c.command='reopen' AND c.state IN ('cancelled','rejected') AND r.entity_version>?7`;
  return applyObservation(db, mutation, rawRequest, options, {
    // A reopen that is waiting, or happened after the observation, is newer than the completion.
    condition: `t.completion_state='open'
      AND NOT EXISTS(SELECT 1 FROM external_commands c WHERE c.task_id=t.id AND c.command='reopen'
        AND (c.state='pending_desktop' OR c.updated_at>=?6))
      AND NOT EXISTS(SELECT 1 FROM changes r WHERE r.entity_id=t.id AND r.operation='task.reopened' AND r.server_accepted_at>=?6)
      AND NOT EXISTS(${unseenReopen})`,
    values: [observedAt, mutation.baseEntityVersion],
    domain: [db.prepare(`UPDATE tasks SET completion_state='completed',completed_at=?1,entity_version=entity_version+1
      WHERE id=?2 AND ${claimed("?3")}`).bind(completedAt, mutation.entityId, mutation.mutationId)],
  });
}

export async function applySourceUnlink(
  db: D1Database, mutation: SourceUnlinkMutation, rawRequest: string, options: Options = {},
): Promise<Receipt> {
  const { integrationKind, externalIdHash, observedAt } = mutation.payload;
  // Any started delivery counts: a later reopen or completion replaces the request, but not a delivery that already runs.
  const started = "SELECT 1 FROM provider_delivery_claims p WHERE p.state='started' AND p.task_id";
  const isStarted = () => db.prepare(`${started}=?1`).bind(mutation.entityId).first();
  const busy = () => new ContractError("command_busy", "A provider command already started for this task.");
  if (!await findReceipt(db, mutation.mutationId) && await isStarted()) throw busy();
  const acceptedAt = (options.now ?? (() => new Date()))().toISOString();
  return applyObservation(db, mutation, rawRequest, { now: () => new Date(acceptedAt) }, {
    // A delivery that starts after the check above undoes everything, so the same request can be sent again.
    guard: db.prepare(`INSERT INTO workspace_guards(id,valid) SELECT ?1,0 WHERE EXISTS(${started}=?2)`)
      .bind(`${mutation.mutationId}:delivery`, mutation.entityId),
    refusal: async () => await isStarted() ? busy() : null,
    // A later refresh proves that the source still exists.
    condition: `EXISTS(SELECT 1 FROM source_descriptors s WHERE s.task_id=t.id AND s.integration_kind=?6
        AND s.external_id_hash=?7 AND s.refreshed_at<=?8)`,
    values: [integrationKind, externalIdHash, observedAt],
    domain: [
      db.prepare(`UPDATE tasks SET title=(SELECT source_title FROM source_descriptors WHERE task_id=tasks.id),
        source_owner_device_id=NULL,entity_version=entity_version+1 WHERE id=?1 AND ${claimed("?2")}`)
        .bind(mutation.entityId, mutation.mutationId),
      db.prepare(`UPDATE provider_catalog SET item_json=json_set(item_json,'$.adoptedTaskId',NULL,'$.available',json('false')),
        entity_version=entity_version+1,updated_at=?1
        WHERE json_extract(item_json,'$.adoptedTaskId')=?2 AND integration_kind=?4 AND external_id_hash=?5
          AND EXISTS(SELECT 1 FROM entity_version_claims WHERE entity_id=?2 AND mutation_id=?3)`)
        .bind(acceptedAt, mutation.entityId, mutation.mutationId, integrationKind, externalIdHash),
      db.prepare(`UPDATE provider_delivery_claims SET state='cancelled',resolved_at=?1 WHERE task_id=?2 AND state='reserved'
        AND EXISTS(SELECT 1 FROM entity_version_claims WHERE entity_id=?2 AND mutation_id=?3)`)
        .bind(acceptedAt, mutation.entityId, mutation.mutationId),
      db.prepare(`UPDATE external_commands SET state='cancelled',updated_at=?1,error_code='missing_source'
        WHERE task_id=?2 AND state='pending_desktop'
          AND EXISTS(SELECT 1 FROM entity_version_claims WHERE entity_id=?2 AND mutation_id=?3)`)
        .bind(acceptedAt, mutation.entityId, mutation.mutationId),
      db.prepare(`DELETE FROM source_descriptors WHERE task_id=?1
        AND EXISTS(SELECT 1 FROM entity_version_claims WHERE entity_id=?1 AND mutation_id=?2)`)
        .bind(mutation.entityId, mutation.mutationId),
    ],
    catalog: { integrationKind, externalIdHash },
  });
}

/**
 * A computer with its own sign-in to the connected app takes over the source of a live task whose
 * owner was revoked. An active owner never loses a source, and a started delivery stays with its owner,
 * because only that computer can check what happened in the app. A task without a recorded owner is
 * not taken over here. When a check fails the receipt changes nothing and the owner stays.
 */
export async function applySourceTakeover(
  db: D1Database, mutation: SourceTakeoverMutation, rawRequest: string, options: Options = {},
): Promise<Receipt> {
  const { integrationKind, externalIdHash } = mutation.payload;
  const acceptedAt = (options.now ?? (() => new Date()))().toISOString();
  // The revoked owner's catalog row for this source would refuse the new owner's own publication.
  const oldCatalog = await db.prepare(`SELECT c.id FROM provider_catalog c JOIN tasks t ON t.id=?3
      WHERE c.integration_kind=?1 AND c.external_id_hash=?2 AND c.bridge_device_id=t.source_owner_device_id`)
    .bind(integrationKind, externalIdHash, mutation.entityId).first<{ id: string }>();
  const applied = (entity: string) => `EXISTS(SELECT 1 FROM entity_version_claims WHERE entity_id=${entity} AND mutation_id=?3)`;
  return applyObservation(db, mutation, rawRequest, { now: () => new Date(acceptedAt) }, {
    condition: `EXISTS(SELECT 1 FROM source_descriptors s WHERE s.task_id=t.id AND s.integration_kind=?6 AND s.external_id_hash=?7)
      AND ${takeoverAllowed("?3", "?6", "?7")}`,
    values: [integrationKind, externalIdHash],
    domain: [
      // A reservation of the revoked owner can never start, so it is cancelled. The request itself
      // stays waiting, and the new owner delivers it.
      db.prepare(`UPDATE provider_delivery_claims SET state='cancelled',resolved_at=?1 WHERE task_id=?2 AND state='reserved'
        AND ${applied("?2")}`).bind(acceptedAt, mutation.entityId, mutation.mutationId),
      ...(oldCatalog ? [
        // Released the way a device release does it: the record keeps its ID but carries a random
        // source hash, so paired desktops that only merge newer records also free the real identity.
        db.prepare(`UPDATE provider_catalog SET external_id_hash=lower(hex(randomblob(32))),
          item_json=json_set(item_json,'$.available',json('false'),'$.adoptedTaskId',NULL,'$.labelNames',json('[]'),
            '$.projectChoices',json('[]'),'$.source',json_object('integrationKind',integration_kind,
              'externalIdHash',lower(hex(randomblob(32))),'sourceUrl',NULL,'title','Released source','description',NULL,
              'projectName',NULL,'priority',NULL,'plannedOn',NULL,'plannedAt',NULL,'deadlineOn',NULL,'deadlineAt',NULL,
              'recurrenceRule',NULL,'refreshedAt',refreshed_at)),
          entity_version=entity_version+1,updated_at=?1 WHERE id=?4 AND ${applied("?2")}`)
          .bind(acceptedAt, mutation.entityId, mutation.mutationId, oldCatalog.id),
      ] : []),
      db.prepare(`UPDATE tasks SET source_owner_device_id=?3,entity_version=entity_version+1 WHERE id=?1 AND ${claimed("?2")}`)
        .bind(mutation.entityId, mutation.mutationId, mutation.deviceId),
    ],
    ...(oldCatalog ? { catalog: { id: oldCatalog.id } } : {}),
  });
}

// The same rule decides what a computer is offered and what it may take, so it never asks in vain.
const takeoverAllowed = (caller: string, kind: string, hash: string) => `t.deleted_at IS NULL
  AND t.source_owner_device_id IS NOT NULL AND t.source_owner_device_id<>${caller}
  AND EXISTS(SELECT 1 FROM devices old WHERE old.device_id=t.source_owner_device_id AND old.revoked_at IS NOT NULL)
  AND EXISTS(SELECT 1 FROM devices caller WHERE caller.device_id=${caller} AND caller.revoked_at IS NULL AND caller.can_bridge_provider=1)
  AND NOT EXISTS(SELECT 1 FROM provider_delivery_claims p WHERE p.state='started'
    AND (p.task_id=t.id OR (p.integration_kind=${kind} AND p.external_id_hash=${hash})))
  AND NOT EXISTS(SELECT 1 FROM provider_intents i WHERE i.bridge_device_id=t.source_owner_device_id
    AND i.state IN('started','uncertain') AND i.target_key IN(SELECT 'catalog:'||c.id FROM provider_catalog c
      WHERE c.integration_kind=${kind} AND c.external_id_hash=${hash}))`;

export const takeoverCandidateLimit = 500;

/**
 * Live tasks whose source this computer may take over, in task ID order. The computer sends
 * `source.takeover` only for those whose source it can see in its own connected app.
 */
export async function readTakeoverCandidates(db: D1Database, deviceId: string, after: string | null) {
  const rows = (await db.prepare(`SELECT t.id AS taskId,sd.integration_kind AS integrationKind,sd.external_id_hash AS externalIdHash
      FROM tasks t JOIN source_descriptors sd ON sd.task_id=t.id
      WHERE (?2 IS NULL OR t.id>?2) AND ${takeoverAllowed("?1", "sd.integration_kind", "sd.external_id_hash")}
      ORDER BY t.id LIMIT ${takeoverCandidateLimit + 1}`)
    .bind(deviceId, after).all<{ taskId: string; integrationKind: string; externalIdHash: string }>()).results;
  const page = rows.slice(0, takeoverCandidateLimit);
  return { candidates: page, nextCursor: rows.length > takeoverCandidateLimit ? page[page.length - 1].taskId : null };
}

const claimed = (mutationId: string) => `EXISTS(SELECT 1 FROM entity_version_claims claim
  WHERE claim.entity_id=tasks.id AND claim.base_entity_version=tasks.entity_version AND claim.mutation_id=${mutationId})`;

async function applyObservation(db: D1Database, mutation: Observation, rawRequest: string, options: Options, rule: {
  condition: string; values: (string | number)[]; domain: D1PreparedStatement[];
  catalog?: { integrationKind: string; externalIdHash: string } | { id: string };
  guard?: D1PreparedStatement; refusal?: () => Promise<ContractError | null>;
}): Promise<Receipt> {
  const canonicalRequest = canonicalize(rawRequest);
  const canonicalHash = await computeCanonicalHash(rawRequest);
  const existing = await findReceipt(db, mutation.mutationId);
  if (existing) return duplicateOrReuse(existing, canonicalHash);
  const sequence = await db.prepare("SELECT last_sequence FROM device_sequences WHERE device_id=?1")
    .bind(mutation.deviceId).first<{ last_sequence: number }>();
  if (mutation.deviceSequence !== (sequence?.last_sequence ?? 0) + 1)
    throw new ContractError("sequence_gap", "The device sequence is not the next expected value.");
  const acceptedAt = (options.now ?? (() => new Date()))().toISOString();
  const catalog = !rule.catalog ? "'[]'" : arraySql("provider_catalog c", catalogJson,
    "id" in rule.catalog ? "c.id=?4" : "c.integration_kind=?4 AND c.external_id_hash=?5");
  const catalogValues = !rule.catalog ? [] : "id" in rule.catalog ? [rule.catalog.id] : [rule.catalog.integrationKind, rule.catalog.externalIdHash];
  try {
    await db.batch([
      ...(rule.guard ? [rule.guard] : []),
      db.prepare(`INSERT INTO device_sequence_claims(device_id,device_sequence,mutation_id)
        SELECT ?1,?2,?3 FROM tasks WHERE id=?4 AND deleted_at IS NULL`)
        .bind(mutation.deviceId, mutation.deviceSequence, mutation.mutationId, mutation.entityId),
      // The version claim marks that the observation applies; every later write depends on it.
      db.prepare(`INSERT INTO entity_version_claims(entity_id,base_entity_version,mutation_id)
        SELECT t.id,t.entity_version,?1 FROM tasks t WHERE t.id=?2 AND t.deleted_at IS NULL AND ?5=?5
          AND EXISTS(SELECT 1 FROM device_sequence_claims WHERE device_id=?3 AND device_sequence=?4 AND mutation_id=?1)
          AND ${rule.condition}`)
        .bind(mutation.mutationId, mutation.entityId, mutation.deviceId, mutation.deviceSequence, acceptedAt, ...rule.values),
      ...rule.domain,
      db.prepare(`INSERT INTO changes(change_seq,protocol_version,product,mutation_id,operation,entity_kind,entity_id,entity_version,payload_json,server_accepted_at)
        SELECT cs.next_change_seq+1,1,'tasks',?1,'workspace.changed','workspace',t.id,t.entity_version,
          json_object('spaces',json('[]'),'projects',json('[]'),'tasks',json(${arraySql("tasks t", taskRecordJson("?3"), "t.id=?2")}),
            'scopes',json('[]'),'catalog',json(${catalog}),'intents',json('[]'),'routes',json('[]')),?3
        FROM cloud_state cs JOIN tasks t ON t.id=?2
        JOIN entity_version_claims claim ON claim.entity_id=t.id AND claim.mutation_id=?1 AND claim.base_entity_version+1=t.entity_version
        WHERE cs.singleton=1`)
        .bind(mutation.mutationId, mutation.entityId, acceptedAt, ...catalogValues),
      db.prepare(`UPDATE cloud_state SET next_change_seq=(SELECT change_seq FROM changes WHERE mutation_id=?1)
        WHERE singleton=1 AND EXISTS(SELECT 1 FROM changes WHERE mutation_id=?1)`).bind(mutation.mutationId),
      db.prepare(`INSERT INTO mutation_receipts(mutation_id,protocol_version,product,canonical_request,canonical_hash,entity_id,entity_version,change_seq,server_accepted_at)
        SELECT ?1,1,'tasks',?2,?3,entity_id,entity_version,change_seq,?4 FROM changes WHERE mutation_id=?1`)
        .bind(mutation.mutationId, canonicalRequest, canonicalHash, acceptedAt),
      // Schema 28's table holds the receipt of any provider observation that changed nothing.
      db.prepare(`INSERT INTO provider_observed_reopen_noop_receipts(mutation_id,canonical_hash,entity_id,entity_version,change_seq,server_accepted_at)
        SELECT ?1,?2,t.id,t.entity_version,cs.next_change_seq,?3 FROM tasks t CROSS JOIN cloud_state cs
        WHERE t.id=?4 AND t.deleted_at IS NULL AND cs.singleton=1 AND NOT EXISTS(SELECT 1 FROM changes WHERE mutation_id=?1)`)
        .bind(mutation.mutationId, canonicalHash, acceptedAt, mutation.entityId),
      db.prepare(`INSERT INTO device_sequences(device_id,last_sequence)
        SELECT ?1,?2 WHERE EXISTS(SELECT 1 FROM mutation_receipts WHERE mutation_id=?3)
          OR EXISTS(SELECT 1 FROM provider_observed_reopen_noop_receipts WHERE mutation_id=?3)
        ON CONFLICT(device_id) DO UPDATE SET last_sequence=excluded.last_sequence
        WHERE device_sequences.last_sequence+1=excluded.last_sequence`)
        .bind(mutation.deviceId, mutation.deviceSequence, mutation.mutationId),
    ]);
  } catch (error) {
    throwDailyQuota(error);
    const raced = await findReceipt(db, mutation.mutationId);
    if (raced) return duplicateOrReuse(raced, canonicalHash);
    if (String(error).includes("valid=1") || String(error).includes("workspace_guards")) {
      const refusal = await rule.refusal?.();
      if (refusal) throw refusal;
    }
    throw error;
  }
  const receipt = await findReceipt(db, mutation.mutationId);
  if (receipt) return toReceipt(receipt, "accepted");
  if (!await db.prepare("SELECT id FROM tasks WHERE id=?1 AND deleted_at IS NULL").bind(mutation.entityId).first())
    throw new ContractError("entity_not_found", "The task does not exist.");
  throw new Error("The provider observation receipt was not committed.");
}
