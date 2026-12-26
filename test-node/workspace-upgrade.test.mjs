import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {readD1Migrations} from '@cloudflare/vitest-plugin';

test('populated schema 22 upgrades through the current migrations without losing receipts or foreign keys',async()=>{
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response("fixture");}}',compatibilityDate:'2026-09-13',d1Databases:{DB:'populated-upgrade'},host:'127.0.0.1',port:0}));
 try {
  const {DB:db}=await mf.getBindings(),migrations=await readD1Migrations('migrations');
  for(const migration of migrations.slice(0,22))await db.batch(migration.queries.map(query=>db.prepare(query)));
  await db.batch([
   db.prepare("INSERT INTO changes VALUES(1,1,'tasks','upgrade.created','task.created','task','upgrade.task',1,'{}','2026-10-17T00:00:00Z')"),
   db.prepare("INSERT INTO mutation_receipts VALUES('upgrade.created',1,'tasks','{}','hash','upgrade.task',1,1,'2026-10-17T00:00:00Z')"),
   db.prepare("INSERT INTO entity_version_claims VALUES('upgrade.task',1,'upgrade.updated')"),
   db.prepare("INSERT INTO labels(id,name) VALUES('legacy_a','Focus'),('legacy_b','FOCUS')")
  ]);
  for(const migration of migrations.slice(22,30))await db.batch(migration.queries.map(query=>db.prepare(query)));
  for(const [seq,id,mutation] of [[3,'upgrade.legacy','legacy.delete'],[4,'upgrade.new','trash1_new']]){
   await db.batch([
    db.prepare("INSERT INTO tombstones VALUES('task',?,2,'2030-01-01T00:00:00.000Z',NULL)").bind(id),
    db.prepare("INSERT INTO changes(change_seq,protocol_version,product,mutation_id,operation,entity_kind,entity_id,entity_version,payload_json,server_accepted_at) VALUES(?,1,'tasks',?,'task.deleted','task',?,2,'{}','2030-01-01T00:00:00.000Z')").bind(seq,mutation,id)
   ]);
  }
  await db.batch(migrations[30].queries.map(query=>db.prepare(query)));
  await db.prepare("INSERT INTO tasks(id,product,space_id,title,completion_state,workflow_status,priority,created_at,entity_version,created_by_mutation_id) VALUES('upgrade.item','tasks','space_default','Checklist item','open','inbox',3,'2026-10-17T00:00:00Z',1,'upgrade.item')").run();
  await db.batch(migrations[31].queries.map(query=>db.prepare(query)));
  await db.batch(migrations[32].queries.map(query=>db.prepare(query)));
  assert.equal(migrations.length,33);
  assert.deepEqual({...await db.prepare("SELECT reminder_at,reminder_handled_at FROM tasks WHERE id='upgrade.item'").first()},{reminder_at:null,reminder_handled_at:null});
  assert.equal((await db.prepare("SELECT checklist_order FROM tasks WHERE id='upgrade.item'").first()).checklist_order,null);
  await db.prepare("UPDATE tasks SET checklist_order=3 WHERE id='upgrade.item'").run();
  assert.equal((await db.prepare("SELECT checklist_order FROM tasks WHERE id='upgrade.item'").first()).checklist_order,3);
  assert.deepEqual((await db.prepare('SELECT entity_id,restorable FROM tombstones ORDER BY entity_id').all()).results,
   [{entity_id:'upgrade.legacy',restorable:0},{entity_id:'upgrade.new',restorable:1}]);
  assert.deepEqual((await db.prepare("SELECT id,space_id FROM labels ORDER BY id").all()).results,
   [{id:'legacy_a',space_id:null},{id:'legacy_b',space_id:null}]);
  await db.prepare("INSERT INTO changes(change_seq,protocol_version,product,mutation_id,operation,entity_kind,entity_id,entity_version,payload_json,server_accepted_at) VALUES(2,1,'tasks','upgrade.provider-observed','task.reopened','task','upgrade.task',2,'{}','2026-10-17T00:00:01Z')").run();
  assert.equal((await db.prepare("SELECT operation FROM changes WHERE mutation_id='upgrade.provider-observed'").first()).operation,'task.reopened');
  assert.equal((await db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='changes_by_entity_operation'").first()).name,'changes_by_entity_operation');
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results,[]);
  assert.equal((await db.prepare("SELECT change_seq FROM mutation_receipts WHERE mutation_id='upgrade.created'").first()).change_seq,1);
  assert.equal((await db.prepare("SELECT mutation_id FROM entity_version_claims WHERE entity_id='upgrade.task'").first()).mutation_id,'upgrade.updated');
  await assert.rejects(db.prepare("INSERT INTO mutation_receipts VALUES('upgrade.invalid',1,'tasks','{}','hash','upgrade.task',2,999,'2026-10-17T00:00:00Z')").run(),/FOREIGN KEY constraint failed/);
  await assert.rejects(db.prepare("UPDATE mutation_receipts SET canonical_hash='changed' WHERE mutation_id='upgrade.created'").run(),/mutation receipts are immutable/);
 }finally{await mf.dispose();}
});
