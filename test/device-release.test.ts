import {env} from 'cloudflare:workers';
import {beforeAll,expect,it} from 'vitest';
import worker,{type Env} from '../src/index.ts';
import {hash} from '../src/auth.ts';
import {compact} from '../src/bootstrap.ts';
import {applyMutation} from '../src/mutation-apply.ts';
import {parseTaskMutation} from '../src/protocol.ts';

const at='2026-10-15T00:00:00.000Z',origin='https://personal-cloud.local',soon=()=>new Date(Date.now()+600000).toISOString();
const session='synthetic-release-session',csrf='synthetic-release-csrf';
const owner={cookie:`__Host-openza_session=${session}`,origin,'x-openza-csrf':csrf};
let number=0;
const sequences=new Map<string,number>();
const nextSequence=(device:string)=>{const value=(sequences.get(device)??0)+1;sequences.set(device,value);return value;};
const source=(id:number)=>({integrationKind:'todoist',externalIdHash:id.toString(16).padStart(64,'0'),sourceUrl:null,title:'Synthetic source',description:'Synthetic private text',projectName:null,priority:2,plannedOn:null,plannedAt:null,deadlineOn:null,deadlineAt:null,recurrenceRule:null,refreshedAt:at});
function mutation(operation:string,id:string,device:string,payload:any,base:number|null=null){return{protocolVersion:1,product:'tasks',instanceId:env.INSTANCE_ID,deviceId:device,mutationId:`mutation.release.${++number}`,deviceSequence:nextSequence(device),operation,entityId:id,baseEntityVersion:base,clientCreatedAt:at,payload};}
const apply=(m:any,db=env.DB)=>{const raw=JSON.stringify(m);return applyMutation(db,parseTaskMutation(raw,env.INSTANCE_ID),raw);};
const refused=async(m:any,code:string,db=env.DB)=>{await expect(apply(m,db)).rejects.toMatchObject({code});sequences.set(m.deviceId,m.deviceSequence-1);expect(await one('SELECT mutation_id FROM mutation_receipts WHERE mutation_id=?1',m.mutationId)).toBeNull();};
const one=(sql:string,...values:unknown[])=>env.DB.prepare(sql).bind(...values).first<any>();
const all=async(sql:string,...values:unknown[])=>(await env.DB.prepare(sql).bind(...values).all<any>()).results;
const scope=(device:string)=>mutation('provider.scope.put',`scope.${device}`,device,{scope:{name:'Synthetic',integrationKind:'todoist',available:true,labelNames:['Label'],projectChoices:[]}});
const item=(device:string,id:number)=>mutation('provider.catalog.put',`catalog.${device}.${id}`,device,{item:{scopeId:`scope.${device}`,source:source(id),isSkipped:false,available:true,adoptedTaskId:null,labelNames:['Label'],projectChoices:[]}});
const intent=(id:string,device:string,action:string,fields:any)=>mutation('provider.intent.request',id,'web.release.owner',{intent:{bridgeDeviceId:device,action,catalogId:null,spaceId:null,route:null,...fields}});
const adopt=(id:string,device:string,entry:number)=>intent(id,device,'adopt',{catalogId:`catalog.${device}.${entry}`,spaceId:'space_default'});
const route=(device:string)=>({id:`route.${device}`,scopeId:`scope.${device}`,label:'Label',spaceId:'space_default',moveToProjectId:null});
const task=(id:string,device:string,entry:number)=>mutation('task.createRich',id,device,{task:{id,spaceId:'space_default',title:'Synthetic',workflowStatus:'inbox',priority:3,createdAt:at,notes:null,plannedOn:null,plannedAt:null,deadlineOn:null,deadlineAt:null,scheduledStart:null,scheduledEnd:null,durationMinutes:null,recurrenceRule:null,projectId:null,labels:[]},source:source(entry)});
async function bridge(device:string){
 await env.DB.batch([env.DB.prepare("INSERT INTO devices(device_id,display_name,kind,can_sync,can_bridge_provider,created_at) VALUES(?1,'Synthetic','desktop',1,1,?2)").bind(device,at),
  env.DB.prepare('INSERT INTO device_access_tokens(token_hash,device_id,created_at,expires_at) VALUES(?1,?2,?3,?4)').bind(await hash(`access-${device}`),device,at,soon())]);
 await apply(scope(device));
}
const fetchReal=(path:string,init:RequestInit={},db=env.DB)=>worker.fetch(new Request(origin+path,init),{...env,DB:db,TEST_MODE:undefined} as unknown as Env);
const post=(device:string,body:unknown,headers:HeadersInit=owner,db=env.DB)=>fetchReal(`/auth/devices/${device}/revoke`,{method:'POST',headers,body:typeof body==='string'?body:JSON.stringify(body)},db);
const release=async(device:string,db=env.DB)=>{const response=await post(device,{release:true},owner,db);expect(response.status).toBe(200);return await response.json() as any;};
const intake=async()=>await(await fetchReal('/v1/provider/catalog',{headers:owner})).json() as any;
const held=(records:any[],device:string)=>records.filter(record=>record.bridgeDeviceId===device);
const everything=async(device:string)=>({device:await one('SELECT * FROM devices WHERE device_id=?1',device),scopes:await all('SELECT * FROM provider_scopes WHERE bridge_device_id=?1',device),catalog:await all('SELECT * FROM provider_catalog WHERE bridge_device_id=?1 ORDER BY id',device),intents:await all('SELECT * FROM provider_intents WHERE bridge_device_id=?1 ORDER BY id',device),routes:await all('SELECT * FROM provider_routes WHERE bridge_device_id=?1',device)});
/** Runs `before` once, just before the first batch that this handle commits. */
const interrupt=(before:()=>Promise<unknown>)=>{let done=false;return new Proxy(env.DB,{get(target,key){if(key==='batch')return async(statements:D1PreparedStatement[])=>{if(!done){done=true;await before();}return target.batch(statements);};const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;}});};

