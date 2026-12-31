import {env} from 'cloudflare:workers';
import {it,expect} from 'vitest';
import {applyWorkspaceMutation} from '../src/workspace-mutations.ts';
import {applyTaskCreate} from '../src/task-create.ts';
import {parseWorkspaceMutation} from '../src/workspace-protocol.ts';
import {parseTaskMutation} from '../src/protocol.ts';

const at='2026-10-15T00:00:00.000Z';let number=0;
const source=(hash:string)=>({integrationKind:'todoist',externalIdHash:hash.repeat(64),sourceUrl:null,title:'Synthetic source',description:null,projectName:null,priority:2,plannedOn:null,plannedAt:null,deadlineOn:null,deadlineAt:null,recurrenceRule:null,refreshedAt:at});
function mutation(operation:string,id:string,device:string,sequence:number,payload:any){return {protocolVersion:1,product:'tasks',instanceId:env.INSTANCE_ID,deviceId:device,mutationId:`mutation.owner.${++number}`,deviceSequence:sequence,operation,entityId:id,baseEntityVersion:null,clientCreatedAt:at,payload};}
function rich(id:string,s:any){return {task:{id,spaceId:'space_default',title:'Synthetic',workflowStatus:'inbox',priority:3,createdAt:at,notes:null,plannedOn:null,plannedAt:null,deadlineOn:null,deadlineAt:null,scheduledStart:null,scheduledEnd:null,durationMinutes:null,recurrenceRule:null,projectId:null,labels:[]},source:s};}
function legacy(id:string,s:any){return {task:{id,spaceId:'space_default',title:'Synthetic',completionState:'open',workflowStatus:'inbox',createdAt:at},source:s};}
async function apply(m:any,db=env.DB){const raw=JSON.stringify(m);return m.operation==='task.create'?applyTaskCreate(db,parseTaskMutation(raw,env.INSTANCE_ID) as any,raw):applyWorkspaceMutation(db,parseWorkspaceMutation(raw,env.INSTANCE_ID),raw);}
async function bridge(device:string){await env.DB.prepare("INSERT INTO devices(device_id,display_name,kind,can_sync,can_bridge_provider,created_at) VALUES(?1,'Synthetic','desktop',1,1,?2)").bind(device,at).run();await apply(mutation('provider.scope.put',`scope.${device}`,device,1,{scope:{name:'Synthetic',integrationKind:'todoist',available:true,labelNames:[],projectChoices:[]}}));}
function catalog(device:string,s:any,seq=2){return mutation('provider.catalog.put',`catalog.${device}.${number}`,device,seq,{item:{scopeId:`scope.${device}`,source:s,isSkipped:false,available:true,adoptedTaskId:null,labelNames:[],projectChoices:[]}});}

