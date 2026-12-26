import {env,exports} from 'cloudflare:workers';
import {describe,it,expect} from 'vitest';
import {parseWorkspaceMutation} from '../src/workspace-protocol.ts';

const at='2026-12-20T00:00:00.000Z';let counter=0;
// The task record keys every current Desktop accepts; a reader that does not ask must get exactly these.
const legacyTaskKeys=['id','spaceId','projectId','parentId','title','completionState','workflowStatus','priority','plannedOn','plannedAt','deadlineOn','deadlineAt','scheduledStart','scheduledEnd','durationMinutes','recurrenceRule','notes','completedAt','createdAt','updatedAt','entityVersion','deletedAt','sourceOwnerDeviceId','labels','source'];
const device='device.checklist';let sequence=0;
function envelope(operation:string,entityId:string,base:number|null,payload:any){return {protocolVersion:1,product:'tasks',instanceId:env.INSTANCE_ID,deviceId:device,mutationId:`mutation.checklist.${++counter}`,deviceSequence:++sequence,operation,entityId,baseEntityVersion:base,payload,clientCreatedAt:at};}
function rich(id:string,fields:any={}){return {task:{id,spaceId:'space_default',title:'Checklist '+id,workflowStatus:'inbox',priority:3,createdAt:at,notes:null,plannedOn:null,plannedAt:null,deadlineOn:null,deadlineAt:null,scheduledStart:null,scheduledEnd:null,durationMinutes:null,recurrenceRule:null,projectId:null,labels:[],...fields}};}
async function post(m:any){const response=await exports.default.fetch('https://personal-cloud.local/v1/tasks/mutations',{method:'POST',body:JSON.stringify(m)});return {status:response.status,body:await response.json() as any};}
async function get(path:string){const response=await exports.default.fetch('https://personal-cloud.local'+path);return {status:response.status,text:await response.text()};}
const order=async(id:string)=>(await env.DB.prepare('SELECT checklist_order AS o FROM tasks WHERE id=?1').bind(id).first<{o:number|null}>())!.o;
const feed='workspace=1&labelSpaces=1&taskTrash=1';
const strip=(value:any)=>JSON.parse(JSON.stringify(value),(key,v)=>key==='checklistOrder'?undefined:v);
async function baseline(query:string){const tasks:any[]=[];let cursor:string|null=null;do{const page=JSON.parse((await get(`/sync/bootstrap?${query}&paged=1${cursor?`&cursor=${encodeURIComponent(cursor)}`:''}`)).text);tasks.push(...page.snapshot.tasks);cursor=page.nextCursor;}while(cursor);return tasks;}

