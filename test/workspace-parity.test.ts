import {env,exports} from 'cloudflare:workers';
import {describe,it,expect} from 'vitest';
import {applyWorkspaceMutation} from '../src/workspace-mutations.ts';
import {parseWorkspaceMutation} from '../src/workspace-protocol.ts';
import {canonicalize,computeCanonicalHash} from '../src/protocol.ts';
const at='2026-10-13T00:00:00.000Z';let counter=0;
function envelope(operation:string,entityId:string,base:number|null,payload:any,deviceId?:string,sequence=1){return {protocolVersion:1,product:'tasks',instanceId:env.INSTANCE_ID,deviceId:deviceId??`device.workspace.${++counter}`,mutationId:`mutation.workspace.${++counter}`,deviceSequence:sequence,operation,entityId,baseEntityVersion:base,payload,clientCreatedAt:at};}
async function post(m:any){const response=await exports.default.fetch('https://personal-cloud.local/v1/tasks/mutations',{method:'POST',body:JSON.stringify(m)});return {status:response.status,body:await response.json() as any};}
function rich(id:string,fields:any={}){return {task:{id,spaceId:'space_default',title:'Example',workflowStatus:'inbox',priority:3,createdAt:at,notes:null,plannedOn:null,plannedAt:null,deadlineOn:null,deadlineAt:null,scheduledStart:null,scheduledEnd:null,durationMinutes:null,recurrenceRule:null,projectId:null,labels:[],...fields}};}
const space=(name:string,isArchived=false)=>({space:{name,color:null,icon:null,sortOrder:0,isArchived,createdAt:at}});
const project=(name:string)=>({project:{spaceId:'space_default',name,description:'Project notes',color:null,icon:null,parentId:null,sortOrder:0,status:'active',isFavorite:true,createdAt:at}});
const source={integrationKind:'todoist',externalIdHash:'f'.repeat(64),sourceUrl:null,title:'Provider task',description:null,projectName:null,priority:2,plannedOn:null,plannedAt:null,deadlineOn:null,deadlineAt:null,recurrenceRule:'weekly',refreshedAt:at};
const scopePayload=(integrationKind='todoist',available=true)=>({scope:{name:'Synthetic connection',integrationKind,available,labelNames:['Observed'],projectChoices:[{id:'choice.scoped',name:'Cached zero-task project'}]}});
describe.sequential('workspace v1 atomic local contract',()=>{
 it('changes labels and priority in one version and rolls back invalid relation edits',async()=>{
  const id='task.workspace.bulk',label='label.workspace.bulk';
  expect((await post(envelope('task.createRich',id,null,rich(id,{labels:[{id:label,name:'Bulk'}]})))).status).toBe(201);
  const failed=await post(envelope('task.patch',id,1,{fields:{priority:1},parentId:id,labelIds:[],priorLabelBound:1}));
  expect(failed.body.error.code).toBe('version_conflict');
  const changed=await post(envelope('task.patch',id,1,{fields:{priority:1},labelIds:[],priorLabelBound:1}));
  expect(changed.status).toBe(201);
  const record=await env.DB.prepare('SELECT payload_json FROM changes WHERE change_seq=?1').bind(changed.body.changeSeq).first<{payload_json:string}>();
  expect(JSON.parse(record!.payload_json).tasks).toMatchObject([{id,priority:1,labels:[],entityVersion:2}]);
 });
 it('creates versioned references, replays identically, rejects changed IDs and stale versions',async()=>{const m=envelope('space.put','space.workspace',null,space('Workspace'));expect((await post(m)).status).toBe(201);expect((await post(m)).body.outcome).toBe('duplicate');expect((await post({...m,payload:space('Changed')})).body.error.code).toBe('mutation_id_reused');expect((await post(envelope('space.put',m.entityId,1,space('Renamed')))).status).toBe(201);expect((await post(envelope('space.put',m.entityId,1,space('Stale')))).body.error.code).toBe('version_conflict');});
 it('rolls all fields/labels/sequence/history back on failed rich create then exact replay succeeds',async()=>{const id='task.workspace.rollback',m=envelope('task.createRich',id,null,rich(id,{notes:'Atomic',labels:[{id:'label.workspace',name:'Focus'}]}));await expect(applyWorkspaceMutation(env.DB,parseWorkspaceMutation(JSON.stringify(m),env.INSTANCE_ID),JSON.stringify(m),{failBeforeReceipt:true})).rejects.toThrow();expect(await env.DB.prepare('SELECT id FROM tasks WHERE id=?1').bind(id).first()).toBeNull();expect(await env.DB.prepare('SELECT mutation_id FROM device_sequence_claims WHERE mutation_id=?1').bind(m.mutationId).first()).toBeNull();expect((await post(m)).status).toBe(201);expect((await post(m)).body.outcome).toBe('duplicate');});
 it('patches multiple fields atomically with date/exact clear semantics and enriched reads',async()=>{const id='task.workspace.fields';expect((await post(envelope('task.createRich',id,null,rich(id,{deadlineAt:at,scheduledStart:at,recurrenceRule:'daily'})))).status).toBe(201);expect((await post(envelope('task.patch',id,1,{fields:{notes:'Edited',priority:1,deadlineOn:'2026-10-14'}}))).status).toBe(201);const read=await exports.default.fetch('https://personal-cloud.local/v1/tasks',{headers:{'x-openza-test-session':'k5-local-read-only'}});const t=(await read.json() as any).tasks.find((t:any)=>t.id===id);expect(t).toMatchObject({notes:'Edited',priority:1,deadlineOn:'2026-10-14',deadlineAt:null,scheduledStart:at,recurrenceRule:'daily',entityVersion:2});});
 it('moves whole tree with internal parent preserved, one version per task, one durable change',async()=>{const root='task.workspace.tree',child=root+'.child';await post(envelope('task.createRich',root,null,rich(root)));await post(envelope('task.createRich',child,null,rich(child)));await post(envelope('task.setParent',child,1,{parentId:root}));const moved=await post(envelope('task.moveTree',root,1,{spaceId:'space.workspace',fields:{notes:'Moved'}}));expect(moved.status).toBe(201);const rows=(await env.DB.prepare('SELECT id,space_id,parent_id,notes,entity_version FROM tasks WHERE id IN(?1,?2) ORDER BY id').bind(root,child).all()).results;expect(rows).toEqual([{id:root,space_id:'space.workspace',parent_id:null,notes:'Moved',entity_version:2},{id:child,space_id:'space.workspace',parent_id:root,notes:null,entity_version:3}]);const payload=await env.DB.prepare('SELECT payload_json FROM changes WHERE change_seq=?1').bind(moved.body.changeSeq).first<{payload_json:string}>();expect(JSON.parse(payload!.payload_json).tasks).toHaveLength(2);});
 it('project deletion atomically moves tasks to Inbox, retains tombstone and rejects resurrection',async()=>{const id='project.workspace';expect((await post(envelope('project.put',id,null,project('Release')))).status).toBe(201);const task='task.workspace.project';await post(envelope('task.createRich',task,null,rich(task,{projectId:id,workflowStatus:'next'})));expect((await post(envelope('project.delete',id,1,{}))).status).toBe(201);expect(await env.DB.prepare('SELECT project_id,workflow_status,entity_version FROM tasks WHERE id=?1').bind(task).first()).toEqual({project_id:null,workflow_status:'inbox',entity_version:2});expect((await post(envelope('project.put',id,null,project('Resurrect')))).body.error.code).toBe('entity_exists');});
 it('old readers cannot advance past workspace changes; negotiated feed/bootstrap have exact full records',async()=>{const legacy=await exports.default.fetch('https://personal-cloud.local/sync/changes?after=0&limit=50');expect(legacy.status).toBe(409);expect((await legacy.json() as any).error.code).toBe('upgrade_required');const read=await exports.default.fetch('https://personal-cloud.local/sync/changes?after=0&limit=50&workspace=1');expect(read.status).toBe(200);const feed=await read.json() as any;const change=feed.changes.find((c:any)=>c.operation==='workspace.changed');expect(Object.keys(change.payload).sort()).toEqual(['catalog','intents','projects','routes','scopes','spaces','tasks']);const boot=await exports.default.fetch('https://personal-cloud.local/sync/bootstrap?workspace=1');expect(boot.status).toBe(200);const b=await boot.json() as any;expect(b.snapshot.tasks.find((t:any)=>t.id==='task.workspace.fields')).toMatchObject({deadlineAt:null,scheduledStart:at,sourceOwnerDeviceId:null,labels:[]});expect(b.snapshot.projects.find((p:any)=>p.id==='project.workspace').deletedAt).toBeTruthy();expect((await exports.default.fetch('https://personal-cloud.local/sync/bootstrap')).status).toBe(409);});
 it('owned provider catalog and durable adopt request/start/result separate receipt from confirmation',async()=>{const device='device.workspace.bridge';await env.DB.prepare("INSERT INTO devices(device_id,display_name,kind,can_sync,can_bridge_provider,created_at) VALUES(?1,'Synthetic bridge','desktop',1,1,?2)").bind(device,at).run();let seq=1;const catalog='catalog.workspace';expect((await post(envelope('provider.scope.put','scope_workspace',null,{scope:{name:'Todoist',integrationKind:'todoist',available:true,labelNames:['Focus'],projectChoices:[]}},device,seq++))).status).toBe(201);const item={scopeId:'scope_workspace',source,isSkipped:false,available:true,adoptedTaskId:null,labelNames:['Focus'],projectChoices:[]};expect((await post(envelope('provider.catalog.put',catalog,null,{item},device,seq++))).status).toBe(201);expect((await post(envelope('provider.catalog.put',catalog,1,{item:{...item,source:{...source,refreshedAt:'2026-10-12T00:00:00.000Z'}}},device,seq))).body.error.code).toBe('invalid_transition');expect((await post(envelope('provider.catalog.put',catalog,1,{item}))).body.error.code).toBe('source_identity_conflict');const id='intent.workspace';expect((await post(envelope('provider.intent.request',id,null,{intent:{bridgeDeviceId:device,action:'adopt',catalogId:catalog,spaceId:'space_default',route:null}}))).status).toBe(201);const pending=await exports.default.fetch('https://personal-cloud.local/v1/provider/intents',{headers:{'x-openza-test-device':device}});expect((await pending.json() as any).intents[0]).toMatchObject({id,state:'pending_desktop',entityVersion:1});expect((await post(envelope('provider.intent.start',id,1,{},device,seq++))).status).toBe(201);expect((await post(envelope('provider.intent.resolve',id,2,{state:'confirmed',adoptedTaskId:'task.notyet',errorCode:null},device,seq))).body.error.code).toBe('source_identity_conflict');const task='task.workspace.adopt';expect((await post(envelope('task.createRich',task,null,{...rich(task),source},device,seq++))).status).toBe(201);expect((await post(envelope('provider.intent.resolve',id,2,{state:'confirmed',adoptedTaskId:task,errorCode:null},device,seq++))).status).toBe(201);expect((await post(envelope('provider.intent.start',id,3,{},device,seq))).body.error.code).toBe('invalid_transition');const read=await exports.default.fetch('https://personal-cloud.local/v1/provider/catalog');expect((await read.json() as any).catalog[0]).toMatchObject({id:catalog,adoptedTaskId:task,entityVersion:2});expect((await post(envelope('task.patch',task,1,{fields:{title:'Forbidden'}}))).body.error.code).toBe('invalid_request');});
});

