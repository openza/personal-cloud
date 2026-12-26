import { ContractError, parseStrictJson, validateSafeSourceDescriptor } from './protocol.ts';

export const workspaceOperations = ['space.put','project.put','project.delete','project.move','label.put','task.createRich','task.patch','task.moveTree','task.restore','task.purge','provider.scope.put','provider.catalog.put','provider.intent.request','provider.intent.start','provider.intent.resolve'] as const;
export type WorkspaceOperation = typeof workspaceOperations[number];
export type WorkspaceMutation = {protocolVersion:1;product:'tasks';instanceId:string;deviceId:string;mutationId:string;deviceSequence:number;operation:WorkspaceOperation;entityId:string;baseEntityVersion:number|null;clientCreatedAt:string;payload:Record<string,any>};
export const workspaceCapability={protocolVersion:1,path:'/v1/tasks/mutations',schemaVersion:33} as const;
export const taskTrashCapability={protocolVersion:1} as const;
export const checklistOrderCapability={protocolVersion:1} as const;
export const remindersCapability={protocolVersion:1} as const;
export const bulkTaskEditsCapability={protocolVersion:1} as const;
export const labelSpacesCapability={protocolVersion:1} as const;
export const projectMoveCapability={protocolVersion:1} as const;
export const sourceTakeoverCapability={protocolVersion:1,candidatesPath:'/v1/provider/takeover-candidates'} as const;
export const providerCatalogCapability={protocolVersion:2,path:'/v1/provider/catalog',intentsPath:'/v1/provider/intents'} as const;
export function invalid(message:string):never {throw new ContractError('invalid_request',message);}
export function object(value:unknown):Record<string,any>{if(!value||typeof value!=='object'||Array.isArray(value))invalid('Expected an object.');return value as Record<string,any>;}
export function exact(value:unknown,keys:string[]){const o=object(value);if(Object.keys(o).sort().join(',')!==[...keys].sort().join(','))invalid('Unexpected or missing fields.');return o;}
export function identifier(v:unknown){if(typeof v!=='string'||!/^[A-Za-z0-9_.:-]{1,128}$/.test(v))invalid('Invalid identifier.');return v;}
export function text(v:unknown,max:number,nullable=false,nonempty=false){if(nullable&&v===null)return;if(typeof v!=='string'||new TextEncoder().encode(v).length>max||(nonempty&&(!v.trim()||v!==v.trim())))invalid('Invalid text value.');}
export function timestamp(v:unknown,nullable=false){if(nullable&&v===null)return;if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)||!Number.isFinite(Date.parse(v))||new Date(v).toISOString()!==v)invalid('Invalid UTC timestamp.');}
function date(v:unknown){if(v===null)return;if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v)||!Number.isFinite(Date.parse(v+'T00:00:00Z'))||new Date(v+'T00:00:00Z').toISOString().slice(0,10)!==v)invalid('Invalid date.');}
function integer(v:unknown,max=2147483647){if(!Number.isSafeInteger(v)||(v as number)<0||(v as number)>max)invalid('Invalid integer.');}
function boolean(v:unknown){if(typeof v!=='boolean')invalid('Invalid boolean.');}
export const taskFieldColumns:Record<string,string>={title:'title',notes:'notes',workflowStatus:'workflow_status',priority:'priority',plannedOn:'planned_on',plannedAt:'planned_at',deadlineOn:'deadline_on',deadlineAt:'deadline_at',scheduledStart:'scheduled_start',scheduledEnd:'scheduled_end',durationMinutes:'duration_minutes',recurrenceRule:'recurrence_rule',projectId:'project_id'};
// Optional shared checklist position (NULL sorts last). Absent means unchanged, so older senders keep it.
export const checklistOrderColumn='checklist_order';
// Optional shared reminder: its time, and the time that was already dealt with. Absent means unchanged.
export const reminderColumns:Record<string,string>={reminderAt:'reminder_at',reminderHandledAt:'reminder_handled_at'};
export function checklistOrder(v:unknown){if(v!==null&&!Number.isSafeInteger(v))invalid('Invalid checklist order.');}
export function fields(value:unknown,allowEmpty=false,allowChecklistOrder=false){const o=object(value),keys=Object.keys(o);if((!allowEmpty&&!keys.length)||keys.some(k=>!Object.hasOwn(taskFieldColumns,k)&&!(allowChecklistOrder&&(k==='checklistOrder'||Object.hasOwn(reminderColumns,k)))))invalid('Invalid task fields.');for(const [k,v] of Object.entries(o)){
 if(k==='checklistOrder')checklistOrder(v);else if(Object.hasOwn(reminderColumns,k))timestamp(v,true);else if(k==='title')text(v,512,false,true);else if(k==='notes')text(v,4096,true);else if(k==='recurrenceRule')text(v,512,true);else if(k==='workflowStatus'){if(!['none','inbox','next','waiting','someday'].includes(v))invalid('Invalid status.');}
 else if(k==='priority'){if(![1,2,3,4].includes(v))invalid('Invalid priority.');}else if(k==='projectId'){if(v!==null)identifier(v);}else if(k==='durationMinutes'){if(v!==null)integer(v,525600);}else if(k.endsWith('On'))date(v);else timestamp(v,true);
 }for(const [a,b] of [['plannedOn','plannedAt'],['deadlineOn','deadlineAt']])if(o[a]!=null&&o[b]!=null)invalid('Date and exact timestamp are mutually exclusive.');return o;}