describe.sequential('shared checklist order',()=>{
 const parent='task.checklist.parent',first='task.checklist.first',second='task.checklist.second';
 it('announces the capability',async()=>{
  const health=JSON.parse((await get('/health')).text);
  expect(health.capabilities.checklistOrder).toEqual({protocolVersion:1});expect(health.schemaVersion).toBe(33);
 });
 it('accepts the order from new senders and keeps it for older senders',async()=>{
  expect((await post(envelope('task.createRich',parent,null,rich(parent)))).status).toBe(201);
  expect((await post(envelope('task.createRich',first,null,rich(first,{checklistOrder:2})))).status).toBe(201);
  expect((await post(envelope('task.createRich',second,null,rich(second)))).status).toBe(201);
  expect(await order(first)).toBe(2);expect(await order(second)).toBeNull();
  expect((await post(envelope('task.patch',first,1,{fields:{},parentId:parent}))).status).toBe(201);
  expect((await post(envelope('task.patch',second,1,{fields:{checklistOrder:1},parentId:parent}))).status).toBe(201);
  expect(await order(second)).toBe(1);
  // An older sender omits the key: the stored order is unchanged.
  expect((await post(envelope('task.patch',first,2,{fields:{notes:'Edited'}}))).status).toBe(201);
  expect(await order(first)).toBe(2);
  expect((await post(envelope('task.patch',first,3,{fields:{checklistOrder:-7}}))).status).toBe(201);
  expect(await order(first)).toBe(-7);
  expect((await post(envelope('task.patch',second,2,{fields:{checklistOrder:null}}))).status).toBe(201);
  expect(await order(second)).toBeNull();
  expect((await post(envelope('task.patch',second,3,{fields:{checklistOrder:5}}))).status).toBe(201);
  const read=await exports.default.fetch('https://personal-cloud.local/v1/tasks',{headers:{'x-openza-test-session':'k5-local-read-only'}});
  const tasks=(await read.json() as any).tasks;
  expect(tasks.find((t:any)=>t.id===first)).toMatchObject({checklistOrder:-7,parentId:parent});
  expect(tasks.find((t:any)=>t.id===parent)).toMatchObject({checklistOrder:null});
 });
 it('rejects orders that are not safe integers or null',()=>{
  const id='task.checklist.invalid';
  for(const value of ['1',1.5,2**53,true,{},[]])for(const m of [envelope('task.createRich',id,null,rich(id,{checklistOrder:value})),envelope('task.patch',id,1,{fields:{checklistOrder:value}})])
   expect(()=>parseWorkspaceMutation(JSON.stringify(m),env.INSTANCE_ID)).toThrow();
  expect(()=>parseWorkspaceMutation(JSON.stringify(envelope('task.moveTree',id,1,{spaceId:'space_default',fields:{checklistOrder:1}})),env.INSTANCE_ID)).toThrow();
  expect(()=>parseWorkspaceMutation(JSON.stringify(envelope('task.patch',id,1,{fields:{checklistOrder:Number.MAX_SAFE_INTEGER}})),env.INSTANCE_ID)).not.toThrow();
 });
 it('gives readers that do not ask exactly today\'s task keys, in the change list and the full download',async()=>{
  const raw=(await get(`/sync/changes?after=0&limit=50&${feed}&paged=1&projectMove=1`)).text;const changes=JSON.parse(raw);
  const records=changes.changes.filter((c:any)=>c.operation==='workspace.changed').flatMap((c:any)=>c.payload.tasks);
  expect(records.length).toBeGreaterThan(0);
  for(const record of records)expect(Object.keys(record)).toEqual(legacyTaskKeys);
  const full=JSON.parse((await get(`/sync/bootstrap?${feed}`)).text);
  for(const record of [...full.snapshot.tasks,...await baseline(feed)])expect(Object.keys(record)).toEqual(legacyTaskKeys);
  // The opt-in response differs only by the added key.
  expect((await get(`/sync/changes?after=0&limit=50&${feed}&paged=1&projectMove=1`)).text).toBe(JSON.stringify(strip(JSON.parse((await get(`/sync/changes?after=0&limit=50&${feed}&paged=1&projectMove=1&checklistOrder=1`)).text))));
  expect((await get(`/sync/bootstrap?${feed}`)).text).toBe(JSON.stringify(strip(JSON.parse((await get(`/sync/bootstrap?${feed}&checklistOrder=1`)).text))));
 });
 it('sends the order on every task record to readers that ask, and the change list agrees with the full download',async()=>{
  const changes=JSON.parse((await get(`/sync/changes?after=0&limit=50&${feed}&paged=1&projectMove=1&checklistOrder=1`)).text);
  const latest=new Map<string,any>();
  for(const change of changes.changes)if(change.operation==='workspace.changed')for(const record of change.payload.tasks){expect(Object.keys(record)).toEqual([...legacyTaskKeys,'checklistOrder']);latest.set(record.id,record);}
  expect(latest.get(first)).toMatchObject({checklistOrder:-7,parentId:parent,notes:'Edited'});
  expect(latest.get(second)).toMatchObject({checklistOrder:5});
  const full=JSON.parse((await get(`/sync/bootstrap?${feed}&checklistOrder=1`)).text).snapshot.tasks,paged=await baseline(`${feed}&checklistOrder=1`);
  expect(paged).toEqual(full);
  for(const record of full){expect(Object.keys(record)).toEqual([...legacyTaskKeys,'checklistOrder']);if(latest.has(record.id))expect(record).toEqual(latest.get(record.id));}
  expect(full.find((t:any)=>t.id===first).checklistOrder).toBe(-7);
 });
 it('backfills null for task records stored before the column and strips stored values for old readers',async()=>{
  const row=await env.DB.prepare("SELECT change_seq,payload_json FROM changes WHERE operation='workspace.changed' AND entity_id=?1 ORDER BY change_seq DESC LIMIT 1").bind(first).first<{change_seq:number;payload_json:string}>();
  expect(JSON.parse(row!.payload_json).tasks[0].checklistOrder).toBe(-7);
  const legacy=JSON.parse(row!.payload_json);delete legacy.tasks[0].checklistOrder;
  await env.DB.prepare('UPDATE changes SET payload_json=?1 WHERE change_seq=?2').bind(JSON.stringify(legacy),row!.change_seq).run();
  const pull=async(extra:string)=>JSON.parse((await get(`/sync/changes?after=${row!.change_seq-1}&limit=1&${feed}&paged=1&projectMove=1${extra}`)).text).changes[0].payload.tasks[0];
  expect((await pull('&checklistOrder=1')).checklistOrder).toBeNull();
  expect(Object.keys(await pull(''))).toEqual(legacyTaskKeys);
 });
 it('requires the workspace feed and the exact opt-in value',async()=>{
  for(const path of ['/sync/bootstrap?checklistOrder=1',`/sync/bootstrap?${feed}&checklistOrder=0`,`/sync/bootstrap?${feed}&checklistOrder=1&checklistOrder=1`,'/sync/changes?after=0&limit=10&checklistOrder=1',`/sync/changes?after=0&limit=10&${feed}&checklistOrder=true`]){
   const response=await get(path);expect(response.status).toBe(400);expect(JSON.parse(response.text).error.code).toBe('invalid_request');
  }
 });
});