beforeAll(async()=>{await env.DB.batch([
 env.DB.prepare("INSERT INTO owner_credentials(credential_id,display_name,public_key_jwk,created_at) VALUES('release-owner','Synthetic','{}',?1)").bind(at),
 env.DB.prepare("INSERT INTO web_sessions(session_hash,credential_id,csrf_hash,created_at,rotated_at,expires_at,absolute_expires_at) VALUES(?1,'release-owner',?2,?3,?3,?4,?4)").bind(await hash(session),await hash(csrf),at,soon())]);});

it('releases intake, routes and requests of a revoked computer so another can publish the same items',async()=>{
 const a='device.release.a',b='device.release.b';await bridge(a);await bridge(b);
 for(const id of [1,2,3,4])await apply(item(a,id));
 await apply(intent('intent.release.route',a,'route.put',{route:route(a)}));
 await apply(mutation('provider.intent.start','intent.release.route',a,{},1));
 await apply(mutation('provider.intent.resolve','intent.release.route',a,{state:'confirmed',adoptedTaskId:null,errorCode:null},2));
 await apply(adopt('intent.release.pending',a,1));
 await apply(adopt('intent.release.started',a,2));await apply(mutation('provider.intent.start','intent.release.started',a,{},1));
 await apply(intent('intent.release.uncertain',a,'skip',{catalogId:`catalog.${a}.3`}));await apply(mutation('provider.intent.start','intent.release.uncertain',a,{},1));
 await apply(mutation('provider.intent.resolve','intent.release.uncertain',a,{state:'uncertain',adoptedTaskId:null,errorCode:'delivery_uncertain'},2));
 await refused(item(b,1),'source_identity_conflict');

 expect(await release(a)).toEqual({protocolVersion:1,outcome:'revoked',deviceId:a,release:{complete:true,intentsCancelled:3,routesReleased:1,scopesReleased:1,catalogReleased:4}});
 const web=await intake();for(const kind of ['scopes','catalog','routes'])expect(held(web[kind],a)).toEqual([]);
 expect(web.intents.filter((i:any)=>i.id.startsWith('intent.release.'))).toEqual([]);
 for(const id of ['pending','started','uncertain'])expect(await one('SELECT state,error_code FROM provider_intents WHERE id=?1',`intent.release.${id}`)).toEqual({state:'rejected',error_code:'device_revoked'});
 for(const id of [1,2,3,4])await expect(apply(item(b,id))).resolves.toMatchObject({outcome:'accepted'});
 await expect(apply(adopt('intent.release.taken',b,1))).resolves.toMatchObject({outcome:'accepted'});
 expect(held((await intake()).catalog,b)).toHaveLength(4);
});