it('negotiates label metadata and removes incompatible links only with permission',async()=>{
 const id='label.negotiated',task='task.negotiated',target='space.label.target',name='Release label';
 await post(envelope('space.put',target,null,space('Target')));
 expect((await post(envelope('task.createRich',task,null,rich(task,{labels:[{id,name}]})))).status).toBe(201);
 const scope=(allowRemoval:boolean)=>({label:{name,spaceId:target,allowRemoval}});
 expect((await post(envelope('label.put',id,null,scope(false)))).status).toBe(409);
 expect(await env.DB.prepare('SELECT label_id FROM task_labels WHERE task_id=?1').bind(task).first()).toEqual({label_id:id});
 const changed=await post(envelope('label.put',id,null,scope(true)));expect(changed.status).toBe(201);
 const checkpoint=changed.body.changeSeq-1;
 const feed=(extra='')=>exports.default.fetch(`https://personal-cloud.local/sync/changes?after=${checkpoint}&limit=1&workspace=1${extra}`);
 expect((await feed()).status).toBe(409);
 const response=await feed('&labelSpaces=1');expect(response.status).toBe(200);
 const body=await response.json() as any;
 expect(body.changes[0].payload.labels).toEqual([{id,name,spaceId:target,entityVersion:1,deletedAt:null}]);
 expect(body.changes[0].payload.tasks).toEqual([expect.objectContaining({id:task,labels:[],entityVersion:2})]);
 const boot=await exports.default.fetch('https://personal-cloud.local/sync/bootstrap?workspace=1&labelSpaces=1');
 expect((await boot.json() as any).snapshot.labels).toContainEqual({id,name,spaceId:target,entityVersion:1,deletedAt:null});
});

it('rejects conflicting concurrent metadata versions and preserves both accepted sequence and prior values',async()=>{
 const id='space.concurrent';await post(envelope('space.put',id,null,space('Before')));
 const outcomes=await Promise.all(['First','Second'].map(name=>post(envelope('space.put',id,1,space(name)))));
 expect(outcomes.map(x=>x.status).sort()).toEqual([201,409]);
 expect(await env.DB.prepare('SELECT entity_version FROM spaces WHERE id=?1').bind(id).first()).toEqual({entity_version:2});
});