function route(value:unknown){const o=object(value),r=exact(o,Object.hasOwn(o,'scopeId')?['id','scopeId','label','spaceId','moveToProjectId']:['id','label','spaceId','moveToProjectId']);identifier(r.id);if(r.scopeId!=null)identifier(r.scopeId);text(r.label,512,true,true);identifier(r.spaceId);if(r.moveToProjectId!==null)identifier(r.moveToProjectId);}
export function parseWorkspaceMutation(raw:string,instance:string):WorkspaceMutation{
 const m=exact(parseStrictJson(raw),['protocolVersion','product','instanceId','deviceId','mutationId','deviceSequence','operation','entityId','baseEntityVersion','payload','clientCreatedAt']);
 if(m.protocolVersion!==1||m.product!=='tasks'||!workspaceOperations.includes(m.operation))invalid('Invalid workspace envelope.');for(const k of ['instanceId','deviceId','mutationId','entityId'])identifier(m[k]);if(m.instanceId!==instance)throw new ContractError('instance_mismatch','The mutation targets another instance.');integer(m.deviceSequence,Number.MAX_SAFE_INTEGER);if(m.deviceSequence===0)invalid('Sequence must be positive.');timestamp(m.clientCreatedAt);if(m.baseEntityVersion!==null){integer(m.baseEntityVersion,Number.MAX_SAFE_INTEGER);if(!m.baseEntityVersion)invalid('Version must be positive.');}
 const p=object(m.payload);
 if(m.operation==='space.put'){const s=exact(exact(p,['space']).space,['name','color','icon','sortOrder','isArchived','createdAt']);text(s.name,512,false,true);text(s.color,64,true);text(s.icon,128,true);integer(s.sortOrder);boolean(s.isArchived);timestamp(s.createdAt);}
 else if(m.operation==='label.put'){const l=exact(exact(p,['label']).label,['name','spaceId','allowRemoval']);text(l.name,512,false,true);if(l.spaceId!==null)identifier(l.spaceId);boolean(l.allowRemoval);}
 else if(m.operation==='project.put'){const p1=exact(exact(p,['project']).project,['spaceId','name','description','color','icon','parentId','sortOrder','status','isFavorite','createdAt']);identifier(p1.spaceId);text(p1.name,512,false,true);text(p1.description,4096,true);text(p1.color,64,true);text(p1.icon,128,true);if(p1.parentId!==null)identifier(p1.parentId);integer(p1.sortOrder);if(!['active','completed','archived'].includes(p1.status))invalid('Invalid project status.');boolean(p1.isFavorite);timestamp(p1.createdAt);}
 else if(m.operation==='project.delete'||m.operation==='provider.intent.start')exact(p,[]);
 else if(m.operation==='project.move'){
  exact(p,['spaceId','name','labels']);identifier(p.spaceId);text(p.name,512,false,true);
  if(m.baseEntityVersion===null||!Array.isArray(p.labels))invalid('A versioned project and label move plan are required.');
  const ids=new Set();
  for(const label of p.labels){
   exact(label,['id','targetId']);identifier(label.id);identifier(label.targetId);
   if(ids.has(label.id))invalid('Duplicate label move.');
   ids.add(label.id);
  }
 }
 else if(m.operation==='task.createRich'){exact(p,Object.hasOwn(p,'source')?['task','source']:['task']);const t=exact(p.task,['id','spaceId','createdAt',...Object.keys(taskFieldColumns),'labels',...(Object.hasOwn(object(p.task),'checklistOrder')?['checklistOrder']:[]),...Object.keys(reminderColumns).filter(key=>Object.hasOwn(object(p.task),key))]);if(Object.hasOwn(t,'checklistOrder'))checklistOrder(t.checklistOrder);for(const key of Object.keys(reminderColumns))if(Object.hasOwn(t,key))timestamp(t[key],true);identifier(t.id);identifier(t.spaceId);if(t.id!==m.entityId)invalid('Task identity mismatch.');timestamp(t.createdAt);fields(Object.fromEntries(Object.keys(taskFieldColumns).map(k=>[k,t[k]])));if(!Array.isArray(t.labels)||t.labels.length>32)invalid('Invalid labels.');const ids=new Set();for(const label of t.labels){exact(label,['id','name']);identifier(label.id);text(label.name,512,false,true);if(ids.has(label.id))invalid('Duplicate label.');ids.add(label.id);}if(Object.hasOwn(p,"source"))validateSafeSourceDescriptor(p.source);}
 else if(m.operation==='task.restore'||m.operation==='task.purge'){exact(p,[]);if(!m.baseEntityVersion)invalid('Task trash requires a positive entity version.');}
 else if(m.operation==='task.patch'){
  const extended=Object.hasOwn(p,'labelIds')||Object.hasOwn(p,'parentId');
  exact(p,['fields',...(Object.hasOwn(p,'labelIds')?['labelIds','priorLabelBound']:[]),...(Object.hasOwn(p,'parentId')?['parentId']:[])]);
  fields(p.fields,extended,true);
  if(Object.hasOwn(p,'labelIds')){
   if(!Array.isArray(p.labelIds)||p.labelIds.length>128||new Set(p.labelIds).size!==p.labelIds.length)invalid('Invalid task labels.');
   p.labelIds.forEach(identifier);
   if(!Number.isInteger(p.priorLabelBound)||p.priorLabelBound<0||p.priorLabelBound>128)invalid('Invalid prior label bound.');
  }
  if(Object.hasOwn(p,'parentId')&&p.parentId!==null)identifier(p.parentId);
 }
 else if(m.operation==='task.moveTree'){exact(p,['spaceId','fields']);identifier(p.spaceId);fields(p.fields,true);}
 else if(m.operation==='provider.scope.put'){const s=exact(exact(p,['scope']).scope,['name','integrationKind','available','labelNames','projectChoices']);text(s.name,512,false,true);text(s.integrationKind,64,false,true);boolean(s.available);choices(s);}
 else if(m.operation==='provider.catalog.put'){const item=object(exact(p,['item']).item),i=exact(item,Object.hasOwn(item,'scopeId')?['scopeId','source','isSkipped','available','adoptedTaskId','labelNames','projectChoices']:['source','isSkipped','available','adoptedTaskId','labelNames','projectChoices']);if(i.scopeId!=null)identifier(i.scopeId);validateSafeSourceDescriptor(i.source);boolean(i.isSkipped);boolean(i.available);if(i.adoptedTaskId!==null)identifier(i.adoptedTaskId);choices(i);}
 else if(m.operation==='provider.intent.request'){const i=exact(exact(p,['intent']).intent,['bridgeDeviceId','action','catalogId','spaceId','route']);identifier(i.bridgeDeviceId);if(!['adopt','skip','restore','route.put','route.delete'].includes(i.action))invalid('Invalid bridge action.');if(i.action.startsWith('route.')){if(i.catalogId!==null||i.spaceId!==null)invalid('Routing requires null source fields.');route(i.route);}else{identifier(i.catalogId);if(i.route!==null)invalid('Source action cannot contain route.');if(i.action==='adopt')identifier(i.spaceId);else if(i.spaceId!==null)invalid('Only adoption takes target Space.');}}
 else if(m.operation==='provider.intent.resolve'){exact(p,['state','adoptedTaskId','errorCode']);if(!['confirmed','rejected','uncertain'].includes(p.state))invalid('Invalid intent result.');if(p.adoptedTaskId!==null)identifier(p.adoptedTaskId);if(p.state==='confirmed'){if(p.errorCode!==null)invalid('Confirmation cannot include error.');}else if(p.state==='uncertain'){if(p.errorCode!=='delivery_uncertain')invalid('Uncertainty requires safe code.');}else if(!['authentication_required','provider_rejected','unsupported','retry_exhausted'].includes(p.errorCode))invalid('Invalid safe error.');}
 const creates=['task.createRich','provider.intent.request'].includes(m.operation);if(creates&&m.baseEntityVersion!==null)invalid('Creation requires null version.');if(!['space.put','project.put','label.put','provider.scope.put','provider.catalog.put'].includes(m.operation)&&!creates&&m.baseEntityVersion===null)invalid('Update requires current version.');return m as WorkspaceMutation;
}

function choices(i:Record<string,any>){if(!Array.isArray(i.labelNames)||i.labelNames.length>32||!Array.isArray(i.projectChoices)||i.projectChoices.length>32)invalid('Catalog choices exceed limit.');const labels=new Set(),projects=new Set();for(const name of i.labelNames){text(name,512,false,true);if(labels.has(name))invalid('Duplicate label choice.');labels.add(name);}for(const choice of i.projectChoices){exact(choice,['id','name']);identifier(choice.id);text(choice.name,512,false,true);if(projects.has(choice.id))invalid('Duplicate project choice.');projects.add(choice.id);}}