it('tells already paired desktops in one valid change that the old computer no longer holds the items',async()=>{
 const a='device.feed.a';await bridge(a);await apply(item(a,10));await apply(item(a,11));await apply(adopt('intent.feed',a,10));
 const before=(await one('SELECT next_change_seq AS n FROM cloud_state')).n;await release(a);
 const rows=await all('SELECT * FROM changes WHERE change_seq>?1',before);expect(rows).toHaveLength(1);
 expect((await one('SELECT next_change_seq AS n FROM cloud_state')).n).toBe(before+1);
 expect(rows[0]).toMatchObject({change_seq:before+1,operation:'workspace.changed',entity_kind:'workspace',entity_version:1});
 const payload=JSON.parse(rows[0].payload_json);
 expect(Object.keys(payload).sort()).toEqual(['catalog','intents','projects','routes','scopes','spaces','tasks']);
 expect(payload.tasks).toEqual([]);expect(payload.intents).toMatchObject([{id:'intent.feed',state:'rejected',errorCode:'device_revoked',entityVersion:2}]);
 expect(payload.scopes).toMatchObject([{id:`scope.${a}`,available:false,entityVersion:2}]);
 expect(payload.catalog).toHaveLength(2);
 const hashes=payload.catalog.map((c:any)=>c.source.externalIdHash);expect(new Set(hashes).size).toBe(2);
 for(const record of payload.catalog){
  expect(Object.keys(record).sort()).toEqual(['adoptedTaskId','available','bridgeDeviceId','createdAt','entityVersion','id','isSkipped','labelNames','projectChoices','scopeId','source','updatedAt']);
  expect(Object.keys(record.source).sort()).toEqual(Object.keys(source(10)).sort());
  expect(record).toMatchObject({available:false,adoptedTaskId:null,entityVersion:2,labelNames:[]});
  expect(record.source.externalIdHash).toMatch(/^[0-9a-f]{64}$/);expect([source(10).externalIdHash,source(11).externalIdHash]).not.toContain(record.source.externalIdHash);
 }
 expect(rows[0].payload_json).not.toContain('Synthetic private text');
});

it('keeps adopted tasks, their owner and Todoist commands, and still prevents a second adoption',async()=>{
 const a='device.adopted.a',b='device.adopted.b';await bridge(a);await bridge(b);
 // The second item stops between task creation and confirmation, so its catalog row has no task link yet.
 for(const id of [20,21,22])await apply(item(a,id));
 await apply(adopt('intent.adopted',a,20));await apply(mutation('provider.intent.start','intent.adopted',a,{},1));await apply(task('task.adopted',a,20));
 await apply(mutation('provider.intent.resolve','intent.adopted',a,{state:'confirmed',adoptedTaskId:'task.adopted',errorCode:null},2));
 await apply(task('task.half',a,21));await apply(mutation('task.complete','task.adopted',a,{completedAt:at},1));
 const read=async()=>[await all("SELECT * FROM tasks WHERE id IN('task.adopted','task.half') ORDER BY id"),await all("SELECT * FROM source_descriptors WHERE task_id IN('task.adopted','task.half') ORDER BY task_id"),await all("SELECT * FROM external_commands WHERE task_id='task.adopted'")];
 const before=await read();expect(before[0]).toHaveLength(2);
 expect((await release(a)).release).toMatchObject({complete:true,catalogReleased:1});
 expect(await read()).toEqual(before);
 for(const id of [20,21])await refused(item(b,id),'source_identity_conflict');
 await refused(task('task.duplicate',b,20),'source_identity_conflict');
 await expect(apply(item(b,22))).resolves.toMatchObject({outcome:'accepted'});
 await apply(mutation('task.delete','task.half',b,{deletedAt:at},1));
 expect((await release(a)).release).toMatchObject({complete:true,catalogReleased:1});
 await expect(apply(item(b,21))).resolves.toMatchObject({outcome:'accepted'});
});

it('is repeatable, finishes in bounded steps and never touches a live computer',async()=>{
 const a='device.repeat.a',live='device.repeat.live';await bridge(a);await bridge(live);await apply(item(a,30));await apply(item(live,31));await apply(adopt('intent.live',live,31));
 const now=new Date().toISOString();
 await env.DB.prepare(`WITH RECURSIVE n(v) AS (SELECT 1000 UNION ALL SELECT v+1 FROM n WHERE v<1519) INSERT INTO provider_catalog
  SELECT 'catalog.bulk.'||v,?1,'scope.'||?1,'todoist',printf('%064x',v),json_set((SELECT item_json FROM provider_catalog WHERE id=?2),'$.source.externalIdHash',printf('%064x',v)),1,?3,?3,?3 FROM n`).bind(a,`catalog.${a}.30`,now).run();
 const untouched=await everything(live);
 const first=await release(a);expect(first).toMatchObject({outcome:'revoked',release:{complete:false,catalogReleased:500}});
 const second=await release(a);expect(second).toMatchObject({outcome:'already_revoked',release:{complete:true,catalogReleased:21}});
 const settled=await everything(a),seq=await one('SELECT next_change_seq AS n FROM cloud_state');
 expect(await release(a)).toMatchObject({outcome:'already_revoked',release:{complete:true,intentsCancelled:0,routesReleased:0,scopesReleased:0,catalogReleased:0}});
 expect(await everything(a)).toEqual(settled);expect(await one('SELECT next_change_seq AS n FROM cloud_state')).toEqual(seq);
 expect(await everything(live)).toEqual(untouched);
});