it('rejects foreign unadopted catalog publication without burning sequence; rightful owner can publish',async()=>{
 const a='device.owner.a',b='device.owner.b',s=source('1');await bridge(a);await bridge(b);
 await apply(mutation('task.createRich','task.owner.a',a,2,rich('task.owner.a',s)));
 const bad=catalog(b,s);await expect(apply(bad)).rejects.toMatchObject({code:'source_identity_conflict'});
 expect(await env.DB.prepare('SELECT mutation_id FROM mutation_receipts WHERE mutation_id=?1').bind(bad.mutationId).first()).toBeNull();
 expect(await env.DB.prepare('SELECT last_sequence FROM device_sequences WHERE device_id=?1').bind(b).first()).toEqual({last_sequence:1});
 await expect(apply(catalog(a,s,3))).resolves.toMatchObject({outcome:'accepted'});
});
for(const operation of ['task.create'])it(`rejects foreign ${operation} after catalog publication and permits own source`,async()=>{
 const suffix=operation==='task.create'?'legacy':'rich',a=`device.owner.${suffix}.a`,b=`device.owner.${suffix}.b`,s=source(operation==='task.create'?'2':'3');await bridge(a);await bridge(b);await apply(catalog(a,s));
 const id=`task.owner.${suffix}`,payload=operation==='task.create'?legacy(id,s):rich(id,s);
 await expect(apply(mutation(operation,id,b,2,payload))).rejects.toMatchObject({code:'source_identity_conflict'});
 await expect(apply(mutation(operation,id,a,3,payload))).resolves.toMatchObject({outcome:'accepted'});
});
it('lets a computer that adds an item take it over from one that only listed it',async()=>{
 const a='device.claim.a',b='device.claim.b',s=source('7');await bridge(a);await bridge(b);const listed=catalog(a,s);await apply(listed);
 await apply(mutation('task.createRich','task.claim.b',b,2,rich('task.claim.b',s)));
 expect(await env.DB.prepare('SELECT source_owner_device_id AS owner FROM tasks WHERE id=?1').bind('task.claim.b').first()).toEqual({owner:b});
 const row=await env.DB.prepare("SELECT external_id_hash AS hash,json_extract(item_json,'$.available') AS available,json_extract(item_json,'$.source.title') AS title,entity_version AS version FROM provider_catalog WHERE id=?1").bind(listed.entityId).first<Record<string,any>>();
 expect(row).toMatchObject({available:0,title:'Released source',version:2});expect(row!.hash).not.toBe(s.externalIdHash);
 const change=await env.DB.prepare('SELECT payload_json AS payload FROM changes ORDER BY change_seq DESC LIMIT 1').first<{payload:string}>();
 expect(JSON.parse(change!.payload).catalog.map((c:any)=>c.id)).toEqual([listed.entityId]);
 // The listing computer cannot list it again.
 await expect(apply(catalog(a,s,3))).rejects.toMatchObject({code:'source_identity_conflict'});
});
it('keeps an item with the listing computer while it is adding it',async()=>{
 const a='device.claim.busy.a',b='device.claim.busy.b',s=source('8');await bridge(a);await bridge(b);const listed=catalog(a,s);await apply(listed);
 await env.DB.prepare("INSERT INTO provider_intents(id,bridge_device_id,target_key,action,intent_json,state,entity_version,created_at,updated_at) VALUES('intent.busy',?1,?2,'adopt','{}','started',1,?3,?3)").bind(a,`catalog:${listed.entityId}`,at).run();
 await expect(apply(mutation('task.createRich','task.claim.busy',b,2,rich('task.claim.busy',s)))).rejects.toMatchObject({code:'source_identity_conflict'});
});
it('rejects a request still waiting for the listing computer when the item is taken over',async()=>{
 const a='device.claim.wait.a',b='device.claim.wait.b',s=source('9');await bridge(a);await bridge(b);const listed=catalog(a,s);await apply(listed);
 await env.DB.prepare("INSERT INTO provider_intents(id,bridge_device_id,target_key,action,intent_json,state,entity_version,created_at,updated_at) VALUES('intent.wait',?1,?2,'adopt','{}','pending_desktop',1,?3,?3)").bind(a,`catalog:${listed.entityId}`,at).run();
 await apply(mutation('task.createRich','task.claim.wait',b,2,rich('task.claim.wait',s)));
 expect(await env.DB.prepare("SELECT state,error_code AS error FROM provider_intents WHERE id='intent.wait'").first()).toEqual({state:'rejected',error:'source_claimed'});
});
it('takes over a listing published while the item was being added',async()=>{
 const a='device.claim.late.a',b='device.claim.late.b',s=source('a');await bridge(a);await bridge(b);const listed=catalog(a,s);
 const db=new Proxy(env.DB,{get(target,key){if(key==='batch')return async(statements:D1PreparedStatement[])=>{await apply(listed);return target.batch(statements)};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}});
 await expect(apply(mutation('task.createRich','task.claim.late',b,2,rich('task.claim.late',s)),db)).resolves.toMatchObject({outcome:'accepted'});
 expect(await env.DB.prepare("SELECT json_extract(item_json,'$.source.title') AS title FROM provider_catalog WHERE id=?1").bind(listed.entityId).first()).toEqual({title:'Released source'});
 const change=await env.DB.prepare('SELECT payload_json AS payload FROM changes ORDER BY change_seq DESC LIMIT 1').first<{payload:string}>();
 expect(JSON.parse(change!.payload).catalog.map((c:any)=>c.id)).toEqual([listed.entityId]);
});
it('does not grant a source whose imported live task owner is unknown',async()=>{
 const a='device.owner.unknown',s=source('4');await bridge(a);await apply(mutation('task.createRich','task.owner.unknown',a,2,rich('task.owner.unknown',s)));await env.DB.prepare('UPDATE tasks SET source_owner_device_id=NULL WHERE id=?1').bind('task.owner.unknown').run();
 await expect(apply(catalog(a,s,3))).rejects.toMatchObject({code:'source_identity_conflict'});
});
for(const operation of ['task.create'])it(`atomically prevents split bridge ownership when catalog races ${operation}`,async()=>{
 const suffix=operation==='task.create'?'legacy':'rich',a=`device.race.${suffix}.a`,b=`device.race.${suffix}.b`,s=source(operation==='task.create'?'5':'6');await bridge(a);await bridge(b);
 let arrived=0,release!:()=>void;const barrier=new Promise<void>(resolve=>release=resolve);
 const db=new Proxy(env.DB,{get(target,key){if(key==='batch')return async(statements:D1PreparedStatement[])=>{if(++arrived===2)release();await barrier;return target.batch(statements)};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value}});
 const id=`task.race.${suffix}`,m=mutation(operation,id,b,2,operation==='task.create'?legacy(id,s):rich(id,s));
 const outcomes=await Promise.allSettled([apply(catalog(a,s),db),apply(m,db)]);expect(outcomes.filter(r=>r.status==='fulfilled')).toHaveLength(1);
 const task=await env.DB.prepare('SELECT source_owner_device_id AS owner FROM tasks WHERE id=?1').bind(id).first<{owner:string}>(),entry=await env.DB.prepare('SELECT bridge_device_id AS owner FROM provider_catalog WHERE integration_kind=?1 AND external_id_hash=?2').bind(s.integrationKind,s.externalIdHash).first<{owner:string}>();
 expect(Boolean(task)!==Boolean(entry)).toBe(true);
 const loser=task?a:b;expect(await env.DB.prepare('SELECT last_sequence FROM device_sequences WHERE device_id=?1').bind(loser).first()).toEqual({last_sequence:1});
});
