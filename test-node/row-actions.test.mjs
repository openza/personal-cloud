import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {appendTaskRowActions,captureTaskRowInteraction,restoreTaskRowInteraction} from '../public/task-row-actions.js';

class Element {
  children=[];attributes={};handlers={};hiddenPopover=false;
  append(...items){this.children.push(...items);}
  setAttribute(key,value){this.attributes[key]=value;}
  addEventListener(event,handler){this.handlers[event]=handler;}
  hidePopover(){this.hiddenPopover=true;}
}
test('row commands target the task inspector, separate repeated label groups and respect source ownership',()=>{
  const previous=globalThis.document;
  globalThis.document={createElement:()=>new Element()};
  try {
    const edits=[],deletes=[],task={id:'task_a',title:'Review',source:null};
    const render=(task,editable=true)=>{const row=new Element();appendTaskRowActions({row,task,editable,onEdit:(...args)=>edits.push(args),onDelete:id=>deletes.push(id)});return row.children;};
    const [trigger,actions]=render(task),[,duplicate]=render(task);
    assert.notEqual(actions.id,duplicate.id);
    assert.equal(trigger.attributes.popovertarget,actions.id);
    assert.equal(actions.children.length,7);
    actions.children[0].handlers.click();
    assert.deepEqual(edits,[['task_a','details-planned']]);assert.equal(actions.hiddenPopover,true);
    actions.children.at(-1).handlers.click();assert.deepEqual(deletes,['task_a']);
    assert.equal(render({...task,source:{integrationKind:'todoist'}})[1].children.length,6);
    assert.equal(render(task,false)[0].disabled,true);
  }finally{globalThis.document=previous;}
});