it('leaves everything unchanged when the transaction fails, and both parallel releases are safe',async()=>{
 const a='device.atomic.a';await bridge(a);await apply(item(a,40));await apply(adopt('intent.atomic',a,40));const before=await everything(a);
 const failing=new Proxy(env.DB,{get(target,key){if(key==='batch')return(s:D1PreparedStatement[])=>target.batch([...s,target.prepare('INSERT INTO cloud_state(singleton,next_change_seq) VALUES(1,0)')]);const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;}});
 expect((await post(a,{release:true},owner,failing)).status).toBe(500);expect(await everything(a)).toEqual(before);
 const seq=(await one('SELECT next_change_seq AS n FROM cloud_state')).n,results=await Promise.all([release(a),release(a)]);
 expect(results.map(r=>r.release.catalogReleased).sort()).toEqual([0,1]);expect((await one('SELECT next_change_seq AS n FROM cloud_state')).n).toBe(seq+1);
});

it('keeps plain revoke unchanged, hides that computer, and lists what can still be released',async()=>{
 const a='device.plain.a';await bridge(a);await apply(item(a,50));await apply(adopt('intent.plain',a,50));
 expect(await(await post(a,{})).json()).toEqual({protocolVersion:1,outcome:'revoked',deviceId:a});
 expect(await all('SELECT id FROM provider_catalog WHERE bridge_device_id=?1',a)).toHaveLength(1);
 expect(await one("SELECT state FROM provider_intents WHERE id='intent.plain'")).toEqual({state:'pending_desktop'});
 const web=await intake();expect(held([...web.scopes,...web.catalog,...web.routes],a)).toEqual([]);expect(web.intents.some((i:any)=>i.id==='intent.plain')).toBe(false);
 const listed=async()=>((await(await fetchReal('/auth/devices',{headers:owner})).json()) as any).devices.find((d:any)=>d.deviceId===a);
 expect(await listed()).toMatchObject({releasable:1});await release(a);expect(await listed()).toMatchObject({releasable:0});
});

it('accepts release only from the owner with an exact body',async()=>{
 const a='device.body.a';await bridge(a);
 for(const body of [{release:false},{release:'true'},{release:true,extra:1},{other:true},'[]','{"release":true,"release":true}'])expect((await post(a,body)).status).toBe(400);
 expect((await post(a,{release:true},{...owner,'x-openza-csrf':'wrong'})).status).toBe(403);
 expect((await post(a,{release:true},{authorization:`Bearer access-${a}`})).status).toBe(401);
 expect((await fetchReal('/auth/device/revoke',{method:'POST',headers:{authorization:`Bearer access-${a}`},body:'{"release":true}'})).status).not.toBe(200);
 expect((await post('device.missing',{release:true})).status).toBe(404);
 expect((await one('SELECT revoked_at FROM devices WHERE device_id=?1',a)).revoked_at).toBeNull();
});

for(const body of [{},{release:true}])for(const operation of ['catalog','scope','start','resolve','task','plain'])it(`refuses a ${operation} request already in flight when its computer is revoked (${JSON.stringify(body)})`,async()=>{
 const a=`device.race.${operation}.${Object.keys(body).length}`,entry=60+number;await bridge(a);await apply(item(a,entry));await apply(adopt(`intent.${a}`,a,entry));
 if(operation==='resolve')await apply(mutation('provider.intent.start',`intent.${a}`,a,{},1));
 const late=operation==='catalog'?item(a,entry+5000):operation==='scope'?{...scope(a),entityId:`scope.late.${a}`}
  :operation==='start'?mutation('provider.intent.start',`intent.${a}`,a,{},1):operation==='resolve'?mutation('provider.intent.resolve',`intent.${a}`,a,{state:'rejected',adoptedTaskId:null,errorCode:'unsupported'},2)
  :operation==='task'?task(`task.${a}`,a,entry):mutation('space.put',`space.${a}`,a,{space:{name:'Late',color:null,icon:null,sortOrder:0,isArchived:false,createdAt:at}});
 let settled:any;const db=interrupt(async()=>{expect((await post(a,body)).status).toBe(200);settled=await everything(a);});
 await refused(late,'unauthorized',db);
 expect(await everything(a)).toEqual(settled);expect(await one('SELECT id FROM tasks WHERE id=?1',`task.${a}`)).toBeNull();
 expect((await one('SELECT last_sequence AS n FROM device_sequences WHERE device_id=?1',a)).n).toBe(late.deviceSequence-1);
 await refused({...late,mutationId:`${late.mutationId}.again`},'unauthorized');
});

it('answers an in-flight request over HTTP with 401 and returns the original receipt for an accepted one',async()=>{
 const a='device.http.a';await bridge(a);const accepted=item(a,7000);await apply(accepted);const late=item(a,7001),headers={authorization:`Bearer access-${a}`};
 const response=await fetchReal('/v1/tasks/mutations',{method:'POST',headers,body:JSON.stringify(late)},interrupt(()=>release(a)));
 expect(response.status).toBe(401);expect(await one('SELECT id FROM provider_catalog WHERE id=?1',late.entityId)).toBeNull();
 await expect(apply(accepted)).resolves.toMatchObject({outcome:'duplicate'});expect(await one('SELECT id FROM provider_catalog WHERE id=?1',accepted.entityId)).toBeNull();
});