it('rejects new global label collisions in rich create and legacy attachment without changing existing labels',async()=>{
 const id='label.guard.scoped',name='Scope collision',target='space.label.guard',task='task.label.guard';
 expect((await post(envelope('space.put',target,null,space('Target')))).status).toBe(201);
 expect((await post(envelope('label.put',id,null,{label:{name,spaceId:target,allowRemoval:false}}))).status).toBe(201);
 const create=(labels:{id:string;name:string}[])=>post(envelope('task.createRich',task,null,rich(task,{spaceId:target,labels})));
 expect((await create([{id:'label.guard.conflict',name:name.toUpperCase()}])).status).toBe(409);
 expect((await create([{id:'label.guard.first',name:'One name'},{id:'label.guard.second',name:'ONE NAME'}])).status).toBe(409);
 expect((await create([])).status).toBe(201);
 const add=(label:{id:string;name:string})=>post(envelope('task.addLabel',task,1,{label}));
 expect((await add({id:'label.guard.conflict',name:name.toUpperCase()})).status).toBe(409);
 expect((await add({id,name:'Stale name'})).status).toBe(201);
 expect(await env.DB.prepare('SELECT name,space_id FROM labels WHERE id=?1').bind(id).first()).toEqual({name,space_id:target});
});
it('rolls tree mutation, claims, versions and receipt back together on a transaction failure',async()=>{
 const id='task.rollback.tree';await post(envelope('task.createRich',id,null,rich(id)));
 const m=envelope('task.moveTree',id,1,{spaceId:'space_default',fields:{notes:'Never persisted'}}),raw=JSON.stringify(m);
 await expect(applyWorkspaceMutation(env.DB,parseWorkspaceMutation(raw,env.INSTANCE_ID),raw,{failBeforeReceipt:true})).rejects.toThrow();
 expect(await env.DB.prepare('SELECT notes,entity_version FROM tasks WHERE id=?1').bind(id).first()).toEqual({notes:null,entity_version:1});
 expect(await env.DB.prepare('SELECT mutation_id FROM entity_version_claims WHERE mutation_id=?1').bind(m.mutationId).first()).toBeNull();
 expect((await post(m)).status).toBe(201);
});
it('last active Space cannot be archived, including serialized guard rejection',async()=>{
 const rows=(await env.DB.prepare('SELECT id,created_at,entity_version FROM spaces WHERE is_archived=0').all<any>()).results;
 for(const row of rows.slice(1))expect((await post(envelope('space.put',row.id,row.entity_version,{space:{...space('Archived',true).space,createdAt:row.created_at}}))).status).toBe(201);
 const row=rows[0];expect((await post(envelope('space.put',row.id,row.entity_version,{space:{...space('Last',true).space,createdAt:row.created_at}}))).body.error.code).toBe('invalid_transition');
});
it('strict rich create rejects null source, unsafe URLs, unknown fields and contradictory dates',()=>{
 const id='task.validation';for(const payload of [{...rich(id),source:null},{...rich(id),source:{...source,sourceUrl:'javascript:alert(1)'}},{...rich(id),source:{...source,sourceUrl:'https://user:password@example.com/task'}},rich(id,{unexpected:'secret'}),rich(id,{deadlineOn:'2026-10-13',deadlineAt:at})])expect(()=>parseWorkspaceMutation(JSON.stringify(envelope('task.createRich',id,null,payload)),env.INSTANCE_ID)).toThrow();
});
it('reconciles uncertain skip/restore and confirms/tombstones bridge-owned routing without guessing provider success',async()=>{
 const device='device.workspace.routes',catalogId='catalog.workspace.routes',item={scopeId:'scope_routes',source:{...source,externalIdHash:'c'.repeat(64)},isSkipped:false,available:true,adoptedTaskId:null,labelNames:['Focus'],projectChoices:[{id:'choice.opaque',name:'Provider project'}]};
 await env.DB.prepare("INSERT INTO devices(device_id,display_name,kind,can_sync,can_bridge_provider,created_at) VALUES(?1,'Synthetic routing','desktop',1,1,?2)").bind(device,at).run();let seq=1;
 expect((await post(envelope('provider.scope.put',item.scopeId,null,{scope:{name:'Routing',integrationKind:'todoist',available:true,labelNames:item.labelNames,projectChoices:item.projectChoices}},device,seq++))).status).toBe(201);
 expect((await post(envelope('provider.catalog.put',catalogId,null,{item},device,seq++))).status).toBe(201);
 const request=async(id:string,action:string,route:any=null)=>post(envelope('provider.intent.request',id,null,{intent:{bridgeDeviceId:device,action,catalogId:route?null:catalogId,spaceId:null,route}}));
 const id='intent.routes.skip';expect((await request(id,'skip')).status).toBe(201);expect((await request(id+'.duplicate','skip')).body.error.code).toBe('invalid_transition');
 expect((await post(envelope('provider.intent.start',id,1,{}))).body.error.code).toBe('source_identity_conflict');
 expect((await post(envelope('provider.intent.start',id,1,{},device,seq++))).status).toBe(201);
 expect((await post(envelope('provider.intent.resolve',id,2,{state:'uncertain',adoptedTaskId:null,errorCode:'delivery_uncertain'},device,seq++))).status).toBe(201);
 expect(JSON.parse((await env.DB.prepare('SELECT item_json FROM provider_catalog WHERE id=?1').bind(catalogId).first<any>()).item_json).isSkipped).toBe(false);
 expect((await post(envelope('provider.intent.resolve',id,3,{state:'confirmed',adoptedTaskId:null,errorCode:null},device,seq++))).status).toBe(201);
 const restore=id+'.restore';expect((await request(restore,'restore')).status).toBe(201);expect((await post(envelope('provider.intent.start',restore,1,{},device,seq++))).status).toBe(201);expect((await post(envelope('provider.intent.resolve',restore,2,{state:'confirmed',adoptedTaskId:null,errorCode:null},device,seq++))).status).toBe(201);
 const route={id:'route.workspace',scopeId:item.scopeId,label:'Focus',spaceId:'space_default',moveToProjectId:'choice.opaque'},put=id+'.route';expect((await request(put,'route.put',route)).status).toBe(201);expect(await env.DB.prepare('SELECT id FROM provider_routes WHERE id=?1').bind(route.id).first()).toBeNull();
 expect((await post(envelope('provider.intent.start',put,1,{},device,seq++))).status).toBe(201);expect((await post(envelope('provider.intent.resolve',put,2,{state:'confirmed',adoptedTaskId:null,errorCode:null},device,seq++))).status).toBe(201);
 const del=id+'.delete';expect((await request(del,'route.delete',route)).status).toBe(201);expect((await post(envelope('provider.intent.start',del,1,{},device,seq++))).status).toBe(201);expect((await post(envelope('provider.intent.resolve',del,2,{state:'confirmed',adoptedTaskId:null,errorCode:null},device,seq++))).status).toBe(201);
 const read=await exports.default.fetch('https://personal-cloud.local/v1/provider/catalog'),data=await read.json() as any;expect(data.routes.find((r:any)=>r.id===route.id)).toMatchObject({entityVersion:2,deletedAt:expect.any(String)});expect(data.intents.filter((i:any)=>i.route?.id===route.id)).toHaveLength(1);
});
it('completed projects remain assignable like Linux while archived projects cannot receive new tasks',async()=>{
 const id='project.completed';expect((await post(envelope('project.put',id,null,{project:{...project('Completed').project,status:'completed'}}))).status).toBe(201);
 expect((await post(envelope('task.createRich','task.completed.project',null,rich('task.completed.project',{projectId:id})))).status).toBe(201);
 expect((await post(envelope('project.put',id,1,{project:{...project('Archived').project,status:'archived'}}))).status).toBe(201);
 expect((await post(envelope('task.createRich','task.archived.project',null,rich('task.archived.project',{projectId:id})))).body.error.code).toBe('parent_not_found');
});
it('projects refreshed provider titles into Web reads and full workspace records without editing creation storage',async()=>{
 const id='task.workspace.title',device='device.title',descriptor={...source,externalIdHash:'e'.repeat(64)};
 await post(envelope('task.createRich',id,null,{...rich(id),source:descriptor},device,1));
 await post(envelope('source.refreshSnapshot',id,null,{source:{...descriptor,title:'Latest provider title',refreshedAt:'2026-10-14T00:00:00.000Z'}},device,2));
 const response=await exports.default.fetch('https://personal-cloud.local/v1/tasks',{headers:{'x-openza-test-session':env.K5_TEST_SESSION}}),data=await response.json() as any;
 expect(data.tasks.find((t:any)=>t.id===id).title).toBe('Latest provider title');
 await post(envelope('task.patch',id,1,{fields:{notes:'Overlay only'}}));
 const snapshot=await exports.default.fetch('https://personal-cloud.local/sync/bootstrap?workspace=1&labelSpaces=1'),boot=await snapshot.json() as any;
 expect(boot.snapshot.tasks.find((t:any)=>t.id===id).title).toBe('Latest provider title');
 expect(await env.DB.prepare('SELECT title FROM tasks WHERE id=?1').bind(id).first()).toEqual({title:'Provider task'});
});
it('routes only within an owned Todoist connection, including zero-task cached projects and unavailable cleanup',async()=>{
 const bridge='device.scoped',scopeId='scope_zero_tasks';await env.DB.prepare("INSERT INTO devices(device_id,display_name,kind,can_sync,can_bridge_provider,created_at) VALUES(?1,'Scoped synthetic','desktop',1,1,?2)").bind(bridge,at).run();
 expect((await post(envelope('provider.scope.put',scopeId,null,scopePayload(),bridge,1))).status).toBe(201);
 expect((await post(envelope('provider.scope.put','scope_microsoft',null,scopePayload('microsoft-todo'),bridge,2))).status).toBe(201);
 const route={id:'route.zero',scopeId,label:'Unobserved typed label',spaceId:'space_default',moveToProjectId:'choice.scoped'};
 const request=(id:string,r:any,action='route.put',device=bridge)=>post(envelope('provider.intent.request',id,null,{intent:{bridgeDeviceId:device,action,catalogId:null,spaceId:null,route:r}}));
 expect((await request('intent.unscoped',{id:'route.old',label:null,spaceId:'space_default',moveToProjectId:null})).body.error.code).toBe('unsupported');
 expect((await request('intent.unknown',{...route,scopeId:'scope_missing'})).body.error.code).toBe('source_identity_conflict');
 expect((await request('intent.foreign',route,'route.put','device.workspace.bridge')).body.error.code).toBe('source_identity_conflict');
 expect((await request('intent.microsoft',{...route,scopeId:'scope_microsoft'})).body.error.code).toBe('unsupported');
 expect((await request('intent.project.foreign',{...route,moveToProjectId:'choice.other'})).body.error.code).toBe('parent_not_found');
 expect((await request('intent.zero',route)).status).toBe(201);
 expect((await post(envelope('provider.intent.start','intent.zero',1,{},bridge,3))).status).toBe(201);
 expect((await post(envelope('provider.intent.resolve','intent.zero',2,{state:'confirmed',adoptedTaskId:null,errorCode:null},bridge,4))).status).toBe(201);
 expect((await post(envelope('provider.scope.put',scopeId,1,scopePayload('todoist',false),bridge,5))).status).toBe(201);
 expect((await request('intent.unavailable',route)).body.error.code).toBe('invalid_transition');
 expect((await request('intent.cleanup',{...route,spaceId:'space.archived.synthetic'},'route.delete')).status).toBe(201);
 expect((await post(envelope('provider.intent.start','intent.cleanup',1,{},bridge,6))).status).toBe(201);
 expect((await post(envelope('provider.intent.resolve','intent.cleanup',2,{state:'confirmed',adoptedTaskId:null,errorCode:null},bridge,7))).status).toBe(201);
 const catalog=await (await exports.default.fetch('https://personal-cloud.local/v1/provider/catalog')).json() as any;expect(catalog.scopes.find((s:any)=>s.id===scopeId)).toMatchObject({bridgeDeviceId:bridge,available:false,projectChoices:scopePayload().scope.projectChoices,entityVersion:2});expect(catalog.catalog.some((c:any)=>c.scopeId===scopeId)).toBe(false);
 const boot=await (await exports.default.fetch('https://personal-cloud.local/sync/bootstrap?workspace=1&labelSpaces=1')).json() as any;expect(boot.snapshot.scopes.find((s:any)=>s.id===scopeId)).toMatchObject({id:scopeId,integrationKind:'todoist'});
});
it('preserves old exact receipts and six-array history while refusing new unscoped publication',async()=>{
 // Static pre-capability-2 upgrade fixture; no live provider or device sequence is fabricated for acceptance.
 const bridge='device.legacy.fixture',id='catalog.legacy.fixture',item={source:{...source,externalIdHash:'b'.repeat(64)},isSkipped:false,available:true,adoptedTaskId:null,labelNames:[],projectChoices:[]},m=envelope('provider.catalog.put',id,null,{item},bridge,1),raw=JSON.stringify(m),canonical=canonicalize(raw),hash=await computeCanonicalHash(raw);
 const seq=(await env.DB.prepare('SELECT next_change_seq FROM cloud_state WHERE singleton=1').first<{next_change_seq:number}>())!.next_change_seq+1,payload={spaces:[],projects:[],tasks:[],catalog:[],intents:[],routes:[]};
 await env.DB.batch([
 env.DB.prepare("INSERT INTO devices(device_id,display_name,kind,can_sync,can_bridge_provider,created_at) VALUES(?1,'Legacy fixture','desktop',1,1,?2)").bind(bridge,at),
 env.DB.prepare('INSERT INTO provider_catalog(id,bridge_device_id,integration_kind,external_id_hash,item_json,entity_version,refreshed_at,created_at,updated_at) VALUES(?1,?2,?3,?4,?5,1,?6,?6,?6)').bind(id,bridge,source.integrationKind,item.source.externalIdHash,JSON.stringify(item),at),
 env.DB.prepare("INSERT INTO changes(change_seq,protocol_version,product,mutation_id,operation,entity_kind,entity_id,entity_version,payload_json,server_accepted_at) VALUES(?1,1,'tasks',?2,'workspace.changed','workspace',?3,1,?4,?5)").bind(seq,m.mutationId,id,JSON.stringify(payload),at),
 env.DB.prepare("INSERT INTO mutation_receipts(mutation_id,protocol_version,product,canonical_request,canonical_hash,entity_id,entity_version,change_seq,server_accepted_at) VALUES(?1,1,'tasks',?2,?3,?4,1,?5,?6)").bind(m.mutationId,canonical,hash,id,seq,at),
 env.DB.prepare('UPDATE cloud_state SET next_change_seq=?1 WHERE singleton=1').bind(seq)]);
 expect((await post(m)).body.outcome).toBe('duplicate');expect((await post({...m,payload:{item:{...item,isSkipped:true}}})).body.error.code).toBe('mutation_id_reused');
 expect((await post(envelope('provider.catalog.put','catalog.new.unscoped',null,{item},bridge,1))).body.error.code).toBe('unsupported');
 const feed=await (await exports.default.fetch(`https://personal-cloud.local/sync/changes?after=${seq-1}&limit=50&workspace=1`)).json() as any;expect(feed.changes[0].payload.scopes).toEqual([]);
 expect(JSON.parse((await env.DB.prepare('SELECT payload_json FROM changes WHERE change_seq=?1').bind(seq).first<{payload_json:string}>())!.payload_json)).toEqual(payload);
 const data=await (await exports.default.fetch('https://personal-cloud.local/v1/provider/catalog')).json() as any;expect(data.catalog.find((c:any)=>c.id===id).scopeId).toBeNull();
});
it('recovers a purged rich source identity without borrowing the first descendant in a workspace tree change',async()=>{
 const device='device.history.rich',root='task.zzz.history.root',child='task.aaa.history.child',rootSource={...source,externalIdHash:'9'.repeat(64)},childSource={...source,externalIdHash:'8'.repeat(64)};let seq=1;
 expect((await post(envelope('task.createRich',root,null,{...rich(root),source:rootSource},device,seq++))).status).toBe(201);
 expect((await post(envelope('task.createRich',child,null,{...rich(child),source:childSource},device,seq++))).status).toBe(201);
 expect((await post(envelope('task.setParent',child,1,{parentId:root},device,seq++))).status).toBe(201);
 const moved=await post(envelope('task.moveTree',root,1,{spaceId:'space_default',fields:{}},device,seq++));expect(moved.status).toBe(201);
 const tree=JSON.parse((await env.DB.prepare('SELECT payload_json FROM changes WHERE change_seq=?1').bind(moved.body.changeSeq).first<{payload_json:string}>())!.payload_json);expect(tree.tasks[0].id).toBe(child);
 expect((await post(envelope('task.delete',child,3,{deletedAt:at},device,seq++))).status).toBe(201);
 expect((await post(envelope('task.delete',root,2,{deletedAt:at},device,seq++))).status).toBe(201);
 // Simulate retention compaction of the deleted child/root rows, preserving immutable history.
 await env.DB.batch([env.DB.prepare('DELETE FROM tasks WHERE id=?1').bind(child),env.DB.prepare('DELETE FROM tasks WHERE id=?1').bind(root)]);
 expect((await post(envelope('source.refreshSnapshot',root,null,{source:childSource},device,seq))).body.error.code).toBe('source_identity_conflict');
 const refresh=envelope('source.refreshSnapshot',root,null,{source:rootSource},device,seq++);expect((await post(refresh)).body).toMatchObject({outcome:'accepted',entityVersion:3});expect((await post(refresh)).body.outcome).toBe('duplicate');
 expect(await env.DB.prepare('SELECT id FROM tasks WHERE id=?1').bind(root).first()).toBeNull();
});
describe.sequential('project move',()=>{
 it('restores a deleted subtask into its live parent Space',async()=>{
  const target='space.restore.parent',parent='task.restore.parent',child='task.restore.child';
  for(const m of [
   envelope('space.put',target,null,space('Parent target')),
   envelope('task.createRich',parent,null,rich(parent)),
   envelope('task.createRich',child,null,rich(child)),
  ])expect(await post(m)).toMatchObject({status:201});
  await env.DB.prepare('UPDATE tasks SET parent_id=? WHERE id=?').bind(parent,child).run();
  expect(await post(envelope('task.delete',child,1,{deletedAt:new Date().toISOString()}))).toMatchObject({status:201});
  expect(await post(envelope('task.moveTree',parent,1,{spaceId:target,fields:{}}))).toMatchObject({status:201});
  expect(await post(envelope('task.restore',child,2,{}))).toMatchObject({status:201});
  expect(await env.DB.prepare('SELECT space_id,parent_id FROM tasks WHERE id=?').bind(child).first())
   .toEqual({space_id:target,parent_id:parent});
 });
 it('restores a deleted task into the current Space of its project',async()=>{
  const target='space.restore.project',id='project.restore.move',task='task.restore.project',label='label.restore.project',child='task.restore.livechild';
  for(const m of [
   envelope('space.put',target,null,space('Restore target')),
   envelope('project.put',id,null,project('Restore project')),
   envelope('label.put',label,null,{label:{name:'Old Space label',spaceId:'space_default',allowRemoval:false}}),
   envelope('task.createRich',task,null,rich(task,{projectId:id,workflowStatus:'next',labels:[{id:label,name:'Old Space label'}]})),
   envelope('task.delete',task,1,{deletedAt:new Date().toISOString()}),
   envelope('project.move',id,1,{spaceId:target,name:'Restore project',labels:[]}),
   envelope('task.createRich',child,null,rich(child,{labels:[{id:label,name:'Old Space label'}]})),
  ])expect(await post(m)).toMatchObject({status:201});
  await env.DB.prepare('UPDATE tasks SET parent_id=? WHERE id=?').bind(task,child).run();
  expect(await post(envelope('task.restore',task,2,{}))).toMatchObject({status:201});
  expect(await env.DB.prepare('SELECT space_id,project_id,workflow_status FROM tasks WHERE id=?').bind(task).first())
   .toEqual({space_id:target,project_id:id,workflow_status:'next'});
  expect(await env.DB.prepare('SELECT label_id FROM task_labels WHERE task_id=?').bind(task).first()).toBeNull();
  expect(await env.DB.prepare('SELECT space_id,parent_id,entity_version FROM tasks WHERE id=?').bind(child).first())
   .toEqual({space_id:target,parent_id:task,entity_version:2});
  expect(await env.DB.prepare('SELECT label_id FROM task_labels WHERE task_id=?').bind(child).first()).toBeNull();
  const change=await env.DB.prepare("SELECT payload_json FROM changes WHERE entity_id=? AND json_extract(payload_json,'$.taskTrash')='restored'").bind(task).first<string>('payload_json');
  expect(JSON.parse(change!).tasks.map((t:any)=>t.id)).toEqual(expect.arrayContaining([task,child]));
 });
 it.each([false,true])('restores into an archived project only when its Space is active (Space archived: %s)',async(archived)=>{
  const suffix=archived?'closed':'open';
  const target='space.restore.archive.'+suffix,id='project.restore.archive.'+suffix,parent='task.restore.archive.parent.'+suffix,child='task.restore.archive.child.'+suffix;
  for(const m of [
   envelope('space.put',target,null,space('Archive target')),
   envelope('project.put',id,null,project('Archived destination')),
   envelope('task.createRich',parent,null,rich(parent,{projectId:id})),
   envelope('task.createRich',child,null,rich(child,{projectId:id,workflowStatus:'next'})),
  ])expect(await post(m)).toMatchObject({status:201});
  await env.DB.prepare('UPDATE tasks SET parent_id=? WHERE id=?').bind(parent,child).run();
  for(const m of [
   envelope('task.delete',child,1,{deletedAt:new Date().toISOString()}),
   envelope('project.move',id,1,{spaceId:target,name:'Archived destination',labels:[]}),
   envelope('project.put',id,2,{project:{...project('Archived destination').project,spaceId:target,status:'archived'}}),
   ...(archived?[envelope('space.put',target,1,space('Archive target',true))]:[]),
   envelope('task.restore',child,2,{}),
  ])expect(await post(m)).toMatchObject({status:201});
  expect(await env.DB.prepare('SELECT space_id,parent_id,project_id,workflow_status FROM tasks WHERE id=?').bind(child).first())
   .toEqual(archived
    ? {space_id:'space_default',parent_id:null,project_id:null,workflow_status:'inbox'}
    : {space_id:target,parent_id:parent,project_id:id,workflow_status:'next'});
 });
 it('prefers the default Inbox Space when the original Space is archived',async()=>{
  const original='space.original.archived',task='task.restore.default';
  for(const m of [
   envelope('space.put','space.aaa',null,space('Sorts first')),
   envelope('space.put',original,null,space('Original Space')),
   envelope('task.createRich',task,null,rich(task,{spaceId:original})),
   envelope('task.delete',task,1,{deletedAt:new Date().toISOString()}),
   envelope('space.put',original,1,space('Original Space',true)),
   envelope('task.restore',task,2,{}),
  ])expect(await post(m)).toMatchObject({status:201});
  expect(await env.DB.prepare('SELECT space_id FROM tasks WHERE id=?').bind(task).first()).toEqual({space_id:'space_default'});
 });
 it('restores a deleted family in one Space when its projects diverged',async()=>{
  const target='space.restore.family',projectId='project.restore.family',other='project.restore.family.other';
  const parent='task.restore.family',child='task.restore.family.child',deletedAt=new Date().toISOString();
  for(const m of [
   envelope('space.put',target,null,space('Family target')),
   envelope('project.put',projectId,null,project('Moving family project')),
   envelope('project.put',other,null,project('Unmoved family project')),
   envelope('task.createRich',parent,null,rich(parent,{projectId})),
   envelope('task.createRich',child,null,rich(child,{projectId:other,workflowStatus:'next'})),
  ])expect(await post(m)).toMatchObject({status:201});
  await env.DB.prepare('UPDATE tasks SET parent_id=? WHERE id=?').bind(parent,child).run();
  for(const m of [
   envelope('task.delete',child,1,{deletedAt}),
   envelope('task.delete',parent,1,{deletedAt}),
   envelope('project.move',projectId,1,{spaceId:target,name:'Moving family project',labels:[]}),
   envelope('task.restore',parent,2,{}),
   envelope('task.restore',child,2,{}),
  ])expect(await post(m)).toMatchObject({status:201});
  expect(await env.DB.prepare('SELECT space_id,parent_id,project_id,workflow_status FROM tasks WHERE id=?').bind(child).first())
   .toEqual({space_id:target,parent_id:parent,project_id:null,workflow_status:'inbox'});
 });
 it('uses typed claims when task IDs resemble project and label claims',async()=>{
  const target='space.move.claims',root='project.move.claims',outside='project.move.outside.claims';
  const outsideTask='project:'+root,movedTask='project:'+outside,label='label.move.claims',labelTask='label:'+label;
  for(const m of [
   envelope('space.put',target,null,space('Claims target')),
   envelope('project.put',root,null,project('Moving claims')),
   envelope('project.put',outside,null,project('Staying claims')),
   envelope('label.put',label,null,{label:{name:'Claims label',spaceId:'space_default',allowRemoval:false}}),
   envelope('task.createRich',outsideTask,null,rich(outsideTask,{projectId:outside})),
   envelope('task.createRich',movedTask,null,rich(movedTask,{projectId:root,labels:[{id:label,name:'Claims label'}]})),
   envelope('task.createRich',labelTask,null,rich(labelTask,{projectId:outside})),
  ])expect(await post(m)).toMatchObject({status:201});
  const moved=await post(envelope('project.move',root,1,{spaceId:target,name:'Moving claims',labels:[{id:label,targetId:label}]}));
  expect(moved).toMatchObject({status:201});
  for(const id of [outsideTask,labelTask])
   expect(await env.DB.prepare('SELECT space_id,project_id,entity_version FROM tasks WHERE id=?').bind(id).first())
    .toEqual({space_id:'space_default',project_id:outside,entity_version:1});
  expect(await env.DB.prepare('SELECT space_id,entity_version FROM projects WHERE id=?').bind(outside).first())
   .toEqual({space_id:'space_default',entity_version:1});
  expect(await env.DB.prepare('SELECT space_id,project_id,entity_version FROM tasks WHERE id=?').bind(movedTask).first())
   .toEqual({space_id:target,project_id:root,entity_version:2});
  const change=await env.DB.prepare('SELECT payload_json FROM changes WHERE change_seq=?').bind(moved.body.changeSeq).first<string>('payload_json');
  expect(JSON.parse(change!).projects.map((p:{id:string})=>p.id)).toEqual([root]);
  expect(JSON.parse(change!).tasks.map((t:{id:string})=>t.id)).toEqual([movedTask]);
  expect(await post(envelope('task.patch',outsideTask,1,{fields:{notes:'Still editable'}}))).toMatchObject({status:201});
  expect(await post(envelope('task.patch',labelTask,1,{fields:{notes:'Still editable'}}))).toMatchObject({status:201});
  expect(await post(envelope('project.put',outside,1,project('Staying claims')))).toMatchObject({status:201});
 });
 it('relocates unshared labels by ID and copies or merges labels with remaining links',async()=>{
  const target='space.project.labels',root='project.move.labels',task='task.move.labels',outside='task.move.outside';
  const unique={id:'label.move.unique',name:'Unique move'};
  const shared={id:'label.move.shared',name:'Shared move'};
  const merge={id:'label.move.merge',name:'Merge move'};
  const label=(l:{id:string;name:string},spaceId:string)=>envelope('label.put',l.id,null,{label:{name:l.name,spaceId,allowRemoval:false}});
  const copy='label.move.copy',existing='label.move.existing';
  for(const m of [
   envelope('space.put',target,null,space('Labels target')),envelope('project.put',root,null,project('Labels project')),
   label(unique,'space_default'),label(shared,'space_default'),label(merge,'space_default'),label({id:existing,name:merge.name},target),
   envelope('task.createRich',task,null,rich(task,{projectId:root,labels:[unique,shared,merge]})),
   envelope('task.createRich',outside,null,rich(outside,{labels:[shared]})),
  ])expect(await post(m)).toMatchObject({status:201});
  const moved=await post(envelope('project.move',root,1,{spaceId:target,name:'Labels project',labels:[
   {id:unique.id,targetId:unique.id},{id:shared.id,targetId:copy},{id:merge.id,targetId:existing},
  ]}));
  expect(moved).toMatchObject({status:201});
  const links=async(id:string)=>(await env.DB.prepare('SELECT label_id FROM task_labels WHERE task_id=? ORDER BY label_id').bind(id).all()).results.map(row=>row.label_id);
  expect(await links(task)).toEqual([copy,existing,unique.id]);
  expect(await links(outside)).toEqual([shared.id]);
  expect(await env.DB.prepare('SELECT space_id FROM labels WHERE id=?').bind(unique.id).first('space_id')).toBe(target);
  expect(await env.DB.prepare('SELECT deleted_at FROM labels WHERE id=?').bind(merge.id).first('deleted_at')).toBeTruthy();
 });
 it('moves an archived project tree, preserves task links, and gates the change feed',async()=>{
  const target='space.project.move',root='project.move.root',child='project.move.child',task='task.project.move',sub=task+'.sub';
  for(const m of [
   envelope('space.put',target,null,space('Target')),
   envelope('project.put',root,null,project('Garden')),
   envelope('project.put',child,null,{project:{...project('Plants').project,parentId:root}}),
   envelope('task.createRich',task,null,rich(task,{projectId:child,notes:'keep'})),
   envelope('task.createRich',sub,null,rich(sub)),
   envelope('task.setParent',sub,1,{parentId:task}),
   envelope('project.put',child,1,{project:{...project('Plants').project,parentId:root,status:'archived'}}),
  ])expect(await post(m)).toMatchObject({status:201});
  const m=envelope('project.move',root,1,{spaceId:target,name:'Garden',labels:[]}),raw=JSON.stringify(m);
  await expect(applyWorkspaceMutation(env.DB,parseWorkspaceMutation(raw,env.INSTANCE_ID),raw,{failBeforeReceipt:true})).rejects.toThrow();
  expect(await env.DB.prepare('SELECT space_id FROM projects WHERE id=?').bind(root).first('space_id')).toBe('space_default');
  const moved=await post(m);expect(moved).toMatchObject({status:201});
  expect(await env.DB.prepare('SELECT space_id,parent_id,status FROM projects WHERE id=?').bind(child).first()).toEqual({space_id:target,parent_id:root,status:'archived'});
  expect(await env.DB.prepare('SELECT space_id,project_id,notes FROM tasks WHERE id=?').bind(task).first()).toEqual({space_id:target,project_id:child,notes:'keep'});
  expect(await env.DB.prepare('SELECT space_id,parent_id FROM tasks WHERE id=?').bind(sub).first()).toEqual({space_id:target,parent_id:task});
  const feed='https://personal-cloud.local/sync/changes?after='+(moved.body.changeSeq-1)+'&limit=1&workspace=1&labelSpaces=1';
  expect((await exports.default.fetch(feed)).status).toBe(409);
  const updated=await exports.default.fetch(feed+'&projectMove=1');expect(updated.status).toBe(200);
  const data=await updated.json() as any;expect(data.changes[0].payload.tasks).toHaveLength(2);
 });
 it('ignores a child left in the old space by a legacy task move',async()=>{
  const source='space.move.cross.source',target='space.move.cross.target',root='project.move.cross',parent='task.move.cross.parent',child='task.move.cross.child';
  for(const m of [
   envelope('space.put',source,null,space('Cross source')),
   envelope('space.put',target,null,space('Cross target')),
   envelope('project.put',root,null,{project:{...project('Cross tree').project,spaceId:source}}),
   envelope('task.createRich',parent,null,rich(parent)),
   envelope('task.createRich',child,null,rich(child)),
   envelope('task.setParent',child,1,{parentId:parent}),
   envelope('task.move',parent,1,{space:{id:source,name:'Cross source'}}),
   envelope('task.setProject',parent,2,{project:{id:root,name:'Cross tree'}}),
  ])expect(await post(m)).toMatchObject({status:201});
  expect(await post(envelope('project.move',root,1,{spaceId:target,name:'Cross tree',labels:[]}))).toMatchObject({status:201});
  expect(await env.DB.prepare('SELECT space_id,project_id FROM tasks WHERE id=?').bind(parent).first())
   .toEqual({space_id:target,project_id:root});
  expect(await env.DB.prepare('SELECT space_id,parent_id,entity_version FROM tasks WHERE id=?').bind(child).first())
   .toEqual({space_id:'space_default',parent_id:parent,entity_version:2});
 });
 it('moves a project task as a root when its parent has been deleted',async()=>{
  const target='space.move.orphan',root='project.move.orphan',parent='task.move.orphan.parent',child='task.move.orphan.child';
  for(const m of [
   envelope('space.put',target,null,space('Orphan target')),
   envelope('project.put',root,null,project('Orphan project')),
   envelope('task.createRich',parent,null,rich(parent)),
   envelope('task.createRich',child,null,rich(child,{projectId:root})),
   envelope('task.setParent',child,1,{parentId:parent}),
   envelope('task.delete',parent,1,{deletedAt:at}),
  ])expect(await post(m)).toMatchObject({status:201});
  expect(await env.DB.prepare('SELECT parent_id FROM tasks WHERE id=?').bind(child).first('parent_id')).toBe(parent);
  expect(await post(envelope('project.move',root,1,{spaceId:target,name:'Orphan project',labels:[]}))).toMatchObject({status:201});
  expect(await env.DB.prepare('SELECT space_id,project_id,parent_id FROM tasks WHERE id=?').bind(child).first())
   .toEqual({space_id:target,project_id:root,parent_id:null});
 });
 it('rejects a project move rather than moving an unrelated ancestor or detaching its subtask',async()=>{
  const target='space.move.tree',root='project.move.tree',outside='project.move.parent',parent='task.move.parent',child='task.move.child',sibling='task.move.sibling';
  for(const m of [
   envelope('space.put',target,null,space('Tree target')),
   envelope('project.put',root,null,project('Trees')),
   envelope('project.put',outside,null,project('Unrelated project')),
   envelope('task.createRich',parent,null,rich(parent,{projectId:outside,title:'Parent'})),
   envelope('task.createRich',child,null,rich(child,{projectId:root,title:'Child'})),
   envelope('task.createRich',sibling,null,rich(sibling)),
   envelope('task.setParent',child,1,{parentId:parent}),
   envelope('task.setParent',sibling,1,{parentId:parent}),
  ])expect(await post(m)).toMatchObject({status:201});
  expect(await post(envelope('project.move',root,1,{spaceId:target,name:'Trees',labels:[]}))).toMatchObject({status:409,body:{error:{
   code:'version_conflict',retryable:false,message:"'Child' is a subtask of 'Parent', which isn't in this project. Move or detach it first.",
  }}});
  for(const [id,parentId,projectId] of [[parent,null,outside],[child,parent,root],[sibling,parent,null]])
   expect(await env.DB.prepare('SELECT space_id,parent_id,project_id FROM tasks WHERE id=?').bind(id).first())
    .toEqual({space_id:'space_default',parent_id:parentId,project_id:projectId});
 });
});

