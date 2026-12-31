import {env,exports} from 'cloudflare:workers';
import {describe,it,expect} from 'vitest';
import {parseWorkspaceMutation} from '../src/workspace-protocol.ts';

const at='2026-12-20T00:00:00.000Z',remind='2027-01-05T09:30:00.000Z';let sequence=0,counter=0;
const device='device.reminders';
function envelope(operation:string,entityId:string,base:number|null,payload:any){return {protocolVersion:1,product:'tasks',instanceId:env.INSTANCE_ID,deviceId:device,mutationId:`mutation.reminders.${++counter}`,deviceSequence:++sequence,operation,entityId,baseEntityVersion:base,payload,clientCreatedAt:at};}
function rich(id:string,fields:any={}){return {task:{id,spaceId:'space_default',title:'Reminder '+id,workflowStatus:'inbox',priority:3,createdAt:at,notes:null,plannedOn:null,plannedAt:null,deadlineOn:null,deadlineAt:null,scheduledStart:null,scheduledEnd:null,durationMinutes:null,recurrenceRule:null,projectId:null,labels:[],...fields}};}
async function post(m:any){const response=await exports.default.fetch('https://personal-cloud.local/v1/tasks/mutations',{method:'POST',body:JSON.stringify(m)});return response.status;}
async function get(path:string){return (await exports.default.fetch('https://personal-cloud.local'+path)).text();}
const feed='workspace=1&labelSpaces=1&taskTrash=1';
async function records(query:string){
  const changes=JSON.parse(await get(`/sync/changes?after=0&limit=50&${query}&paged=1&projectMove=1`)).changes.flatMap((c:any)=>c.payload.tasks??[]);
  const full=JSON.parse(await get(`/sync/bootstrap?${query}`)).snapshot.tasks;
  const paged:any[]=[];let cursor:string|null=null;
  do{const page=JSON.parse(await get(`/sync/bootstrap?${query}&paged=1${cursor?`&cursor=${encodeURIComponent(cursor)}`:''}`));paged.push(...(page.snapshot?.tasks??[]));cursor=page.nextCursor??null;}while(cursor);
  return {changes,full,paged} as Record<string,any[]>;
}

describe.sequential('shared reminders',()=>{
  const id='task.reminders.one';
  it('announces the capability',async()=>{
    const health=JSON.parse(await get('/health'));
    expect(health.capabilities.reminders).toEqual({protocolVersion:1});expect(health.schemaVersion).toBe(33);
  });
  it('keeps the reminder and what was dealt with, and leaves them alone for older senders',async()=>{
    expect(await post(envelope('task.createRich',id,null,rich(id,{reminderAt:remind,reminderHandledAt:null})))).toBe(201);
    expect(await post(envelope('task.patch',id,1,{fields:{notes:'Edited'}}))).toBe(201);
    expect(await post(envelope('task.patch',id,2,{fields:{reminderHandledAt:remind}}))).toBe(201);
    expect(await env.DB.prepare('SELECT reminder_at AS a,reminder_handled_at AS h FROM tasks WHERE id=?1').bind(id).first()).toEqual({a:remind,h:remind});
  });
  it('gives the fields only to readers that ask',async()=>{
    for(const [path,found] of Object.entries(await records(feed))){
      expect(found.length,path).toBeGreaterThan(0);
      for(const record of found)for(const key of ['reminderAt','reminderHandledAt'])expect(Object.keys(record),path).not.toContain(key);
    }
    for(const [path,found] of Object.entries(await records(feed+'&reminders=1')))
      expect(found.filter((r:any)=>r.id===id).at(-1),path).toMatchObject({reminderAt:remind,reminderHandledAt:remind});
  });
  it('rejects values that are not timestamps or null, and moving a tree with them',()=>{
    for(const value of ['tomorrow',1,true])expect(()=>parseWorkspaceMutation(JSON.stringify(envelope('task.patch',id,1,{fields:{reminderAt:value}})),env.INSTANCE_ID)).toThrow();
    expect(()=>parseWorkspaceMutation(JSON.stringify(envelope('task.moveTree',id,1,{spaceId:'space_default',fields:{reminderAt:remind}})),env.INSTANCE_ID)).toThrow();
  });
});