it('never leaves a pending request behind when the owner asks while the computer is released',async()=>{
 const a='device.request.a',b='device.request.b';for(const [index,device] of [a,b].entries()){await bridge(device);await apply(item(device,8000+index));}
 await expect(apply(adopt('intent.request.late',a,8000),interrupt(()=>release(a)))).rejects.toMatchObject({code:'version_conflict'});sequences.set('web.release.owner',sequences.get('web.release.owner')!-1);
 await release(b,interrupt(()=>apply(adopt('intent.request.early',b,8001))));
 expect(await all("SELECT id,state FROM provider_intents WHERE id LIKE 'intent.request.%'")).toEqual([{id:'intent.request.early',state:'rejected'}]);
});

it('gives an item to exactly one computer when a takeover meets the release',async()=>{
 const a='device.takeover.a',b='device.takeover.b',c='device.takeover.c';await bridge(a);await bridge(b);await bridge(c);await apply(item(a,9000));
 await refused(item(b,9000),'source_identity_conflict');await release(a);
 const contenders=[item(b,9000),item(c,9000)],outcomes=await Promise.allSettled(contenders.map(m=>apply(m)));
 expect(outcomes.filter(o=>o.status==='fulfilled')).toHaveLength(1);
 const rows=await all('SELECT bridge_device_id AS d FROM provider_catalog WHERE external_id_hash=?1',source(9000).externalIdHash);expect(rows).toHaveLength(1);
 await release(a);expect(await all('SELECT bridge_device_id AS d FROM provider_catalog WHERE external_id_hash=?1',source(9000).externalIdHash)).toEqual(rows);
});

const bearer=(device:string)=>({authorization:`Bearer access-${device}`});
/** Runs `before` once, after access was checked and just before the statement matching `sql` executes. */
const interruptRun=(sql:RegExp,before:()=>Promise<unknown>)=>{let done=false;const wrap=(statement:D1PreparedStatement):D1PreparedStatement=>new Proxy(statement,{get(target,key){const value=Reflect.get(target,key) as any;if(key==='bind')return(...values:unknown[])=>wrap(value.apply(target,values));if(key==='run')return async()=>{if(!done){done=true;await before();}return value.call(target);};return typeof value==='function'?value.bind(target):value;}});
 return new Proxy(env.DB,{get(target,key){if(key==='prepare')return(text:string)=>sql.test(text)?wrap(target.prepare(text)):target.prepare(text);const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;}});};
const statusRoutes={
 checkpoint:{path:'/sync/checkpoints',table:'device_checkpoints',sql:/INTO device_checkpoints/,body:(device:string,n:number)=>({protocolVersion:1,product:'tasks',instanceId:env.INSTANCE_ID,deviceId:device,checkpoint:n})},
 initial:{path:'/sync/initial-status',table:'initial_sync_status',sql:/INTO initial_sync_status/,body:(_:string,n:number)=>({protocolVersion:1,reportSequence:n,state:'uploading',acknowledged:n,total:9})},
 catchup:{path:'/sync/catchup-status',table:'sync_catchup_status',sql:/INTO sync_catchup_status/,body:(_:string,n:number)=>({protocolVersion:1,reportSequence:n,state:'catching_up',pending:n})},
};
for(const [name,status] of Object.entries(statusRoutes))for(const known of [false,true])it(`refuses a ${name} report in flight during a revoke (${known?'existing':'first'} report)`,async()=>{
 const a=`device.status.${name}.${known}`;await bridge(a);const send=(n:number,db=env.DB)=>fetchReal(status.path,{method:'POST',headers:bearer(a),body:JSON.stringify(status.body(a,n))},db);
 const rows=()=>all(`SELECT * FROM ${status.table} WHERE device_id=?1`,a);
 if(known){
  // A paired device keeps its answers for new, repeated and older reports.
  expect((await send(2)).status).toBe(200);const stored=await rows();
  for(const n of [2,1]){const repeated=await send(n);expect(repeated.status).toBe(200);expect(await repeated.json()).toMatchObject(name==='checkpoint'?{acknowledgedCheckpoint:2}:{accepted:false});}
  expect(await rows()).toEqual(stored);
 }
 const before=await rows();expect(before).toHaveLength(known?1:0);
 const response=await send(3,interruptRun(status.sql,()=>release(a)));
 expect(response.status).toBe(401);expect(await response.json()).toMatchObject({error:{code:'unauthorized'}});expect(await rows()).toEqual(before);
});

