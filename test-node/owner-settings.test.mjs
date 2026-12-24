import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createOwnerSettings} from '../public/owner-settings.js';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const appSource=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
function setupHarness({recoveryCode='openza-test-recovery-code',copyFails=false,finishFails=false}={}){
  const element=()=>({hidden:false,children:[],listeners:{},textContent:'',value:'test setup value',append(...nodes){this.children.push(...nodes);},replaceChildren(){this.children=[];},setAttribute(){},focus(){this.focused=true;},reset(){this.wasReset=true;},addEventListener(name,fn){this.listeners[name]=fn;}});
  const recoveryResult=element(),authPanel=element(),setupForm=element(),authCopy=element(),calls=[],copied=[],errors=[];let signedIn=0;
  recoveryResult.hidden=true;
  const context=vm.createContext({recoveryResult,authPanel,setupForm,authCopy,csrfToken:null,$:()=>element(),document:{createElement:element},navigator:{credentials:{create:async()=>({})},clipboard:{writeText:async value=>{if(copyFails)throw Error('denied');copied.push(value);}}},registrationOptions:x=>x,registrationCredential:x=>x,api:async path=>{calls.push(path);if(path.endsWith('/begin'))return{challenge:'challenge'};if(finishFails)throw Error('setup failed');return{csrfToken:'csrf',recoveryCode};},showSignedIn:()=>signedIn++,showAuthError:message=>errors.push(message)});
  context.recoveryAcknowledgmentPending=false;
  context.scheduleSessionRotation=()=>{};
  for(const name of ['setupOwner','runAuth'])vm.runInContext(appSource.match(new RegExp('^async function '+name+'\\(.*$','m'))[0],context);
  vm.runInContext(appSource.match(/^function showOneTimeSecret\([^]*?^}/m)[0],context);
  return{context,recoveryResult,authPanel,setupForm,calls,copied,errors,signedIn:()=>signedIn,setup:()=>context.setupOwner({preventDefault(){}})};
}
test('bootstrap displays the returned recovery code and waits for explicit acknowledgment before entering tasks',async()=>{
  const h=setupHarness();await h.setup();
  assert.deepEqual(h.calls,['/auth/bootstrap/begin','/auth/bootstrap/finish']);
  assert.equal(h.recoveryResult.hidden,false);assert.equal(h.authPanel.hidden,true);assert.equal(h.setupForm.wasReset,true);assert.equal(h.signedIn(),0);
  const [title,code,copy,status,saved]=h.recoveryResult.children;
  assert.match(title.textContent,/will not be shown again/);assert.equal(code.textContent,'openza-test-recovery-code');assert.equal(code.focused,true);
  assert.equal(copy.textContent,'Copy recovery code');await copy.listeners.click();assert.deepEqual(h.copied,['openza-test-recovery-code']);assert.match(status.textContent,/copied/);assert.equal(h.signedIn(),0);
  assert.match(saved.textContent,/I've saved it/);saved.listeners.click();assert.equal(h.signedIn(),1);assert.equal(h.recoveryResult.hidden,true);assert.equal(h.recoveryResult.children.length,0);
});
test('clipboard failure keeps the code visible with a manual-copy fallback and does not continue',async()=>{
  const h=setupHarness({copyFails:true});await h.setup();await h.recoveryResult.children[2].listeners.click();
  assert.match(h.recoveryResult.children[3].textContent,/copy it manually/);assert.equal(h.recoveryResult.children[1].textContent,'openza-test-recovery-code');assert.equal(h.recoveryResult.hidden,false);assert.equal(h.signedIn(),0);
});
test('bootstrap renews the session while awaiting acknowledgment and Continue retains only one renewal timer',async()=>{
  const h=setupHarness(),timers=new Map(),minute=60_000;let now=0,nextTimer=0,expiresAt=15*minute,rotations=0;
  const bootstrapApi=h.context.api;
  Object.assign(h.context,{sessionTimer:undefined,sessionRotationMs:10*minute,ownerSessionGeneration:0,rotationFailures:0,cloudBrake:{status:()=>null,rememberSignIn:async()=>{}},setTimeout:(callback,delay)=>{const id=++nextTimer;timers.set(id,{callback,at:now+delay});return id;},clearTimeout:id=>timers.delete(id),signOut:()=>assert.fail('session expired before acknowledgment'),api:async(path,options)=>{
    if(path!=='/auth/session/rotate')return bootstrapApi(path,options);
    assert.ok(now<expiresAt);assert.equal(options.csrf,true);rotations++;expiresAt=now+15*minute;return{csrfToken:`rotated-${rotations}`};
  }});
  for(const name of ['scheduleSessionRotation','renewActiveSession','rotateSession'])vm.runInContext(appSource.match(new RegExp('^(?:async )?function '+name+'\\(.*$','m'))[0],h.context);
  const advance=async target=>{while(true){const entry=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];if(!entry||entry[1].at>target)break;now=entry[1].at;timers.delete(entry[0]);await entry[1].callback();}now=target;};
  await h.setup();assert.equal(timers.size,1);
  await advance(26*minute);assert.equal(rotations,2);assert.equal(h.context.csrfToken,'rotated-2');assert.equal(h.context.recoveryAcknowledgmentPending,true);assert.equal(h.recoveryResult.hidden,false);assert.equal(h.signedIn(),0);assert.equal(timers.size,1);
  Object.assign(h.context,{settingsRoute:false,tasksPanel:{hidden:true},document:{...h.context.document,body:{classList:{add(){}}}},initialStatusMonitor:{start(){}},initializeWorkspace:async()=>{}});
  vm.runInContext(appSource.match(/^function showSignedIn\(.*$/m)[0],h.context);
  h.recoveryResult.children[4].listeners.click();assert.equal(h.context.recoveryAcknowledgmentPending,false);assert.equal(h.context.tasksPanel.hidden,false);assert.equal(timers.size,1);
  await advance(36*minute);assert.equal(rotations,3);assert.equal(timers.size,1);
});
for(const settingsRoute of [false,true])for(const metaKey of [false,true])test(`workspace shortcuts wait for recovery acknowledgment (settings=${settingsRoute}, meta=${metaKey})`,async()=>{
  const h=setupHarness(),actions=[];
  Object.assign(h.context,{settingsRoute,document:{...h.context.document,querySelector:()=>null},detailLabelBusy:false,detailsDialog:{open:false,classList:{contains:()=>false}},sessionStorage:{setItem(){}},location:{assign:url=>actions.push(url)},openAddTask:()=>actions.push('new-task'),openGlobalSearch:()=>actions.push('search')});
  vm.runInContext(appSource.match(/^function handleWorkspaceShortcut\(.*$/m)[0],h.context);
  const shortcut=key=>h.context.handleWorkspaceShortcut({key,ctrlKey:!metaKey,metaKey,preventDefault(){}});
  await h.setup();assert.equal(h.context.recoveryAcknowledgmentPending,true);assert.equal(h.context.csrfToken,'csrf');
  for(const key of ['k','n','f','s'])shortcut(key);
  assert.deepEqual(actions,[]);assert.equal(h.recoveryResult.hidden,false);assert.equal(h.signedIn(),0);
  h.recoveryResult.children[4].listeners.click();assert.equal(h.context.recoveryAcknowledgmentPending,false);
  shortcut('k');shortcut('n');assert.deepEqual(actions,['search',settingsRoute?'/?view=inbox':'new-task']);
});
for(const recoveryCode of [undefined,null,'',' '])test(`missing recovery code (${String(recoveryCode)}) cannot enter the workspace`,async()=>{
  const h=setupHarness({recoveryCode:null});h.context.api=async()=>({challenge:'challenge',recoveryCode});await h.setup();
  assert.equal(h.signedIn(),0);assert.equal(h.authPanel.hidden,false);assert.equal(h.recoveryResult.hidden,true);assert.match(h.errors[0],/recovery code was not returned/);
  assert.equal(h.context.recoveryAcknowledgmentPending,true);
});
test('failed bootstrap does not show a secret or enter the workspace',async()=>{
  const h=setupHarness({finishFails:true});await h.setup();assert.deepEqual(h.errors,['setup failed']);assert.equal(h.recoveryResult.hidden,true);assert.equal(h.signedIn(),0);
});

for(const action of ['createPairingGrant','loadDevices'])for(const failed of [false,true]) {
  test(`${action} suppresses late ${failed?'unauthorized':'success'} after signout and a new session`,async()=>{
    let generation=0,resolve,reject,rendered=0,signouts=0;
    const settings=createOwnerSettings({api:()=>new Promise((yes,no)=>{resolve=yes;reject=no;}),
      getGeneration:()=>generation,isSignedIn:()=>true,renderPairing:()=>rendered++,renderDevices:()=>rendered++,
      pairingError:()=>rendered++,devicesError:()=>rendered++,onUnauthorized:()=>signouts++});
    const pending=settings[action]();generation++;
    if(failed)reject(Object.assign(Error('old session'),{status:401}));else resolve({});
    await pending;assert.equal(rendered,0);assert.equal(signouts,0);
  });
}
test('current settings responses render and current unauthorized response signs out',async()=>{
  let failed=false,renders=0,signouts=0;
  const settings=createOwnerSettings({api:async()=>{if(failed)throw Object.assign(Error('expired'),{status:401});return{};},
    getGeneration:()=>0,isSignedIn:()=>true,renderPairing:()=>renders++,renderDevices:()=>renders++,
    pairingError:()=>assert.fail(),devicesError:()=>assert.fail(),onUnauthorized:()=>signouts++});
  await settings.loadDevices();await settings.createPairingGrant();failed=true;await settings.loadDevices();
  assert.equal(renders,2);assert.equal(signouts,1);
});

function deviceHarness(responses=[],answer={checked:true}){
  class Node{children=[];textContent='';attributes={};listeners={};append(...nodes){this.children.push(...nodes);}replaceChildren(...nodes){this.children=nodes;this.textContent='';}setAttribute(name,value){this.attributes[name]=value;}addEventListener(name,handler){this.listeners[name]=handler;}}
  const deviceList=new Node(),status=new Node(),calls=[],prompts=[],log=[];
  const context=vm.createContext({deviceList,$:()=>status,document:{createElement:()=>new Node()},ownerSessionGeneration:0,csrfToken:'synthetic',deviceChangeInFlight:false,deviceChangeCount:0,formatTime:value=>`<${value}>`,
    confirmAction:async(...args)=>{prompts.push(args);return typeof answer==='function'?answer():answer;},loadDevices:async()=>log.push('devices'),loadDeliveries:async()=>log.push('deliveries'),signOut:async()=>log.push('signout'),
    api:async(path,options)=>{calls.push([path,JSON.parse(JSON.stringify(options.body))]);const next=responses.shift();if(next instanceof Error)throw next;return typeof next==='function'?next():next;}});
  for(const name of ['deviceDetail','renderDevices','releaseEffect','revokeDevice','releaseDevice','changeDevice'])vm.runInContext(appSource.match(new RegExp('^(?:async )?function '+name+'\\(.*$','m'))[0],context);
  return{context,deviceList,status,calls,prompts,log};
}
const pairedDevice={deviceId:'device_a',displayName:'Synthetic laptop',canBridgeProvider:1,createdAt:'paired',lastSeenAt:'seen',revokedAt:null,releasable:0};
const released=(complete,catalogReleased)=>({outcome:'already_revoked',release:{complete,catalogReleased,intentsCancelled:1,routesReleased:1,scopesReleased:0}});
test('device list shows last-seen time and offers release only while a revoked computer still holds items',()=>{
  const h=deviceHarness();h.context.renderDevices({devices:[pairedDevice,{...pairedDevice,lastSeenAt:null},{...pairedDevice,revokedAt:'gone',releasable:1},{...pairedDevice,revokedAt:'gone'}]});
  const rows=h.deviceList.children.map(row=>[row.children[0].children[2].textContent,row.children[1]?.textContent]);
  assert.deepEqual(rows,[['Paired <paired> · Last seen <seen>','Revoke'],['Paired <paired> · Never connected','Revoke'],['Revoked <gone> · Last seen <seen> · Still holds items or rules','Release items'],['Revoked <gone> · Last seen <seen>',undefined]]);
  assert.equal(h.deviceList.children[0].children[1].attributes['aria-label'],'Revoke: Synthetic laptop');
});
test('revoke offers release for provider computers and sends exactly the chosen request',async()=>{
  const chosen=deviceHarness([released(true,3)]);await chosen.context.revokeDevice(pairedDevice);
  assert.match(chosen.prompts[0][3],/Microsoft To Do.*Skipped items come back as new.*Routing rules are deleted and must be set up again.*do not change/);assert.deepEqual(chosen.calls,[['/auth/devices/device_a/revoke',{release:true}]]);assert.match(chosen.status.textContent,/Released items: 3\. Deleted routing rules: 1\. Cancelled requests: 1/);
  const declined=deviceHarness([{outcome:'revoked'}],{checked:false});await declined.context.revokeDevice(pairedDevice);assert.deepEqual(declined.calls,[['/auth/devices/device_a/revoke',{}]]);assert.equal(declined.status.textContent,'Desktop revoked.');
  const plain=deviceHarness([{outcome:'revoked'}],true);await plain.context.revokeDevice({...pairedDevice,canBridgeProvider:0});assert.equal(plain.prompts[0][3],null);assert.deepEqual(plain.calls,[['/auth/devices/device_a/revoke',{}]]);
  const cancelled=deviceHarness([],false);await cancelled.context.revokeDevice(pairedDevice);await cancelled.context.releaseDevice(pairedDevice);assert.deepEqual(cancelled.calls,[]);
});
test('release repeats until complete, keeps a retry path after failure and stops at sign-out',async()=>{
  const h=deviceHarness([released(false,500),released(true,21)],true);await h.context.releaseDevice(pairedDevice);assert.equal(h.calls.length,2);assert.match(h.status.textContent,/Released items: 521\. Deleted routing rules: 2/);assert.deepEqual(h.log,['devices','deliveries']);
  const failed=deviceHarness([released(false,500),new Error('Offline.')],true);await failed.context.releaseDevice(pairedDevice);assert.match(failed.status.textContent,/did not finish: Offline\. You can safely try again/);assert.deepEqual(failed.log,['devices','deliveries']);assert.equal(failed.context.deviceChangeInFlight,false);
  for(const choice of [true,{checked:false}]){const unrevoked=deviceHarness([new Error('Offline.')],choice);await unrevoked.context.revokeDevice(pairedDevice);assert.equal(unrevoked.status.textContent,'The revoke did not finish: Offline. This desktop may still have access. Check the list and try again.');assert.deepEqual(unrevoked.log,['devices','deliveries']);}
  const held=deviceHarness([new Error('Offline.')],true);await held.context.releaseDevice({...pairedDevice,revokedAt:'gone'});assert.match(held.status.textContent,/^The release did not finish/);
  const expired=deviceHarness([Object.assign(new Error('Expired'),{status:401})],true);await expired.context.releaseDevice(pairedDevice);assert.deepEqual(expired.log,['signout']);
  const switched=deviceHarness([],()=>{switched.context.ownerSessionGeneration++;return true;});await switched.context.releaseDevice(pairedDevice);assert.deepEqual(switched.calls,[]);
  const late=deviceHarness([()=>{late.context.ownerSessionGeneration++;return released(false,1);}],true);await late.context.releaseDevice(pairedDevice);assert.equal(late.calls.length,1);assert.deepEqual(late.log,[]);
});
test('an earlier device change never covers the message of a later one',async()=>{
  const h=deviceHarness([released(true,3),new Error('Offline.')],true);let refreshed,refreshes=0;
  h.context.loadDevices=()=>refreshes++?Promise.resolve():new Promise(resolve=>{refreshed=resolve;});
  const first=h.context.releaseDevice(pairedDevice);while(!refreshed)await new Promise(setImmediate);
  await h.context.releaseDevice({...pairedDevice,deviceId:'device_b'});assert.equal(h.calls.length,2);
  refreshed();await first;assert.match(h.status.textContent,/^The revoke did not finish: Offline\./);
});
test('the release choice appears only when offered and starts selected',async()=>{
  const nodes=new Map(),get=key=>{if(!nodes.has(key))nodes.set(key,{});return nodes.get(key);},context=vm.createContext({$:get});let close;
  Object.assign(get('#confirmation-dialog'),{open:false,showModal(){},addEventListener:(name,handler)=>{close=handler;}});
  vm.runInContext(appSource.match(/^function confirmAction\(.*$/m)[0],context);
  const answer=async(choice,returnValue,change=()=>{})=>{const pending=context.confirmAction('Title','Message','Go',choice);change();get('#confirmation-dialog').returnValue=returnValue;close();return await pending;};
  assert.equal(await answer(null,'confirm',()=>assert.equal(get('#confirmation-choice').hidden,true)),true);
  assert.equal((await answer('Also release','confirm',()=>assert.equal(get('#confirmation-choice').hidden,false))).checked,true);
  assert.equal((await answer('Also release','confirm',()=>{get('#confirmation-choice-input').checked=false;})).checked,false);
  assert.equal(await answer('Also release','cancel'),false);
});