it('patches a parent and refuses cycles, cross-space parents and provider-linked tasks',async()=>{
 const parent='task.parent.root',child='task.parent.child',other='task.parent.other',linked='task.parent.linked',target='space.parent.other';
 await post(envelope('space.put',target,null,space('Parent space')));
 for(const [id,fields] of [[parent,{}],[child,{}],[other,{spaceId:target}]] as const)
  expect((await post(envelope('task.createRich',id,null,rich(id,fields)))).status).toBe(201);
 const device='device.parent.bridge';let sequence=1;
 await env.DB.prepare("INSERT INTO devices(device_id,display_name,kind,can_sync,can_bridge_provider,created_at) VALUES(?1,'Synthetic bridge','desktop',1,1,?2)").bind(device,at).run();
 expect((await post(envelope('task.createRich',linked,null,{...rich(linked),source:{...source,integrationKind:'microsoft_todo',externalIdHash:'e'.repeat(64)}},device,sequence))).status).toBe(201);
 const move=(id:string,version:number,parentId:string|null)=>post(envelope('task.patch',id,version,{fields:{},parentId}));
 const parentOf=(id:string)=>env.DB.prepare('SELECT parent_id,entity_version FROM tasks WHERE id=?1').bind(id).first();
 expect((await move(child,1,parent)).status).toBe(201);
 expect(await parentOf(child)).toEqual({parent_id:parent,entity_version:2});
 expect((await move(parent,1,child)).body.error.code).toBe('version_conflict');
 expect((await move(child,2,other)).body.error.code).toBe('version_conflict');
 expect((await move(linked,1,parent)).body.error.code).toBe('invalid_request');
 expect(await parentOf(parent)).toEqual({parent_id:null,entity_version:1});
 expect(await parentOf(child)).toEqual({parent_id:parent,entity_version:2});
 expect((await move(child,2,null)).status).toBe(201);
 expect(await parentOf(child)).toEqual({parent_id:null,entity_version:3});
});