it('reads a release back through the plain and paged change feed, and a baseline between two steps matches it',async()=>{
 const a='device.readback.a',b='device.readback.b';await bridge(a);await bridge(b);await apply(item(a,10000));
 await env.DB.prepare(`WITH RECURSIVE n(v) AS (SELECT 10001 UNION ALL SELECT v+1 FROM n WHERE v<10510) INSERT INTO provider_catalog
  SELECT 'catalog.readback.'||v,?1,'scope.'||?1,'todoist',printf('%064x',v),json_set((SELECT item_json FROM provider_catalog WHERE id=?2),'$.source.externalIdHash',printf('%064x',v)),1,?3,?3,?3 FROM n`).bind(a,`catalog.${a}.10000`,at).run();
 const get=async(path:string)=>{const response=await fetchReal(path,{headers:bearer(b)});expect(response.status).toBe(200);return await response.json() as any;};
 const baseline=async()=>{const records:any[]=[];let checkpoint=0,cursor:string|null=null;do{const page:any=await get(`/sync/bootstrap?workspace=1&paged=1&labelSpaces=1${cursor?`&cursor=${encodeURIComponent(cursor)}`:''}`);records.push(...page.snapshot.catalog);checkpoint=page.checkpoint;cursor=page.nextCursor;}while(cursor);return{checkpoint,records:held(records,a)};};
 const start=await baseline();expect(start.records).toHaveLength(511);
 const replica=new Map(start.records.map(r=>[r.id,r]));
 const follow=async(after:number,paged:boolean)=>{const page=await get(`/sync/changes?after=${after}&limit=50&workspace=1&labelSpaces=1${paged?'&paged=1':''}`);if(paged)expect(page.hasMore).toBe(false);expect(page.changes).toHaveLength(1);return page;};
 expect((await release(a)).release.complete).toBe(false);const plain=await follow(start.checkpoint,false),paged=await follow(start.checkpoint,true);
 expect(paged.changes).toEqual(plain.changes);expect(plain.changes[0]).toMatchObject({operation:'workspace.changed',entityKind:'workspace'});
 for(const record of plain.changes[0].payload.catalog){expect(record.entityVersion).toBeGreaterThan(replica.get(record.id).entityVersion);replica.set(record.id,record);}
 const middle=await baseline();expect(middle.checkpoint).toBe(plain.nextCheckpoint);expect(middle.records).toHaveLength(11);
 // A desktop that joined between the steps and one that followed the feed agree on what is still held.
 const real=(records:Iterable<any>)=>[...records].filter(r=>r.available).map(r=>r.source.externalIdHash).sort();expect(real(replica.values())).toEqual(real(middle.records));
 expect((await release(a)).release).toMatchObject({complete:true,catalogReleased:11});
 const last=await follow(middle.checkpoint,true);expect(last.changes[0].payload.catalog.map((r:any)=>r.id).sort()).toEqual(middle.records.map(r=>r.id).sort());
 expect((await baseline()).records).toEqual([]);
});

it('keeps one full step with maximum-length fields below the change-size limit',async()=>{
 const pad=(prefix:string,length=128)=>prefix.padEnd(length,'x'),wide='\u6f22'.repeat(512),a=pad('device.full.'),kind=pad('kind',64);
 await env.DB.prepare("INSERT INTO devices(device_id,display_name,kind,can_sync,can_bridge_provider,created_at) VALUES(?1,'Synthetic','desktop',1,1,?2)").bind(a,at).run();
 const labels=Array.from({length:32},(_,i)=>wide.slice(2)+String(i).padStart(2,'0')),projects=labels.map((name,i)=>({id:pad(`choice.${i}.`),name}));
 const scopes=JSON.stringify({name:wide,integrationKind:kind,available:true,labelNames:labels,projectChoices:projects});
 const routeValue={id:pad('route'),scopeId:pad('scope'),label:wide,spaceId:pad('space'),moveToProjectId:pad('move')};
 const series='WITH RECURSIVE n(v) AS (SELECT 1000 UNION ALL SELECT v+1 FROM n WHERE v<?1) ',id=(prefix:string)=>`'${prefix}'||v||'${'x'.repeat(124-prefix.length)}'`;
 await env.DB.batch([
  env.DB.prepare(`${series}INSERT INTO provider_scopes SELECT ${id('full.scope.')},?2,?3,1,?4,1,?5,?5 FROM n`).bind(1004,a,kind,scopes,at),
  env.DB.prepare(`${series}INSERT INTO provider_catalog SELECT ${id('full.item.')},?2,(SELECT min(id) FROM provider_scopes WHERE bridge_device_id=?2),?3,printf('%064x',v+90000),?4,1,?5,?5,?5 FROM n`).bind(1499,a,kind,JSON.stringify({scopeId:null,source:{...source(1),description:wide},isSkipped:true,available:true,adoptedTaskId:null,labelNames:labels.slice(0,2),projectChoices:[]}),at),
  env.DB.prepare(`${series}INSERT INTO provider_routes SELECT ${id('full.route.')},?2,?3,1,?4,?4,NULL FROM n`).bind(1099,a,JSON.stringify(routeValue),at),
  env.DB.prepare(`${series}INSERT INTO provider_intents SELECT ${id('full.intent.')},?2,'full.'||v,'route.put',?3,'pending_desktop',NULL,NULL,1,?4,?4 FROM n`).bind(1099,a,JSON.stringify({bridgeDeviceId:a,action:'route.put',catalogId:null,spaceId:null,route:routeValue}),at),
 ]);
 expect((await release(a)).release).toEqual({complete:true,intentsCancelled:100,routesReleased:100,scopesReleased:5,catalogReleased:500});
 const row=await one("SELECT change_seq AS seq,length(CAST(payload_json AS BLOB)) AS bytes FROM changes ORDER BY change_seq DESC LIMIT 1");
 expect(row.bytes).toBeGreaterThan(1_000_000);expect(row.bytes).toBeLessThan(1_900_000);
 const reader='device.full.reader';await bridge(reader);const response=await fetchReal(`/sync/changes?after=${row.seq-1}&limit=1&workspace=1&labelSpaces=1`,{headers:bearer(reader)});
 expect(response.status).toBe(200);expect((await response.json() as any).changes[0].payload.catalog).toHaveLength(500);
});

