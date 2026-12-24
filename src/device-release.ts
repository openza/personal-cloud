import { arraySql, catalogJson, intentJson, routeJson, scopeJson } from "./workspace-records.ts";

// Bounds keep one change row, at maximum field lengths, below its 1.9 MB limit. The owner repeats until complete.
export const releaseLimits = { catalog: 500, intents: 100, routes: 100, scopes: 5 } as const;
export const revokedIntentError = "device_revoked";

export interface DeviceRelease {
  complete: boolean; intentsCancelled: number; routesReleased: number; scopesReleased: number; catalogReleased: number;
}

const unresolved = "state IN('pending_desktop','started','uncertain')";
// A source with a live task stays with its recorded owner: freeing it would let another
// computer adopt the same item twice, and that computer's publication would be refused anyway.
const unadopted = `NOT EXISTS(SELECT 1 FROM source_descriptors held JOIN tasks live ON live.id=held.task_id
  WHERE held.integration_kind=pc.integration_kind AND held.external_id_hash=pc.external_id_hash AND live.deleted_at IS NULL)`;
const revokedOwner = "(SELECT device_id FROM devices WHERE device_id=?1 AND revoked_at IS NOT NULL)";

// Every selection names a revoked owner, so no statement can release a live computer.
const selected = {
  intents: `SELECT id FROM provider_intents WHERE bridge_device_id=${revokedOwner} AND ${unresolved} ORDER BY id LIMIT ${releaseLimits.intents}`,
  routes: `SELECT id FROM provider_routes WHERE bridge_device_id=${revokedOwner} AND deleted_at IS NULL ORDER BY id LIMIT ${releaseLimits.routes}`,
  scopes: `SELECT id FROM provider_scopes WHERE bridge_device_id=${revokedOwner} AND available=1 ORDER BY id LIMIT ${releaseLimits.scopes}`,
  catalog: `SELECT pc.id FROM provider_catalog pc WHERE pc.bridge_device_id=${revokedOwner} AND ${unadopted} ORDER BY pc.id LIMIT ${releaseLimits.catalog}`,
};
const anySelected = Object.values(selected).map(sql => `EXISTS(${sql})`).join(" OR ");

// Paired desktops only merge newer catalog records; they cannot learn of a deletion. A desktop also
// never publishes a source it still sees under another bridge. The final record therefore keeps its
// ID but carries no provider content and a random source hash, which frees the real identity there too.
const releasedCatalogJson = `json_set(${catalogJson},'$.entityVersion',c.entity_version+1,'$.updatedAt',?2,
  '$.available',json('false'),'$.adoptedTaskId',NULL,'$.labelNames',json('[]'),'$.projectChoices',json('[]'),
  '$.source',json_object('integrationKind',c.integration_kind,'externalIdHash',lower(hex(randomblob(32))),'sourceUrl',NULL,
    'title','Released source','description',NULL,'projectName',NULL,'priority',NULL,'plannedOn',NULL,'plannedAt',NULL,
    'deadlineOn',NULL,'deadlineAt',NULL,'recurrenceRule',NULL,'refreshedAt',c.refreshed_at))`;

/** Must run in the same batch as, and after, the statement that marks the device revoked. */
export function releaseStatements(db: D1Database, deviceId: string, now: string): D1PreparedStatement[] {
  const releaseId = `release_${crypto.randomUUID().replaceAll("-", "")}`;
  // Every handler keeps the exact seven arrays that existing desktops validate.
  const payload = `json_object('spaces',json('[]'),'projects',json('[]'),'tasks',json('[]'),
    'scopes',json(${arraySql("provider_scopes sc", `json_set(${scopeJson},'$.available',json('false'),'$.entityVersion',sc.entity_version+1,'$.updatedAt',?2)`, `sc.id IN(${selected.scopes})`)}),
    'catalog',json(${arraySql("provider_catalog c", releasedCatalogJson, `c.id IN(${selected.catalog})`)}),
    'intents',json(${arraySql("provider_intents i", `json_set(${intentJson},'$.state','rejected','$.errorCode','${revokedIntentError}','$.entityVersion',i.entity_version+1,'$.updatedAt',?2)`, `i.id IN(${selected.intents})`)}),
    'routes',json(${arraySql("provider_routes r", `json_set(${routeJson},'$.deletedAt',?2,'$.entityVersion',r.entity_version+1,'$.updatedAt',?2)`, `r.id IN(${selected.routes})`)}))`;
  return [
    // The change is written first because it describes exactly the rows changed below.
    db.prepare(`INSERT INTO changes(change_seq,protocol_version,product,mutation_id,operation,entity_kind,entity_id,entity_version,payload_json,server_accepted_at)
      SELECT next_change_seq+1,1,'tasks',?3,'workspace.changed','workspace',?3,1,${payload},?2
      FROM cloud_state WHERE singleton=1 AND (${anySelected})`).bind(deviceId, now, releaseId),
    db.prepare(`UPDATE cloud_state SET next_change_seq=next_change_seq+1
      WHERE singleton=1 AND EXISTS(SELECT 1 FROM changes WHERE mutation_id=?1)`).bind(releaseId),
    db.prepare(`UPDATE provider_intents SET state='rejected',error_code='${revokedIntentError}',entity_version=entity_version+1,updated_at=?2
      WHERE id IN(${selected.intents}) RETURNING id`).bind(deviceId, now),
    db.prepare(`UPDATE provider_routes SET deleted_at=?2,entity_version=entity_version+1,updated_at=?2
      WHERE id IN(${selected.routes}) RETURNING id`).bind(deviceId, now),
    db.prepare(`UPDATE provider_scopes SET available=0,scope_json=json_set(scope_json,'$.available',json('false')),
      entity_version=entity_version+1,updated_at=?2 WHERE id IN(${selected.scopes}) RETURNING id`).bind(deviceId, now),
    db.prepare(`DELETE FROM provider_catalog WHERE id IN(${selected.catalog}) RETURNING id`).bind(deviceId),
    db.prepare(`SELECT (${anySelected}) AS remaining`).bind(deviceId),
  ];
}

export function releaseOutcome(results: D1Result[]): DeviceRelease {
  const [, , intents, routes, scopes, catalog, remaining] = results;
  return {
    complete: (remaining.results[0] as { remaining: number }).remaining === 0,
    intentsCancelled: intents.results.length, routesReleased: routes.results.length,
    scopesReleased: scopes.results.length, catalogReleased: catalog.results.length,
  };
}

/** Device IDs that still hold something a release would free. */
export const releasableBridges = `SELECT bridge_device_id FROM provider_intents WHERE ${unresolved}
  UNION SELECT bridge_device_id FROM provider_routes WHERE deleted_at IS NULL
  UNION SELECT bridge_device_id FROM provider_scopes WHERE available=1
  UNION SELECT pc.bridge_device_id FROM provider_catalog pc WHERE ${unadopted}`;