it('refuses deleted and out-of-space labels and a label bound below the stored count',async()=>{
 const task='task.label.bound',target='space.label.bound',scoped='label.bound.scoped',gone='label.bound.gone';
 const labels=[{id:'label.bound.one',name:'Bound one'},{id:'label.bound.two',name:'Bound two'}];
 await post(envelope('space.put',target,null,space('Label bound space')));
 expect((await post(envelope('label.put',scoped,null,{label:{name:'Bound scoped',spaceId:target,allowRemoval:false}}))).status).toBe(201);
 expect((await post(envelope('task.createRich',task,null,rich(task,{labels})))).status).toBe(201);
 await env.DB.prepare("INSERT INTO labels(id,name,deleted_at) VALUES(?1,'Bound gone',?2)").bind(gone,at).run();
 const patch=(payload:any)=>post(envelope('task.patch',task,1,{fields:{},...payload}));
 for(const labelIds of [[gone],[scoped],['label.bound.missing']])
  expect((await patch({labelIds,priorLabelBound:2})).body.error.code).toBe('version_conflict');
 for(const payload of [{labelIds:[]},{labelIds:[],priorLabelBound:129},{labelIds:[],priorLabelBound:-1},{labelIds:[],priorLabelBound:'2'},{fields:{priority:1},priorLabelBound:2}])
  expect((await patch(payload)).body.error.code).toBe('invalid_request');
 expect((await patch({labelIds:[],priorLabelBound:1})).body.error.code).toBe('version_conflict');
 expect(await env.DB.prepare('SELECT count(*) AS count FROM task_labels WHERE task_id=?1').bind(task).first()).toEqual({count:2});
 // A link to a deleted label is neither counted against the bound nor removed.
 await env.DB.prepare('UPDATE labels SET deleted_at=?2 WHERE id=?1').bind(labels[0].id,at).run();
 expect((await patch({labelIds:[],priorLabelBound:1})).status).toBe(201);
 expect((await env.DB.prepare('SELECT label_id FROM task_labels WHERE task_id=?1').bind(task).all()).results).toEqual([{label_id:labels[0].id}]);
});

it('accepts a null-base repeat of an existing label without changing it and refuses a different definition',async()=>{
 const id='label.repeat',name='Repeated label';
 const put=(value:any,entity=id)=>post(envelope('label.put',entity,null,{label:{name,spaceId:null,allowRemoval:false,...value}}));
 expect((await put({})).status).toBe(201);
 await env.DB.prepare('UPDATE labels SET entity_version=3 WHERE id=?1').bind(id).run();
 const again=await put({});
 expect(again).toMatchObject({status:201,body:{outcome:'accepted',entityVersion:1}});
 expect(await env.DB.prepare('SELECT name,space_id,entity_version FROM labels WHERE id=?1').bind(id).first()).toEqual({name,space_id:null,entity_version:3});
 const change=await env.DB.prepare('SELECT payload_json FROM changes WHERE change_seq=?1').bind(again.body.changeSeq).first<string>('payload_json');
 expect(JSON.parse(change!).labels).toEqual([{id,name,spaceId:null,entityVersion:3,deletedAt:null}]);
 expect((await put({name:'Other name'})).body.error.code).toBe('version_conflict');
 expect((await put({spaceId:'space_default'})).body.error.code).toBe('version_conflict');
});