for(const step of ['claim','start','retry'])it(`saves no delivery ${step} in flight during a revoke`,async()=>{
 const a=`device.delivery.${step}`,b=`${a}.b`,id=`task.delivery.${step}`,entry={claim:11001,start:11002,retry:11003}[step]!;await bridge(a);await bridge(b);await apply(item(a,entry));await apply(task(id,a,entry));
 const seq=(await apply(mutation('task.complete',id,a,{completedAt:at},1))).changeSeq;
 const base={protocolVersion:1,product:'tasks',instanceId:env.INSTANCE_ID},binding={taskId:id,requestedChangeSeq:seq,integrationKind:'todoist',externalIdHash:source(entry).externalIdHash};
 const send=(device:string,route:string,body:any,db=env.DB)=>fetchReal(`/v1/provider/commands/${route}`,{method:'POST',headers:bearer(device),body:JSON.stringify({...base,deviceId:device,...body})},db);
 if(step!=='claim')expect((await send(a,'claim',{claimId:`claim.${a}`,...binding})).status).toBe(200);
 if(step==='retry'){expect((await send(a,'start',{claimId:`claim.${a}`})).status).toBe(200);await apply(mutation('externalCommand.reject',id,a,{claimId:`claim.${a}`,requestedChangeSeq:seq,resolvedAt:at,errorCode:'provider_rejected'}));}
 const state=async()=>({command:await one('SELECT * FROM external_commands WHERE task_id=?1',id),started:await all("SELECT claim_id FROM provider_delivery_claims WHERE task_id=?1 AND state IN('reserved','started')",id),retries:await all('SELECT * FROM provider_command_retries WHERE task_id=?1',id)});
 const before=await state();let reached=false;const revoke=()=>{reached=true;return release(a);};
 const db=step==='start'?interruptRun(/SET state='started'/,revoke):interrupt(revoke);
 const response=await send(a,step,step==='start'?{claimId:`claim.${a}`}:step==='claim'?{claimId:`claim.${a}`,...binding}:{retryId:`retry.${a}`,...binding},db);
 expect(reached).toBe(true);expect(response.status).toBeGreaterThanOrEqual(400);expect(response.status).toBeLessThan(500);
 expect(await state()).toEqual({...before,started:[]});
 // The task stays adopted and another computer can still deliver it.
 const next=step==='retry'?await send(b,'retry',{retryId:`retry.${b}`,...binding}):await send(b,'claim',{claimId:`claim.${b}`,...binding});expect(next.status).toBe(200);
});

it('releases Microsoft To Do items the same way',async()=>{
 const a='device.mstodo.a',b='device.mstodo.b',other=(m:any)=>JSON.parse(JSON.stringify(m).replaceAll('"todoist"','"msToDo"'));
 for(const device of [a,b]){await bridge(device);await apply(other({...scope(device),entityId:`scope.ms.${device}`}));}
 const publish=(device:string,isSkipped=false)=>{const m=other(item(device,12000));m.payload.item.scopeId=`scope.ms.${device}`;m.payload.item.isSkipped=isSkipped;return m;};
 await apply(publish(a,true));await refused(publish(b),'source_identity_conflict');
 expect((await release(a)).release).toMatchObject({complete:true,scopesReleased:2,catalogReleased:1});
 await expect(apply(publish(b))).resolves.toMatchObject({outcome:'accepted'});
 expect((await intake()).catalog.find((c:any)=>c.bridgeDeviceId===b)).toMatchObject({isSkipped:false,source:{integrationKind:'msToDo'}});
});