const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
for(const rejected of [false,true])test(`repeated completion is ignored until mutation and refresh settle (${rejected?'rejected':'accepted'})`,async()=>{
  let resolveWrite,resolveRefresh,writes=0,notices=0;const states=[],completionInFlight=new Set();
  const context=vm.createContext({ownerSessionGeneration:0,detailPendingSave:null,currentEditable:true,completionInFlight,openzaRepeat:()=>null,localDate:()=>'2027-01-04',refreshCompletionButtons:id=>states.push([id,completionInFlight.has(id)]),sendMutation:()=>{writes++;return new Promise(resolve=>{resolveWrite=resolve;});},finishMutations:()=>new Promise((resolve,reject)=>{resolveRefresh=()=>rejected?reject(new Error('Synthetic failure')):resolve();}),setNotice:()=>notices++,setStatus(){}});
  vm.runInContext(source.match(/^async function toggleCompletion\(.*$/m)[0],context);
  const task={id:'task_a',entityVersion:1,completionState:'open'},first=context.toggleCompletion(task);
  await context.toggleCompletion(task);assert.equal(writes,1);resolveWrite();await new Promise(resolve=>setImmediate(resolve));
  await context.toggleCompletion(task);assert.equal(writes,1);assert.equal(completionInFlight.has(task.id),true);
  resolveRefresh();await first;assert.equal(completionInFlight.size,0);assert.equal(notices,rejected?1:0);assert.deepEqual(states,[['task_a',true],['task_a',false]]);
});
test('finishing an Openza repeat names the local day, shows the next date, and reopening asks to take the next round back',async()=>{
  const calls=[],notices=[];
  const context=vm.createContext({ownerSessionGeneration:0,currentEditable:true,completionInFlight:new Set(),refreshCompletionButtons(){},
    sendMutation:async(...args)=>{calls.push(args);},finishMutations:async()=>true,setNotice:(...args)=>notices.push(args),setStatus(){},
    localDate:()=>'2026-12-24',openzaRepeat:task=>task.recurrenceRule?{repeat:true}:null,nextRoundCopy:async()=>'Next: Fri 25 Dec'});
  vm.runInContext(source.match(/^async function toggleCompletion\(.*$/m)[0],context);
  const task={id:'task_r',entityVersion:3,completionState:'open',recurrenceRule:'openza-repeat/1;FREQ=DAILY'};
  await context.toggleCompletion(task);
  assert.equal(calls[0][2],'task.complete');assert.equal(calls[0][3].completedOn,'2026-12-24');assert.deepEqual(notices,[['Done','Next: Fri 25 Dec']]);
  await context.toggleCompletion({...task,completionState:'completed',entityVersion:4});
  assert.equal(calls[1][2],'task.reopen');assert.equal(calls[1][3].takeBackNextRound,true);assert.equal(notices.length,1);
  await context.toggleCompletion({id:'task_plain',entityVersion:1,completionState:'open',recurrenceRule:null});
  assert.deepEqual(Object.keys(calls[2][3]),['completedAt']);
});
const helpers=['repeatCopy','openzaRepeat','nextRoundCopy'].map(name=>source.match(new RegExp(`^(?:async )?function ${name}\\(.*$`,'m'))[0]).join('\n');
test('the repeat shows in words and the next date matches the rule',async()=>{
  const repeats=await import('../public/repeat-rule.js');
  const context=vm.createContext({...repeats,featureHealth:{capabilities:{repeats:{protocolVersion:1}}},localDate:date=>date.toISOString().slice(0,10)});
  vm.runInContext(helpers,context);
  const task={plannedOn:'2026-12-21',plannedAt:null,deadlineOn:null,deadlineAt:null,source:null,recurrenceRule:'openza-repeat/1;FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'};
  assert.equal(context.repeatCopy(task),'Repeats: Every weekday');
  assert.equal(context.repeatCopy({...task,recurrenceRule:'every monday'}),'Local recurrence: every monday');
  const rule=context.openzaRepeat(task),round={...task,id:'task_round1'};
  // The message names the round the cloud has, not the prediction: here it was moved to Monday.
  context.currentPayload={tasks:[{id:'task_12c417c35c212296e9863ecc5e2f1bd5',plannedOn:'2026-12-28',plannedAt:null,completionState:'open',deletedAt:null}]};
  assert.equal(await context.nextRoundCopy(round,rule,'2026-12-24'),'Next: Mon 28 Dec');
  context.currentPayload={tasks:[]};
  assert.equal(await context.nextRoundCopy(round,rule,'2026-12-24'),'Task completed');
  const last={...round,recurrenceRule:'openza-repeat/1;FREQ=DAILY;COUNT=1'};
  assert.equal(await context.nextRoundCopy(last,context.openzaRepeat(last),'2026-12-24'),'That was the last one');
  assert.equal(context.openzaRepeat({...task,source:{integrationKind:'todoist'}}),null);
  context.featureHealth={capabilities:{}};
  assert.equal(context.openzaRepeat(task),null);
});
test('cancelling completion of a dirty selected task leaves its checkbox at the confirmed state',async()=>{
  const checkbox={checked:true};let writes=0,guarded=0;
  const context=vm.createContext({ownerSessionGeneration:0,detailPendingSave:null,selectedTaskId:'task_a',currentPayload:{tasks:[{id:'task_a',completionState:'open'}]},$:()=>checkbox,requestDetailsClose:()=>{guarded++;},toggleCompletion:()=>{writes++;}});
  vm.runInContext(source.match(/^async function toggleSelectedCompletion\(.*$/m)[0],context);
  await context.toggleSelectedCompletion();assert.equal(guarded,1);assert.equal(writes,0);assert.equal(checkbox.checked,false);
});
test('row completion respects the selected editor guard and reads the latest accepted version',()=>{
  let pending,written;
  const context=vm.createContext({ownerSessionGeneration:0,detailPendingSave:null,detailsDialog:{open:true},selectedTaskId:'task_a',currentPayload:{tasks:[{id:'task_a',entityVersion:1}]},requestDetailsClose:action=>{pending=action;},toggleCompletion:task=>{written=task.entityVersion;}});
  vm.runInContext(source.match(/^function requestRowCompletion\(.*$/m)[0],context);
  context.requestRowCompletion('task_a');assert.equal(written,undefined);
  context.currentPayload.tasks[0].entityVersion=2;pending();assert.equal(written,2);
});
test('a navigation prompt pauses pending autosave until the user resolves the draft',()=>{
  let cancelled=0,prompts=0,actions=0;
  const context=vm.createContext({ownerSessionGeneration:0,detailPendingSave:null,detailsDialog:{open:true,classList:{contains:()=>false}},detailLabelBusy:false,captureDetailDraft:()=>({notes:'Unsaved draft'}),detailAutosave:{cancel(){cancelled++;}},$:id=>id==='#unsaved-dialog'?{showModal(){prompts++;}}:{},pendingDetailsAction:null,pendingDetailsKeepOpen:false});
  vm.runInContext(source.match(/^function requestDetailsClose\(.*$/m)[0],context);
  context.requestDetailsClose(()=>{actions++;});assert.equal(cancelled,1);assert.equal(prompts,1);assert.equal(actions,0);
});
test('a background list refresh preserves the open row actions and keyboard focus',()=>{
  const previous=globalThis.document;let opens=0,focused=0;
  const active={textContent:'Change labels',getAttribute:()=>null};
  const row={dataset:{taskId:'task_a'},contains:node=>node===active};
  const menu={closest:()=>row};
  const host={querySelector:()=>menu,contains:()=>true};
  globalThis.document={activeElement:active};
  try {
    const state=captureTaskRowInteraction(host);
    const trigger={click(){opens++;}},target={textContent:'Change labels',getAttribute:()=>null,focus(){focused++;}};
    const replacement={dataset:{taskId:'task_a'},querySelector:()=>trigger,querySelectorAll:()=>[target]};
    restoreTaskRowInteraction({querySelectorAll:()=>[replacement]},state);
    assert.equal(opens,1);assert.equal(focused,1);
    trigger.disabled=true;restoreTaskRowInteraction({querySelectorAll:()=>[replacement]},state);
    assert.equal(opens,1);
    assert.doesNotThrow(()=>restoreTaskRowInteraction({querySelectorAll:()=>[]},state));
  }finally{globalThis.document=previous;}
});
