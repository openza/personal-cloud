import {throwDailyQuota} from "./daily-quota.ts";
import {ContractError,canonicalize,computeCanonicalHash} from './protocol.ts';
import {findReceipt,duplicateOrReuse,toReceipt} from './mutation-receipt.ts';
import {taskFieldColumns,checklistOrderColumn,reminderColumns,type WorkspaceMutation} from './workspace-protocol.ts';
import {spaceJson,projectJson,taskRecordJson,scopeJson,catalogJson,intentJson,routeJson,arraySql} from './workspace-records.ts';
import {assertSourceClaim,assertSourceOwnership,offeredListing,retiredListingSet,sourceClaimCondition,sourceOwnershipCondition,sourceOwnershipValues} from './source-ownership.ts';
import {fanoutGuard,fanoutBoundError} from './fanout-budget.ts';
import {webFanoutReservation,webFanoutDeferred} from './sync-catchup-status.ts';
import {assertWebNotCancelled} from './web-pending-recovery.ts';
import {labelClaimPrefix,planProjectMove,projectClaimPrefix,projectMoveFanout} from './project-move.ts';

export async function applyWorkspaceMutation(db:D1Database,m:WorkspaceMutation,raw:string,options:{failBeforeReceipt?:boolean;fanoutBound?:number;ownerSession?:boolean}={}){
 const hash=await computeCanonicalHash(raw),existing=await findReceipt(db,m.mutationId);if(existing)return duplicateOrReuse(existing,hash);
 if(m.operation==='project.delete'||m.operation==='task.moveTree')await assertWebNotCancelled(db,m,hash);
 const seq=await db.prepare('SELECT last_sequence FROM device_sequences WHERE device_id=?1').bind(m.deviceId).first<{last_sequence:number}>();if(m.deviceSequence!==(seq?.last_sequence??0)+1)throw new ContractError('sequence_gap','The device sequence is not the next expected value.');
 const now=new Date().toISOString(),version=(m.baseEntityVersion??0)+1,domain:D1PreparedStatement[]=[],guards:D1PreparedStatement[]=[],out={spaces:'0',projects:'0',labels:'0',tasks:'0',scopes:'0',catalog:'0',intents:'0',routes:'0'};let guardIndex=0;
 const guard=(condition:string,values:unknown[]=[])=>guards.push(db.prepare(`INSERT INTO workspace_guards(id,valid) SELECT ?,CASE WHEN (${condition}) THEN 1 ELSE 0 END`).bind(`${m.mutationId}:${guardIndex++}`,...values));
 const guardFanout=async(selection:string)=>{
  let bound=options.fanoutBound;
  if(options.ownerSession&&bound===undefined)bound=(await db.prepare(`SELECT count(*) AS n FROM (${selection})`).bind(m.entityId).first<number>('n'))??0;
  if(options.ownerSession)guards.unshift(await webFanoutReservation(db,100+12*bound!,new Date(now)));
  if(bound!==undefined)guards.unshift(await fanoutGuard(db,m.mutationId,m.entityId,selection,bound));
 };
 const requireRow=async(table:string,id=m.entityId)=>{const row=await db.prepare(`SELECT * FROM ${table} WHERE id=?1`).bind(id).first<Record<string,any>>();if(m.baseEntityVersion===null){if(row)throw new ContractError('entity_exists','This identifier already exists.');guard(`NOT EXISTS(SELECT 1 FROM ${table} WHERE id=?)`,[id]);}else{if(!row||row.deleted_at)throw new ContractError('entity_not_found','The entity is unavailable.');if(row.entity_version!==m.baseEntityVersion)throw new ContractError('version_conflict','The entity changed after this operation was prepared.');guard(`EXISTS(SELECT 1 FROM ${table} WHERE id=? AND entity_version=?${['spaces','projects','tasks','provider_routes'].includes(table)?' AND deleted_at IS NULL':''})`,[id,m.baseEntityVersion]);}return row;};
 const activeSpace=async(id:string)=>{if(!await db.prepare('SELECT id FROM spaces WHERE id=?1 AND deleted_at IS NULL AND is_archived=0').bind(id).first())throw new ContractError('parent_not_found','An active target Space is required.');guard('EXISTS(SELECT 1 FROM spaces WHERE id=? AND deleted_at IS NULL AND is_archived=0)',[id]);};
 const activeProject=async(id:string|null,space:string)=>{if(id===null)return;if(!await db.prepare("SELECT id FROM projects WHERE id=?1 AND space_id=?2 AND deleted_at IS NULL AND status<>'archived'").bind(id,space).first())throw new ContractError('parent_not_found','An unarchived project in the same Space is required.');guard("EXISTS(SELECT 1 FROM projects WHERE id=? AND space_id=? AND deleted_at IS NULL AND status<>'archived')",[id,space]);};
 const claim=(id:string,base:number)=>domain.push(db.prepare('INSERT INTO entity_version_claims(entity_id,base_entity_version,mutation_id) VALUES(?1,?2,?3)').bind(id,base,m.mutationId));
 const metadataClaim=(kind:string)=>{if(m.baseEntityVersion!==null)claim(`${kind==='project'?projectClaimPrefix:kind==='label'?labelClaimPrefix:kind+':'}${m.entityId}`,m.baseEntityVersion);};
 const requireScope=async(id:string|undefined|null,bridge:string,kind?:string,available=false)=>{if(!id)throw new ContractError('unsupported','Connection-scoped provider capability is required.');const scope=await db.prepare('SELECT * FROM provider_scopes WHERE id=?1').bind(id).first<Record<string,any>>();if(!scope||scope.bridge_device_id!==bridge||kind&&scope.integration_kind!==kind)throw new ContractError('source_identity_conflict','Provider connection does not belong to this bridge or integration.');if(available&&!scope.available)throw new ContractError('invalid_transition','Provider connection is unavailable.');guard(`EXISTS(SELECT 1 FROM provider_scopes WHERE id=? AND bridge_device_id=? AND integration_kind=?${available?' AND available=1':''})`,[id,bridge,scope.integration_kind]);return scope;};
 const routeScope=async(r:any,bridge:string,action:string)=>{const scope=await requireScope(r.scopeId,bridge);if(scope.integration_kind!=='todoist')throw new ContractError('unsupported','Routing is supported only for Todoist connections.');if(action==='route.put'){await requireScope(r.scopeId,bridge,'todoist',true);await activeSpace(r.spaceId);if(r.moveToProjectId!==null){if(!JSON.parse(scope.scope_json).projectChoices.some((p:any)=>p.id===r.moveToProjectId))throw new ContractError('parent_not_found','Provider project must belong to this connection.');guard("EXISTS(SELECT 1 FROM provider_scopes WHERE id=? AND EXISTS(SELECT 1 FROM json_each(scope_json,'$.projectChoices') WHERE json_extract(value,'$.id')=?))",[r.scopeId,r.moveToProjectId]);}}};
 const fields=m.payload.fields?{...m.payload.fields}:{};
 for(const [day,exact] of [['plannedOn','plannedAt'],['deadlineOn','deadlineAt']]){if(Object.hasOwn(fields,day)&&!Object.hasOwn(fields,exact))fields[exact]=null;else if(Object.hasOwn(fields,exact)&&!Object.hasOwn(fields,day))fields[day]=null;}
 if(m.operation==='space.put'){
  const old=await requireRow('spaces'),s=m.payload.space;if(old&&old.created_at!==s.createdAt)throw new ContractError('invalid_request','Space creation time is immutable.');
  if(s.isArchived){guard('(SELECT count(*) FROM spaces WHERE deleted_at IS NULL AND is_archived=0 AND id<>?)>=1',[m.entityId]);if(!await db.prepare('SELECT id FROM spaces WHERE deleted_at IS NULL AND is_archived=0 AND id<>?1').bind(m.entityId).first())throw new ContractError('invalid_transition','The last active Space cannot be archived.');}
  metadataClaim('space');domain.push(db.prepare(`INSERT INTO spaces(id,name,color,icon,sort_order,is_archived,created_at,updated_at,entity_version) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT(id) DO UPDATE SET name=excluded.name,color=excluded.color,icon=excluded.icon,sort_order=excluded.sort_order,is_archived=excluded.is_archived,updated_at=excluded.updated_at,entity_version=excluded.entity_version`).bind(m.entityId,s.name,s.color,s.icon,s.sortOrder,Number(s.isArchived),s.createdAt,now,version));out.spaces='s.id=?1';
 }else if(m.operation==='label.put'){
  const label=m.payload.label;
  // A desktop that has not pulled yet may introduce a label the workspace already has. An identical
  // definition changes nothing; without this its upload queue would never drain.
  const same=m.baseEntityVersion===null?await db.prepare('SELECT 1 FROM labels WHERE id=?1 AND name=?2 AND space_id IS ?3 AND entity_version>0 AND deleted_at IS NULL').bind(m.entityId,label.name,label.spaceId).first():null;
  if(same){
   guard('EXISTS(SELECT 1 FROM labels WHERE id=? AND name=? AND space_id IS ? AND entity_version>0 AND deleted_at IS NULL)',[m.entityId,label.name,label.spaceId]);
   out.labels='l.id=?1';
  }else{
  const old=m.baseEntityVersion===null
   ?await db.prepare('SELECT * FROM labels WHERE id=?1 AND entity_version=0 AND deleted_at IS NULL').bind(m.entityId).first<Record<string,any>>()
   :await requireRow('labels');
  if(m.baseEntityVersion===null)guard('NOT EXISTS(SELECT 1 FROM labels WHERE id=? AND (entity_version<>0 OR deleted_at IS NOT NULL))',[m.entityId]);
  if(old&&old.name!==label.name)throw new ContractError('invalid_request','The label name cannot be changed here.');
  if(label.spaceId!==null)await activeSpace(label.spaceId);
  if(!old||old.space_id!==label.spaceId){
   guard("NOT EXISTS(SELECT 1 FROM labels WHERE id<>? AND deleted_at IS NULL AND lower(trim(name))=lower(trim(?)) AND (? IS NULL OR space_id IS NULL OR space_id=?))",[m.entityId,label.name,label.spaceId,label.spaceId]);
  }
  metadataClaim('label');
  if(label.spaceId!==null){
   const affected='SELECT t.id FROM tasks t JOIN task_labels tl ON tl.task_id=t.id WHERE tl.label_id=?1 AND t.space_id<>?2 AND t.deleted_at IS NULL';
   if(!label.allowRemoval)guard(`NOT EXISTS(${affected.replace('?1','?').replace('?2','?')})`,[m.entityId,label.spaceId]);
   domain.push(db.prepare(`INSERT INTO entity_version_claims(entity_id,base_entity_version,mutation_id) SELECT id,entity_version,?3 FROM tasks WHERE id IN(${affected})`).bind(m.entityId,label.spaceId,m.mutationId));
   domain.push(db.prepare(`UPDATE tasks SET entity_version=entity_version+1 WHERE id IN(${affected})`).bind(m.entityId,label.spaceId));
   domain.push(db.prepare(`DELETE FROM task_labels WHERE label_id=?1 AND task_id IN(${affected})`).bind(m.entityId,label.spaceId));
   out.tasks='t.id IN(SELECT entity_id FROM entity_version_claims WHERE mutation_id=?2)';
  }
  domain.push(db.prepare('INSERT INTO labels(id,name,space_id,entity_version) VALUES(?1,?2,?3,?4) ON CONFLICT(id) DO UPDATE SET space_id=excluded.space_id,entity_version=excluded.entity_version').bind(m.entityId,label.name,label.spaceId,version));
  out.labels='l.id=?1';
  }
 }else if(m.operation==='project.put'){
  const old=await requireRow('projects'),p=m.payload.project;await activeSpace(p.spaceId);if(old&&(old.space_id!==p.spaceId||old.created_at!==p.createdAt))throw new ContractError('invalid_request','Project Space and creation time are immutable.');
  if(p.parentId!==null){if(p.parentId===m.entityId)throw new ContractError('invalid_request','Project cannot parent itself.');guard('EXISTS(SELECT 1 FROM projects WHERE id=? AND space_id=? AND deleted_at IS NULL)',[p.parentId,p.spaceId]);}
  metadataClaim('project');domain.push(db.prepare(`INSERT INTO projects(id,space_id,name,description,color,icon,parent_id,sort_order,status,is_favorite,created_at,updated_at,entity_version) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13) ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,color=excluded.color,icon=excluded.icon,parent_id=excluded.parent_id,sort_order=excluded.sort_order,status=excluded.status,is_favorite=excluded.is_favorite,updated_at=excluded.updated_at,entity_version=excluded.entity_version`).bind(m.entityId,p.spaceId,p.name,p.description,p.color,p.icon,p.parentId,p.sortOrder,p.status,Number(p.isFavorite),p.createdAt,now,version));out.projects='p.id=?1';
 }else if(m.operation==='project.move'){
  const old=await requireRow('projects');await activeSpace(m.payload.spaceId);
  await guardFanout(projectMoveFanout);
  const move=await planProjectMove(db,m,old!.space_id,now,guard);
  domain.push(...move.statements);out.projects=move.projects;out.tasks=move.tasks;out.labels=move.labels;
 }else if(m.operation==='project.delete'){
  await guardFanout("SELECT id FROM tasks WHERE project_id=?1 AND deleted_at IS NULL UNION ALL SELECT id FROM projects WHERE parent_id=?1 AND deleted_at IS NULL");
  await requireRow('projects');metadataClaim('project');domain.push(db.prepare("INSERT INTO entity_version_claims(entity_id,base_entity_version,mutation_id) SELECT id,entity_version,?1 FROM tasks WHERE project_id=?2 AND deleted_at IS NULL").bind(m.mutationId,m.entityId),db.prepare(`INSERT INTO entity_version_claims(entity_id,base_entity_version,mutation_id) SELECT '${projectClaimPrefix}'||id,entity_version,?1 FROM projects WHERE parent_id=?2 AND deleted_at IS NULL`).bind(m.mutationId,m.entityId),db.prepare("UPDATE tasks SET project_id=NULL,workflow_status='inbox',entity_version=entity_version+1 WHERE project_id=?1 AND deleted_at IS NULL").bind(m.entityId),db.prepare('UPDATE projects SET parent_id=NULL,updated_at=?1,entity_version=entity_version+1 WHERE parent_id=?2 AND deleted_at IS NULL').bind(now,m.entityId),db.prepare('UPDATE projects SET deleted_at=?1,updated_at=?1,entity_version=?2 WHERE id=?3').bind(now,version,m.entityId));out.projects=`p.id=?1 OR '${projectClaimPrefix}'||p.id IN(SELECT entity_id FROM entity_version_claims WHERE mutation_id=?2)`;out.tasks='t.id IN(SELECT entity_id FROM entity_version_claims WHERE mutation_id=?2)';
 }else if(m.operation==='task.restore'||m.operation==='task.purge'){
  const eligible="SELECT 1 FROM tombstones ts JOIN tasks t ON t.id=ts.entity_id WHERE ts.entity_id=? AND ts.entity_version=? AND t.entity_version=ts.entity_version AND t.deleted_at IS NOT NULL AND ts.restorable=1 AND ts.purge_after>?";
  const args=[m.entityId,m.baseEntityVersion,now];
  if(!await db.prepare(eligible).bind(...args).first())throw new ContractError('invalid_transition','This task is no longer available in Recently deleted.');
  guard(`EXISTS(${eligible})`,args);
  claim(m.entityId,m.baseEntityVersion!);
  if(m.operation==='task.restore'){
   const projectSpace="(SELECT p.space_id FROM projects p JOIN spaces s ON s.id=p.space_id WHERE p.id=tasks.project_id AND p.deleted_at IS NULL AND s.deleted_at IS NULL AND s.is_archived=0)";
   const parentSpace="(SELECT p.space_id FROM tasks p JOIN spaces s ON s.id=p.space_id WHERE p.id=tasks.parent_id AND p.deleted_at IS NULL AND s.deleted_at IS NULL AND s.is_archived=0)";
   const restoredParentSpace=`CASE WHEN tasks.deleted_at=(SELECT json_extract(c.payload_json,'$.task.deletedAt') FROM changes c
      WHERE c.entity_id=tasks.parent_id AND c.operation='task.deleted' ORDER BY c.change_seq DESC LIMIT 1) THEN ${parentSpace} END`;
   const targetSpace=`COALESCE(${restoredParentSpace},${projectSpace},${parentSpace},(SELECT s.id FROM spaces s WHERE s.id=tasks.space_id AND s.deleted_at IS NULL AND s.is_archived=0),(SELECT s.id FROM spaces s WHERE s.id='space_default' AND s.deleted_at IS NULL AND s.is_archived=0),(SELECT MIN(s.id) FROM spaces s WHERE s.deleted_at IS NULL AND s.is_archived=0),space_id)`;
   const restoredProject=`CASE WHEN ${projectSpace}=${targetSpace} THEN project_id ELSE NULL END`;
   const tree=`WITH RECURSIVE tree(id) AS(SELECT id FROM tasks WHERE id=?1 UNION SELECT t.id FROM tasks t JOIN tree x ON t.parent_id=x.id WHERE t.deleted_at IS NULL) SELECT id FROM tree`;
   await guardFanout(tree);
   const moved=`SELECT t.id FROM tasks t WHERE t.id IN(${tree}) AND t.space_id<>(SELECT space_id FROM tasks WHERE id=?1)`;
   domain.push(db.prepare(`UPDATE tasks SET deleted_at=NULL,entity_version=?2,updated_at=?3,
     space_id=${targetSpace},
     parent_id=CASE WHEN EXISTS(SELECT 1 FROM tasks p WHERE p.id=tasks.parent_id AND p.deleted_at IS NULL AND p.space_id<>${targetSpace})
      OR EXISTS(SELECT 1 FROM tombstones ts WHERE ts.entity_id=tasks.parent_id AND (ts.restorable=0 OR ts.purge_after<=?3)) THEN NULL ELSE parent_id END,
     workflow_status=CASE WHEN project_id IS NOT NULL AND (${restoredProject}) IS NULL THEN 'inbox' ELSE workflow_status END,
     project_id=${restoredProject}
     WHERE id=?1`).bind(m.entityId,version,now),
    db.prepare(`INSERT INTO entity_version_claims(entity_id,base_entity_version,mutation_id)
      SELECT id,entity_version,?2 FROM tasks WHERE id IN(${moved})`).bind(m.entityId,m.mutationId),
    db.prepare(`UPDATE tasks SET space_id=(SELECT space_id FROM tasks WHERE id=?1),
      project_id=CASE WHEN EXISTS(SELECT 1 FROM projects p WHERE p.id=tasks.project_id AND p.deleted_at IS NULL AND p.status<>'archived' AND p.space_id=(SELECT space_id FROM tasks WHERE id=?1)) THEN project_id ELSE NULL END,
      entity_version=entity_version+1,updated_at=?3
      WHERE id<>?1 AND id IN(SELECT entity_id FROM entity_version_claims WHERE mutation_id=?2)`).bind(m.entityId,m.mutationId,now),
    db.prepare(`DELETE FROM task_labels WHERE task_id IN(SELECT entity_id FROM entity_version_claims WHERE mutation_id=?2) AND label_id IN(
      SELECT l.id FROM labels l JOIN tasks t ON t.id=?1 WHERE l.space_id<>t.space_id)`).bind(m.entityId,m.mutationId),
    db.prepare('DELETE FROM tombstones WHERE entity_id=?1').bind(m.entityId));
   out.tasks='t.id IN(SELECT entity_id FROM entity_version_claims WHERE mutation_id=?2)';
  }else{
   domain.push(db.prepare('UPDATE tasks SET entity_version=?2 WHERE id=?1').bind(m.entityId,version),
    // Ends retention now; compaction still waits until every device has acknowledged this change.
    db.prepare('UPDATE tombstones SET restorable=0,entity_version=?2,purge_after=?3 WHERE entity_id=?1').bind(m.entityId,version,now));
  }
 }else if(m.operation==='task.createRich'){
  await requireRow('tasks');const t=m.payload.task;await activeSpace(t.spaceId);await activeProject(t.projectId,t.spaceId);
  guard("NOT EXISTS(SELECT 1 FROM tombstones WHERE entity_id=?) AND NOT EXISTS(SELECT 1 FROM changes WHERE entity_id=? AND operation='task.deleted')",[t.id,t.id]);
  if(t.labels.length)guard(`NOT EXISTS(
    WITH requested AS (SELECT json_extract(value,'$.id') AS id, lower(trim(json_extract(value,'$.name'))) AS name FROM json_each(?)),
    new_labels AS (SELECT * FROM requested r WHERE NOT EXISTS(SELECT 1 FROM labels l WHERE l.id=r.id))
    SELECT 1 FROM requested r JOIN labels l ON l.id=r.id WHERE l.deleted_at IS NOT NULL
    UNION ALL
    SELECT 1 FROM new_labels r JOIN labels l ON lower(trim(l.name))=r.name WHERE l.deleted_at IS NULL
    UNION ALL
    SELECT 1 FROM new_labels GROUP BY name HAVING count(*)>1
  )`,[JSON.stringify(t.labels)]);
  domain.push(db.prepare(`INSERT INTO tasks(id,product,space_id,title,completion_state,workflow_status,priority,created_at,entity_version,created_by_mutation_id,notes,planned_on,planned_at,deadline_on,deadline_at,scheduled_start,scheduled_end,duration_minutes,recurrence_rule,project_id,source_owner_device_id,checklist_order,reminder_at,reminder_handled_at) VALUES(?1,'tasks',?2,?3,'open',?4,?5,?6,1,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21)`).bind(t.id,t.spaceId,m.payload.source?.title??t.title,t.workflowStatus,t.priority,t.createdAt,m.mutationId,t.notes,t.plannedOn,t.plannedAt,t.deadlineOn,t.deadlineAt,t.scheduledStart,t.scheduledEnd,t.durationMinutes,t.recurrenceRule,t.projectId,m.payload.source?m.deviceId:null,t.checklistOrder??null,t.reminderAt??null,t.reminderHandledAt??null),db.prepare(`INSERT INTO labels(id,name) SELECT json_extract(value,'$.id'),json_extract(value,'$.name') FROM json_each(?1) WHERE 1 ON CONFLICT(id) DO NOTHING`).bind(JSON.stringify(t.labels)),db.prepare("INSERT INTO task_labels(task_id,label_id) SELECT ?1,json_extract(value,'$.id') FROM json_each(?2)").bind(t.id,JSON.stringify(t.labels)));
  if(m.payload.source){const s=m.payload.source;await assertSourceClaim(db,s,m.deviceId);guard(sourceClaimCondition,sourceOwnershipValues(s,m.deviceId));
   // Retired inside the batch, so a listing published after the checks above is taken over too.
   const claimed="(SELECT entity_id FROM entity_version_claims WHERE mutation_id=?2)";
   domain.push(db.prepare(`INSERT INTO entity_version_claims(entity_id,base_entity_version,mutation_id) SELECT 'catalog:'||id,entity_version,?1 FROM provider_catalog WHERE ${offeredListing}`).bind(m.mutationId,s.integrationKind,s.externalIdHash,m.deviceId),
    // Requests still waiting for the listing computer to act on the item are answered: it is added now.
    db.prepare(`UPDATE provider_intents SET state='rejected',error_code='source_claimed',entity_version=entity_version+1,updated_at=?1 WHERE state='pending_desktop' AND target_key IN(SELECT 'catalog:'||id FROM provider_catalog WHERE ${offeredListing})`).bind(now,s.integrationKind,s.externalIdHash,m.deviceId),
    db.prepare(`UPDATE provider_catalog SET ${retiredListingSet},updated_at=?1 WHERE ${offeredListing}`).bind(now,s.integrationKind,s.externalIdHash,m.deviceId));
   out.catalog=`'catalog:'||c.id IN ${claimed}`;out.intents=`i.error_code='source_claimed' AND i.target_key IN ${claimed}`;
   guard('NOT EXISTS(SELECT 1 FROM source_descriptors sd JOIN tasks t ON t.id=sd.task_id WHERE sd.integration_kind=? AND sd.external_id_hash=? AND t.deleted_at IS NULL)',[s.integrationKind,s.externalIdHash]);domain.push(db.prepare(`INSERT INTO source_descriptors(task_id,integration_kind,external_id_hash,source_url,source_title,source_description,source_project_name,source_priority,source_planned_on,source_planned_at,source_deadline_on,source_deadline_at,recurrence_rule,refreshed_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)`).bind(t.id,s.integrationKind,s.externalIdHash,s.sourceUrl,s.title,s.description,s.projectName,s.priority,s.plannedOn,s.plannedAt,s.deadlineOn,s.deadlineAt,s.recurrenceRule,s.refreshedAt));}
  out.tasks='t.id=?1';
 }else if(m.operation==='task.patch'||m.operation==='task.moveTree'){
  const t=await requireRow('tasks');if(!t)throw new ContractError('entity_not_found','Task unavailable.');if('title'in fields&&await db.prepare('SELECT task_id FROM source_descriptors WHERE task_id=?1').bind(m.entityId).first())throw new ContractError('invalid_request','Provider title is read only.');
  const target=m.operation==='task.moveTree'?m.payload.spaceId:t.space_id;await activeSpace(target);if('projectId'in fields)await activeProject(fields.projectId,target);
  if(m.operation==='task.moveTree'){
   const tree=`WITH RECURSIVE tree(id) AS(SELECT id FROM tasks WHERE id=?1 AND deleted_at IS NULL UNION SELECT t.id FROM tasks t JOIN tree x ON t.parent_id=x.id WHERE t.deleted_at IS NULL) SELECT id FROM tree`;
   await guardFanout(tree);
   domain.push(db.prepare(`INSERT INTO entity_version_claims(entity_id,base_entity_version,mutation_id) SELECT id,entity_version,?2 FROM tasks WHERE id IN(${tree})`).bind(m.entityId,m.mutationId),db.prepare(`DELETE FROM task_labels WHERE task_id IN(${tree}) AND label_id IN(SELECT id FROM labels WHERE space_id<>?2)`).bind(m.entityId,target),db.prepare(`UPDATE tasks SET space_id=?2,project_id=NULL,parent_id=CASE WHEN id=?1 THEN NULL ELSE parent_id END,entity_version=entity_version+1 WHERE id IN(${tree})`).bind(m.entityId,target));out.tasks='t.id IN(SELECT entity_id FROM entity_version_claims WHERE mutation_id=?2)';
  }else{claim(m.entityId,m.baseEntityVersion!);out.tasks='t.id=?1';}
  const assignments=Object.keys(fields).map(key=>`${key==='checklistOrder'?checklistOrderColumn:reminderColumns[key]??taskFieldColumns[key]}=?`),values=Object.values(fields);
  if(m.operation==='task.patch'){
   assignments.push('entity_version=entity_version+1');
   if('parentId' in m.payload){
    if(await db.prepare('SELECT task_id FROM source_descriptors WHERE task_id=?1').bind(m.entityId).first())throw new ContractError('invalid_request','Provider parent is read only.');
    const parent=m.payload.parentId;
    if(parent!==null){
     guard('EXISTS(SELECT 1 FROM tasks WHERE id=? AND space_id=? AND deleted_at IS NULL)',[parent,target]);
     guard('NOT EXISTS(WITH RECURSIVE ancestors(id,parent_id) AS (SELECT id,parent_id FROM tasks WHERE id=? UNION SELECT t.id,t.parent_id FROM tasks t JOIN ancestors a ON t.id=a.parent_id) SELECT 1 FROM ancestors WHERE id=?)',[parent,m.entityId]);
    }
    assignments.push('parent_id=?');values.push(parent);
   }
   if('labelIds' in m.payload){
    const labelIds=JSON.stringify(m.payload.labelIds);
    guard('NOT EXISTS(SELECT 1 FROM json_each(?) j LEFT JOIN labels l ON l.id=j.value WHERE l.id IS NULL OR l.deleted_at IS NOT NULL OR (l.space_id IS NOT NULL AND l.space_id<>?))',[labelIds,target]);
    // Charged by the client's bound. Links to deleted labels are invisible to clients, so they are neither counted nor removed.
    guard('(SELECT count(*) FROM task_labels tl JOIN labels l ON l.id=tl.label_id WHERE tl.task_id=? AND l.deleted_at IS NULL)<=?',[m.entityId,m.payload.priorLabelBound]);
    domain.push(db.prepare('DELETE FROM task_labels WHERE task_id=?1 AND label_id NOT IN (SELECT value FROM json_each(?2)) AND label_id IN (SELECT id FROM labels WHERE deleted_at IS NULL)').bind(m.entityId,labelIds),
      db.prepare('INSERT INTO task_labels(task_id,label_id) SELECT ?1,value FROM json_each(?2) WHERE 1 ON CONFLICT(task_id,label_id) DO NOTHING').bind(m.entityId,labelIds));
   }
  }
  if(assignments.length)domain.push(db.prepare(`UPDATE tasks SET ${assignments.join(',')} WHERE id=?`).bind(...values,m.entityId));
 }else if(m.operation==='provider.scope.put'){
  const old=await requireRow('provider_scopes'),s=m.payload.scope;if(old&&(old.bridge_device_id!==m.deviceId||old.integration_kind!==s.integrationKind))throw new ContractError('source_identity_conflict','Connection identity and publishing bridge are immutable.');metadataClaim('scope');domain.push(db.prepare(`INSERT INTO provider_scopes(id,bridge_device_id,integration_kind,available,scope_json,entity_version,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?7) ON CONFLICT(id) DO UPDATE SET available=excluded.available,scope_json=excluded.scope_json,entity_version=excluded.entity_version,updated_at=excluded.updated_at`).bind(m.entityId,m.deviceId,s.integrationKind,Number(s.available),JSON.stringify(s),version,now));out.scopes='sc.id=?1';
 }else if(m.operation==='provider.catalog.put'){
  const old=await requireRow('provider_catalog'),item=m.payload.item,s=item.source;
  await requireScope(item.scopeId,m.deviceId,s.integrationKind);if(old?.scope_id&&old.scope_id!==item.scopeId)throw new ContractError('source_identity_conflict','Catalog connection is immutable.');
  await assertSourceOwnership(db,s,m.deviceId);guard(sourceOwnershipCondition,sourceOwnershipValues(s,m.deviceId));
  if(old&&(old.bridge_device_id!==m.deviceId||old.integration_kind!==s.integrationKind||old.external_id_hash!==s.externalIdHash))throw new ContractError('source_identity_conflict','The catalog belongs to another source or bridge.');
  const observation=(i:any)=>canonicalize(JSON.stringify({scopeId:i.scopeId??null,source:i.source,available:i.available,labelNames:i.labelNames,projectChoices:i.projectChoices}));
  if(old&&(s.refreshedAt<old.refreshed_at||(s.refreshedAt===old.refreshed_at&&observation(item)!==observation({...JSON.parse(old.item_json),scopeId:old.scope_id??item.scopeId}))))throw new ContractError('invalid_transition','Catalog observation is stale or changed at the same timestamp.');
  if(old){const previous=JSON.parse(old.item_json).adoptedTaskId;if(previous&&item.adoptedTaskId!==previous&&await db.prepare('SELECT id FROM tasks WHERE id=?1 AND deleted_at IS NULL').bind(previous).first())throw new ContractError('invalid_transition','A live adoption cannot be cleared by catalog publication.');}
  if(item.adoptedTaskId!==null){await matchingAdoption(db,m.deviceId,s,item.adoptedTaskId,undefined);guard('EXISTS(SELECT 1 FROM tasks t JOIN source_descriptors sd ON sd.task_id=t.id WHERE t.id=? AND t.deleted_at IS NULL AND t.source_owner_device_id=? AND sd.integration_kind=? AND sd.external_id_hash=?)',[item.adoptedTaskId,m.deviceId,s.integrationKind,s.externalIdHash]);}
  metadataClaim('catalog');domain.push(db.prepare(`INSERT INTO provider_catalog(id,bridge_device_id,scope_id,integration_kind,external_id_hash,item_json,entity_version,refreshed_at,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?9) ON CONFLICT(id) DO UPDATE SET scope_id=excluded.scope_id,item_json=excluded.item_json,entity_version=excluded.entity_version,refreshed_at=excluded.refreshed_at,updated_at=excluded.updated_at`).bind(m.entityId,m.deviceId,item.scopeId,s.integrationKind,s.externalIdHash,JSON.stringify(item),version,s.refreshedAt,now));out.catalog='c.id=?1';
 }else if(m.operation==='provider.intent.request'){
  await requireRow('provider_intents');const i=m.payload.intent;guard('EXISTS(SELECT 1 FROM devices WHERE device_id=? AND revoked_at IS NULL AND can_bridge_provider=1)',[i.bridgeDeviceId]);
  const targetKey=i.action.startsWith('route.')?`route:${i.route.id}`:`catalog:${i.catalogId}`;
  if(i.catalogId){const c=await db.prepare('SELECT * FROM provider_catalog WHERE id=?1').bind(i.catalogId).first<Record<string,any>>();if(!c||c.bridge_device_id!==i.bridgeDeviceId)throw new ContractError('source_identity_conflict','Catalog source does not belong to this bridge.');const item=JSON.parse(c.item_json);if(!item.available||item.adoptedTaskId)throw new ContractError('invalid_transition','Source is unavailable or already adopted.');guard("EXISTS(SELECT 1 FROM provider_catalog WHERE id=? AND bridge_device_id=? AND json_extract(item_json,'$.available')=1 AND json_extract(item_json,'$.adoptedTaskId') IS NULL)",[i.catalogId,i.bridgeDeviceId]);if(i.action==='adopt')await activeSpace(i.spaceId);}
  else{await routeScope(i.route,i.bridgeDeviceId,i.action);const old=await db.prepare('SELECT bridge_device_id,route_json FROM provider_routes WHERE id=?1').bind(i.route.id).first<{bridge_device_id:string;route_json:string}>();if(old&&(old.bridge_device_id!==i.bridgeDeviceId||JSON.parse(old.route_json).scopeId!==i.route.scopeId))throw new ContractError('source_identity_conflict','Route belongs to another bridge or connection.');}
  domain.push(db.prepare("INSERT INTO provider_intents(id,bridge_device_id,target_key,action,intent_json,state,entity_version,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,'pending_desktop',1,?6,?6)").bind(m.entityId,i.bridgeDeviceId,targetKey,i.action,JSON.stringify(i),now));out.intents='i.id=?1';
 }else{
  const i=await requireRow('provider_intents');if(!i||i.bridge_device_id!==m.deviceId)throw new ContractError('source_identity_conflict','Only the owning bridge may resolve an intent.');metadataClaim('intent');const intent=JSON.parse(i.intent_json);
  if(m.operation==='provider.intent.start'){if(i.state!=='pending_desktop')throw new ContractError('invalid_transition','Only a pending intent can start.');domain.push(db.prepare("UPDATE provider_intents SET state='started',entity_version=?1,updated_at=?2 WHERE id=?3").bind(version,now,m.entityId));}
  else{
   if(!['started','uncertain'].includes(i.state))throw new ContractError('invalid_transition','Intent is not awaiting a result.');const p=m.payload;if((p.state!=="confirmed"||intent.action!=="adopt")&&p.adoptedTaskId!==null)throw new ContractError('invalid_request','Only confirmed adoption may name a task.');
   if(p.state==='confirmed'){
    if(intent.action==='adopt'){const c=await db.prepare('SELECT item_json FROM provider_catalog WHERE id=?1').bind(intent.catalogId).first<{item_json:string}>();if(!c||!p.adoptedTaskId)throw new ContractError('source_not_found','Adoption source/result missing.');await matchingAdoption(db,m.deviceId,JSON.parse(c.item_json).source,p.adoptedTaskId,intent.spaceId);guard('EXISTS(SELECT 1 FROM tasks WHERE id=? AND deleted_at IS NULL AND source_owner_device_id=? AND space_id=?)',[p.adoptedTaskId,m.deviceId,intent.spaceId]);domain.push(db.prepare("UPDATE provider_catalog SET item_json=json_set(item_json,'$.adoptedTaskId',?1),entity_version=entity_version+1,updated_at=?2 WHERE id=?3").bind(p.adoptedTaskId,now,intent.catalogId));out.catalog='c.id=(SELECT json_extract(intent_json,\'$.catalogId\') FROM provider_intents WHERE id=?1)';}
    else if(intent.action==='skip'||intent.action==='restore'){domain.push(db.prepare("UPDATE provider_catalog SET item_json=json_set(item_json,'$.isSkipped',json(?1)),entity_version=entity_version+1,updated_at=?2 WHERE id=?3").bind(intent.action==='skip'?'true':'false',now,intent.catalogId));out.catalog='c.id=(SELECT json_extract(intent_json,\'$.catalogId\') FROM provider_intents WHERE id=?1)';}
    else{const r=intent.route;await routeScope(r,m.deviceId,intent.action);domain.push(db.prepare(`INSERT INTO provider_routes(id,bridge_device_id,route_json,entity_version,created_at,updated_at,deleted_at) VALUES(?1,?2,?3,1,?4,?4,?5) ON CONFLICT(id) DO UPDATE SET route_json=excluded.route_json,entity_version=provider_routes.entity_version+1,updated_at=excluded.updated_at,deleted_at=excluded.deleted_at`).bind(r.id,m.deviceId,JSON.stringify(r),now,intent.action==='route.delete'?now:null));out.routes="r.id=(SELECT json_extract(intent_json,'$.route.id') FROM provider_intents WHERE id=?1)";}
   }
   domain.push(db.prepare('UPDATE provider_intents SET state=?1,adopted_task_id=?2,error_code=?3,entity_version=?4,updated_at=?5 WHERE id=?6').bind(p.state,p.adoptedTaskId,p.errorCode,version,now,m.entityId));
  }out.intents='i.id=?1';
 }
 const arrays=[['spaces','spaces s',spaceJson],['projects','projects p',projectJson],['tasks','tasks t',taskRecordJson('?4')],['scopes','provider_scopes sc',scopeJson],['catalog','provider_catalog c',catalogJson],['intents','provider_intents i',intentJson],['routes','provider_routes r',routeJson],['labels','labels l',"json_object('id',l.id,'name',l.name,'spaceId',l.space_id,'entityVersion',l.entity_version,'deletedAt',l.deleted_at)"]] as const;
 // Always bind both entity and mutation IDs; unused ?2 still participates through the final no-op expression.
 const payloadSql=`json_object(${arrays.filter(([key])=>key!=='labels'||m.operation==='label.put'||m.operation==='project.move').map(([key,table,expr])=>`'${key}',json(${arraySql(table,expr,out[key])})`).join(',')}${m.operation==='project.move'?",'projectMove',json('true')":''}${m.operation==='task.restore'?",'taskTrash','restored'":m.operation==='task.purge'?",'taskTrash','purged'":''})`;
 const statements=[db.prepare('INSERT INTO device_sequence_claims(device_id,device_sequence,mutation_id) VALUES(?1,?2,?3)').bind(m.deviceId,m.deviceSequence,m.mutationId),...guards,...domain,
  db.prepare(`INSERT INTO changes(change_seq,protocol_version,product,mutation_id,operation,entity_kind,entity_id,entity_version,payload_json,server_accepted_at) SELECT next_change_seq+1,1,'tasks',?2,'workspace.changed','workspace',?1,?3,${payloadSql},?4 FROM cloud_state WHERE singleton=1`).bind(m.entityId,m.mutationId,version,now,...(m.operation==='project.move'?[JSON.stringify(m.payload.labels)]:[]))];
 if(options.failBeforeReceipt)statements.push(db.prepare('INSERT INTO cloud_state(singleton,next_change_seq) VALUES(1,0)'));
 statements.push(db.prepare("INSERT INTO mutation_receipts(mutation_id,protocol_version,product,canonical_request,canonical_hash,entity_id,entity_version,change_seq,server_accepted_at) SELECT ?1,1,'tasks',?2,?3,?4,?5,change_seq,?6 FROM changes WHERE mutation_id=?1").bind(m.mutationId,canonicalize(raw),hash,m.entityId,version,now),db.prepare('UPDATE cloud_state SET next_change_seq=(SELECT change_seq FROM changes WHERE mutation_id=?1) WHERE singleton=1').bind(m.mutationId),db.prepare('INSERT INTO device_sequences(device_id,last_sequence) VALUES(?1,?2) ON CONFLICT(device_id) DO UPDATE SET last_sequence=excluded.last_sequence WHERE device_sequences.last_sequence+1=excluded.last_sequence').bind(m.deviceId,m.deviceSequence));
 try{await db.batch(statements);}catch(error){
  throwDailyQuota(error);
  const raced=await findReceipt(db,m.mutationId);if(raced)return duplicateOrReuse(raced,hash);
  if(m.operation==='project.delete'||m.operation==='task.moveTree')await assertWebNotCancelled(db,m,hash);
  if((options.fanoutBound!==undefined||options.ownerSession)&&String(error).includes('NOT NULL constraint failed: workspace_guards.valid'))throw fanoutBoundError();
  if(options.ownerSession&&String(error).includes('CHECK constraint failed: web_fanout_cap'))throw webFanoutDeferred();
  const sequence=await db.prepare('SELECT last_sequence FROM device_sequences WHERE device_id=?1').bind(m.deviceId).first<{last_sequence:number}>();
  if((sequence?.last_sequence??0)+1!==m.deviceSequence)throw new ContractError('sequence_gap','The device sequence changed.');
  if(/workspace response too large|SQLITE_TOOBIG|string or blob too big/i.test(String(error)))throw new ContractError('response_too_large','This operation affects too much data for one sync change. No changes were saved.');
  if(String(error).includes('workspace_guards')||String(error).includes('CHECK constraint failed: valid=1')||String(error).includes('entity_version_claims'))throw new ContractError('version_conflict','The workspace changed; refresh and retry.');
  if(String(error).includes('project parent cycle'))throw new ContractError('invalid_request','Project hierarchy would form a cycle.');
  if(String(error).includes('label is outside task Space'))throw new ContractError('invalid_request','The label is outside the task Space.');
  if(String(error).includes('provider_intent_one_unresolved')||String(error).includes('provider_intents.target_key'))throw new ContractError('invalid_transition','An unresolved intent already exists for this target.');
  if(String(error).includes('provider_catalog.integration_kind'))throw new ContractError('source_identity_conflict','Source identity already belongs to another catalog.');
  throw error;
 }
 const receipt=await findReceipt(db,m.mutationId);if(!receipt)throw new Error('Atomic workspace operation has no receipt.');return toReceipt(receipt,'accepted');
}
async function matchingAdoption(db:D1Database,device:string,source:any,taskId:string,space?:string){const task=await db.prepare('SELECT t.space_id,t.source_owner_device_id,sd.integration_kind,sd.external_id_hash FROM tasks t JOIN source_descriptors sd ON sd.task_id=t.id WHERE t.id=?1 AND t.deleted_at IS NULL').bind(taskId).first<Record<string,any>>();if(!task||task.source_owner_device_id!==device||task.integration_kind!==source.integrationKind||task.external_id_hash!==source.externalIdHash||(space!==undefined&&task.space_id!==space))throw new ContractError('source_identity_conflict','Adopted task must match this bridge/source and target Space.');}