const plainTask=async(id:string,device:string)=>{const m=task(id,device,1);await apply({...m,payload:{task:m.payload.task}});};
const trash=(id:string)=>one('SELECT t.title,t.space_id,t.entity_version,t.deleted_at,ts.entity_version AS tombstone_version,ts.restorable,ts.purge_after FROM tasks t LEFT JOIN tombstones ts ON ts.entity_id=t.id WHERE t.id=?1',id);

it('leaves deleted and permanently deleted tasks alone, so another computer can still restore or purge them',async()=>{
 const a='device.trash.a',b='device.trash.b',ids=['restore','purge','gone'].map(name=>`task.trash.${name}`);await bridge(a);await bridge(b);
 for(const id of ids){await plainTask(id,a);await apply(mutation('task.delete',id,a,{deletedAt:new Date().toISOString()},1));}
 await apply(mutation('task.purge',ids[2],a,{},2));
 const before=await Promise.all(ids.map(trash));expect(before.map(row=>row.restorable)).toEqual([1,1,0]);
 expect((await release(a)).release).toMatchObject({complete:true,scopesReleased:1,catalogReleased:0});
 expect(await Promise.all(ids.map(trash))).toEqual(before);
 await apply(mutation('task.restore',ids[0],b,{},2));expect(await trash(ids[0])).toMatchObject({deleted_at:null,entity_version:3,tombstone_version:null});
 await apply(mutation('task.purge',ids[1],b,{},2));expect(await trash(ids[1])).toMatchObject({restorable:0,tombstone_version:3});
 await refused(mutation('task.restore',ids[2],b,{},3),'invalid_transition');
});

it('frees the source of a deleted linked task, which can never be restored beside its new adoption',async()=>{
 const a='device.trash.linked.a',b='device.trash.linked.b',old='task.trash.linked.old',fresh='task.trash.linked.new';await bridge(a);await bridge(b);
 await apply(item(a,8001));await apply(task(old,a,8001));await apply(mutation('task.delete',old,a,{deletedAt:new Date().toISOString()},1));
 expect((await release(a)).release).toMatchObject({complete:true,catalogReleased:1});
 await apply(item(b,8001));await apply(task(fresh,b,8001));
 for(const operation of ['task.restore','task.purge'])await refused(mutation(operation,old,b,{},2),'invalid_transition');
 expect(await all('SELECT t.id FROM source_descriptors s JOIN tasks t ON t.id=s.task_id WHERE s.external_id_hash=?1 AND t.deleted_at IS NULL',source(8001).externalIdHash)).toEqual([{id:fresh}]);
});

for(const operation of ['task.restore','task.purge'])it(`refuses a ${operation} in flight during a revoke and leaves it to another computer`,async()=>{
 const a=`device.${operation}.a`,b=`device.${operation}.b`,id=`${operation}.target`;await bridge(a);await bridge(b);
 await plainTask(id,a);await apply(mutation('task.delete',id,a,{deletedAt:new Date().toISOString()},1));
 const before=await trash(id);
 await refused(mutation(operation,id,a,{},2),'unauthorized',interrupt(()=>release(a)));
 expect(await trash(id)).toEqual(before);
 await refused(mutation(operation,id,a,{},2),'unauthorized');
 await expect(apply(mutation(operation,id,b,{},2))).resolves.toMatchObject({outcome:'accepted'});
});

it('does not let a revoked computer hold back erasing permanently deleted content, while paired ones still do',async()=>{
 const a='device.compact.a',b='device.compact.b',id='task.compact.revoked';await bridge(a);await bridge(b);
 await plainTask(id,a);await apply(mutation('task.delete',id,a,{deletedAt:new Date().toISOString()},1));
 const seq=(await apply(mutation('task.purge',id,b,{},2))).changeSeq,erase=async()=>(await compact(env.DB,new Date(Date.now()+1000).toISOString())).purgedEntityIds;
 const acknowledge=(where:string)=>env.DB.prepare(`INSERT INTO device_checkpoints(instance_id,product,device_id,last_change_seq,updated_at) SELECT ?1,'tasks',device_id,?2,?3 FROM device_sequences WHERE ${where}
  ON CONFLICT(instance_id,product,device_id) DO UPDATE SET last_change_seq=excluded.last_change_seq`).bind(env.INSTANCE_ID,seq,at).run();
 await acknowledge(`device_id NOT IN('${a}','${b}')`);
 expect((await post(a,{})).status).toBe(200);
 expect(await erase()).not.toContain(id);expect(await trash(id)).not.toBeNull();
 await acknowledge(`device_id='${b}'`);
 expect(await erase()).toContain(id);expect(await trash(id)).toBeNull();
});
