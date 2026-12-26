import {ContractError} from './protocol.ts';

type SourceIdentity={integrationKind:string;externalIdHash:string};
// Both publication directions use this predicate inside their atomic batch.
// Migration24 indexes the descriptor identity; catalog has its unique identity index.
export const sourceOwnershipCondition=`NOT EXISTS(
 SELECT 1 FROM provider_catalog WHERE integration_kind=? AND external_id_hash=? AND bridge_device_id<>?
) AND NOT EXISTS(
 SELECT 1 FROM source_descriptors sd JOIN tasks t ON t.id=sd.task_id
 WHERE sd.integration_kind=? AND sd.external_id_hash=? AND t.deleted_at IS NULL
 AND (t.source_owner_device_id IS NULL OR t.source_owner_device_id<>?)
)`;
export function sourceOwnershipValues(source:SourceIdentity,deviceId:string){return [source.integrationKind,source.externalIdHash,deviceId,source.integrationKind,source.externalIdHash,deviceId];}
export async function assertSourceOwnership(db:D1Database,source:SourceIdentity,deviceId:string){
 const row=await db.prepare(`SELECT (${sourceOwnershipCondition}) AS allowed`).bind(...sourceOwnershipValues(source,deviceId)).first<{allowed:number}>();
 if(!row?.allowed)throw new ContractError('source_identity_conflict','Source identity belongs to another bridge or has no established owner.');
}

// Listing an item only offers it. A computer that adds it as a task takes it over, unless the listing computer
// has added it or is adding it right now.
const heldListing=`(json_extract(c.item_json,'$.adoptedTaskId') IS NOT NULL OR EXISTS(
 SELECT 1 FROM provider_intents i WHERE i.target_key='catalog:'||c.id AND i.state IN('started','uncertain')))`;
export const sourceClaimCapability={protocolVersion:1} as const;
export const sourceClaimCondition=`NOT EXISTS(
 SELECT 1 FROM provider_catalog c WHERE c.integration_kind=? AND c.external_id_hash=? AND c.bridge_device_id<>? AND ${heldListing}
) AND NOT EXISTS(
 SELECT 1 FROM source_descriptors sd JOIN tasks t ON t.id=sd.task_id
 WHERE sd.integration_kind=? AND sd.external_id_hash=? AND t.deleted_at IS NULL
 AND (t.source_owner_device_id IS NULL OR t.source_owner_device_id<>?)
)`;
export async function assertSourceClaim(db:D1Database,source:SourceIdentity,deviceId:string){
 const row=await db.prepare(`SELECT (${sourceClaimCondition}) AS allowed`).bind(...sourceOwnershipValues(source,deviceId)).first<{allowed:number}>();
 if(!row?.allowed)throw new ContractError('source_identity_conflict','Source identity belongs to another bridge or has no established owner.');
}
/** The other computer's listing of the source, which adding the item retires. */
export async function findOfferedListing(db:D1Database,source:SourceIdentity,deviceId:string){
 return db.prepare('SELECT id,entity_version FROM provider_catalog WHERE integration_kind=?1 AND external_id_hash=?2 AND bridge_device_id<>?3')
  .bind(source.integrationKind,source.externalIdHash,deviceId).first<{id:string;entity_version:number}>();
}
// Retired the way a device release does it: the record keeps its ID but carries a random source hash, so paired
// desktops that only merge newer records also free the real identity.
export const retiredListingSet=`external_id_hash=lower(hex(randomblob(32))),
 item_json=json_set(item_json,'$.available',json('false'),'$.adoptedTaskId',NULL,'$.labelNames',json('[]'),
  '$.projectChoices',json('[]'),'$.source',json_object('integrationKind',integration_kind,
   'externalIdHash',lower(hex(randomblob(32))),'sourceUrl',NULL,'title','Released source','description',NULL,
   'projectName',NULL,'priority',NULL,'plannedOn',NULL,'plannedAt',NULL,'deadlineOn',NULL,'deadlineAt',NULL,
   'recurrenceRule',NULL,'refreshedAt',refreshed_at)),
 entity_version=entity_version+1`;
