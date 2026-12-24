import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { bootstrap, compact } from "../src/bootstrap.ts";
import { pullChanges } from "../src/change-pull.ts";
import { applyMutation } from "../src/mutation-apply.ts";
import { ContractError, parseTaskMutation } from "../src/protocol.ts";
import goldenCreate from "./fixtures/valid-task-create.json?raw";
import goldenLinked from "./fixtures/valid-source-linked-task-create.json?raw";

it("restores a new deletion, rejects old feeds at that change, and prevents restore after purge", async () => {
  const id = "task.recently-deleted";
  const now = new Date().toISOString();
  const create = { ...JSON.parse(goldenCreate), entityId: id, deviceId: "device.task-trash",
    mutationId: "trash.create", clientCreatedAt: now };
  create.payload.task.id = id;
  async function mutate(operation: string, sequence: number, payload: object) {
    const raw = JSON.stringify({ ...create, operation, deviceSequence: sequence,
      mutationId: "trash." + sequence, baseEntityVersion: sequence - 1, payload });
    return applyMutation(env.DB, parseTaskMutation(raw, env.INSTANCE_ID), raw);
  }
  const raw = JSON.stringify(create);
  await applyMutation(env.DB, parseTaskMutation(raw, env.INSTANCE_ID), raw);
  const deleted = await mutate("task.delete", 2, { deletedAt: now });
  expect((await bootstrap(env.DB, true, true, true)).snapshot.tombstones)
    .toContainEqual(expect.objectContaining({ entityId: id, restorable: true }));
  expect((await pullChanges(env.DB, deleted.changeSeq - 1, 10, true, true, true, true, true)).changes)
    .toContainEqual(expect.objectContaining({ entityId: id, payload: expect.objectContaining({ restorable: true }) }));
  const restored = await mutate("task.restore", 3, {});
  expect(await mutate("task.restore", 3, {})).toMatchObject({ outcome: "duplicate" });
  await expect(pullChanges(env.DB, deleted.changeSeq, 10, true, true, true, true))
    .rejects.toMatchObject({ code: "upgrade_required" });
  expect((await pullChanges(env.DB, deleted.changeSeq, 10, true, true, true, true, true)).changes)
    .toContainEqual(expect.objectContaining({ changeSeq: restored.changeSeq,
      payload: expect.objectContaining({ taskTrash: "restored", tasks: [expect.objectContaining({ id, deletedAt: null })] }) }));
  await mutate("task.delete", 4, { deletedAt: now });
  const purged = await mutate("task.purge", 5, {});
  expect((await pullChanges(env.DB, purged.changeSeq - 1, 10, true, true, true, true, true)).changes)
    .toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ taskTrash: "purged" }) }));
  await expect(mutate("task.restore", 6, {})).rejects.toMatchObject({ code: "invalid_transition" });
  expect((await bootstrap(env.DB, true, true, true)).snapshot.tombstones)
    .toContainEqual(expect.objectContaining({ entityId: id, restorable: false }));
});

it("does not compact a deleted parent if its child is restored after candidate selection", async () => {
  const now = new Date().toISOString();
  const parent = "task.compaction-parent", child = "task.compaction-child";
  const deviceId = "device.compaction";
  async function mutate(operation: string, entityId: string, deviceSequence: number, baseEntityVersion: number | null, payload: object) {
    const raw = JSON.stringify({ ...JSON.parse(goldenCreate), operation, entityId, deviceId, deviceSequence,
      mutationId: "compaction." + deviceSequence, baseEntityVersion, payload });
    return applyMutation(env.DB, parseTaskMutation(raw, env.INSTANCE_ID), raw);
  }
  const task = JSON.parse(goldenCreate).payload.task;
  await mutate("task.create", parent, 1, null, { task: { ...task, id: parent } });
  await mutate("task.create", child, 2, null, { task: { ...task, id: child } });
  await env.DB.prepare("UPDATE tasks SET parent_id=?1 WHERE id=?2").bind(parent, child).run();
  await mutate("task.delete", child, 3, 1, { deletedAt: now });
  const deleted = await mutate("task.delete", parent, 4, 1, { deletedAt: now });
  await env.DB.prepare(`INSERT INTO device_checkpoints(instance_id,product,device_id,last_change_seq,updated_at)
    SELECT ?1,'tasks',device_id,?2,?3 FROM device_sequences WHERE 1
    ON CONFLICT(instance_id,product,device_id) DO UPDATE SET last_change_seq=excluded.last_change_seq`)
    .bind(env.INSTANCE_ID, deleted.changeSeq, now).run();
  let restored = false;
  const db = new Proxy(env.DB, { get(target, key) {
    if (key === "batch") return async (statements: D1PreparedStatement[]) => {
      if (!restored) {
        restored = true;
        await mutate("task.restore", child, 5, 2, {});
      }
      return target.batch(statements);
    };
    const value = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const future = new Date(Date.parse(now) + 31 * 86_400_000).toISOString();
  expect((await compact(db, future)).purgedEntityIds).not.toContain(parent);
  expect(restored).toBe(true);
  expect(await env.DB.prepare("SELECT parent_id,deleted_at FROM tasks WHERE id=?1").bind(child).first())
    .toEqual({ parent_id: parent, deleted_at: null });
  expect(await env.DB.prepare("SELECT entity_version FROM tombstones WHERE entity_id=?1").bind(parent).first())
    .toEqual({ entity_version: 2 });
});

let trashDevice = 0;
function mutator(base = "edge") {
  const deviceId = `device.${base}.${++trashDevice}`;
  let sequence = 0;
  return async (operation: string, entityId: string, baseEntityVersion: number | null, payload: object, db: D1Database = env.DB) => {
    const raw = JSON.stringify({ ...JSON.parse(goldenCreate), operation, entityId, deviceId, deviceSequence: sequence + 1,
      mutationId: `${deviceId}.${sequence + 1}`, baseEntityVersion, payload });
    const receipt = await applyMutation(db, parseTaskMutation(raw, env.INSTANCE_ID), raw);
    sequence++;
    return receipt;
  };
}
const newTask = (id: string) => ({ task: { ...JSON.parse(goldenCreate).payload.task, id } });
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
async function acknowledgeAll(checkpoint: number) {
  await env.DB.prepare(`INSERT INTO device_checkpoints(instance_id,product,device_id,last_change_seq,updated_at)
    SELECT ?1,'tasks',device_id,?2,?3 FROM device_sequences WHERE 1
    ON CONFLICT(instance_id,product,device_id) DO UPDATE SET last_change_seq=excluded.last_change_seq`)
    .bind(env.INSTANCE_ID, checkpoint, new Date().toISOString()).run();
}

for (const winner of ["task.restore", "task.purge"]) {
  it(`accepts only ${winner} when it wins a race on one base version`, async () => {
    const id = `task.race.${winner}`, loser = winner === "task.restore" ? "task.purge" : "task.restore";
    const first = mutator(), second = mutator();
    await first("task.create", id, null, newTask(id));
    await first("task.delete", id, 1, { deletedAt: daysAgo(0) });
    let raced = false;
    const db = new Proxy(env.DB, { get(target, key) {
      if (key === "batch") return async (statements: D1PreparedStatement[]) => {
        if (!raced) { raced = true; await first(winner, id, 2, {}); }
        return target.batch(statements);
      };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    await expect(second(loser, id, 2, {}, db)).rejects.toMatchObject({ code: "version_conflict" });
    expect(raced).toBe(true);
    expect(await env.DB.prepare("SELECT deleted_at IS NULL AS live,entity_version FROM tasks WHERE id=?1").bind(id).first())
      .toEqual({ live: winner === "task.restore" ? 1 : 0, entity_version: 3 });
    expect(await env.DB.prepare("SELECT restorable,entity_version FROM tombstones WHERE entity_id=?1").bind(id).first())
      .toEqual(winner === "task.restore" ? null : { restorable: 0, entity_version: 3 });
  });
}

it("rejects a restore after the thirty-day retention has passed", async () => {
  const id = "task.expired", mutate = mutator();
  await mutate("task.create", id, null, newTask(id));
  await mutate("task.delete", id, 1, { deletedAt: daysAgo(31) });
  await expect(mutate("task.restore", id, 2, {})).rejects.toMatchObject({ code: "invalid_transition" });
  expect(await env.DB.prepare("SELECT deleted_at IS NOT NULL AS deleted,entity_version FROM tasks WHERE id=?1").bind(id).first())
    .toEqual({ deleted: 1, entity_version: 2 });
});

it("never offers a provider-linked deletion for restore", async () => {
  const mutate = mutator(), linked = JSON.parse(goldenLinked);
  const id = linked.entityId;
  await mutate("task.create", id, null, linked.payload);
  const deleted = await mutate("task.delete", id, 1, { deletedAt: daysAgo(0) });
  expect((await bootstrap(env.DB, true, true, true)).snapshot.tombstones)
    .toContainEqual(expect.objectContaining({ entityId: id, restorable: false }));
  const change = (await pullChanges(env.DB, deleted.changeSeq - 1, 1, true, true, true, true, true)).changes[0];
  expect(change).toMatchObject({ entityId: id, operation: "task.deleted" });
  expect(change.payload).not.toHaveProperty("restorable");
  await expect(mutate("task.restore", id, 2, {})).rejects.toMatchObject({ code: "invalid_transition" });
});

it("detaches a restored child from a purged or expired parent but keeps one that can still be restored", async () => {
  const mutate = mutator();
  for (const state of ["purged", "expired", "trashed"]) {
    const parent = `task.parent.${state}`, child = `task.child.${state}`;
    for (const id of [parent, child]) await mutate("task.create", id, null, newTask(id));
    await env.DB.prepare("UPDATE tasks SET parent_id=?1 WHERE id=?2").bind(parent, child).run();
    await mutate("task.delete", child, 1, { deletedAt: daysAgo(0) });
    await mutate("task.delete", parent, 1, { deletedAt: daysAgo(state === "expired" ? 31 : 0) });
    if (state === "purged") await mutate("task.purge", parent, 2, {});
    const restored = await mutate("task.restore", child, 2, {});
    const parentId = state === "trashed" ? parent : null;
    expect(await env.DB.prepare("SELECT parent_id,deleted_at FROM tasks WHERE id=?1").bind(child).first())
      .toEqual({ parent_id: parentId, deleted_at: null });
    expect((await pullChanges(env.DB, restored.changeSeq - 1, 1, true, true, true, true, true)).changes[0])
      .toMatchObject({ payload: { taskTrash: "restored", tasks: [{ id: child, parentId }] } });
  }
});

it("compacts purged content without waiting for retention, once every device has passed the purge", async () => {
  const purged = "task.compact-purged", kept = "task.compact-kept", mutate = mutator();
  for (const id of [purged, kept]) {
    await mutate("task.create", id, null, newTask(id));
    await mutate("task.delete", id, 1, { deletedAt: daysAgo(0) });
  }
  const purge = await mutate("task.purge", purged, 2, {});
  const now = new Date(Date.now() + 1000).toISOString();
  await acknowledgeAll(purge.changeSeq - 1);
  expect((await compact(env.DB, now)).purgedEntityIds).not.toContain(purged);
  await acknowledgeAll(purge.changeSeq);
  const compacted = (await compact(env.DB, now)).purgedEntityIds;
  expect(compacted).toContain(purged);
  expect(compacted).not.toContain(kept);
  expect(await env.DB.prepare("SELECT id FROM tasks WHERE id=?1").bind(purged).first()).toBeNull();
  // A device that starts from an older checkpoint still receives the deletion and the purge.
  expect((await pullChanges(env.DB, purge.changeSeq - 1, 1, true, true, true, true, true)).changes[0])
    .toMatchObject({ entityId: purged, payload: { taskTrash: "purged", tasks: [] } });
  await expect(mutate("task.restore", purged, 3, {})).rejects.toMatchObject({ code: "invalid_transition" });
});

it("lets a device that never sent a change catch up from an old checkpoint after compaction", async () => {
  const id = "task.compact-reader", mutate = mutator();
  const created = await mutate("task.create", id, null, newTask(id));
  const reader = "device.read-only", now = new Date(Date.now() + 1000).toISOString();
  await env.DB.prepare(`INSERT INTO device_checkpoints(instance_id,product,device_id,last_change_seq,updated_at)
    VALUES(?1,'tasks',?2,?3,?4)`).bind(env.INSTANCE_ID, reader, created.changeSeq, now).run();
  await mutate("task.delete", id, 1, { deletedAt: daysAgo(0) });
  const purge = await mutate("task.purge", id, 2, {});
  await acknowledgeAll(purge.changeSeq);
  expect((await compact(env.DB, now)).purgedEntityIds).toContain(id);

  // Only devices that sent a change hold compaction back, so the feed itself must stay complete.
  for (const checkpoint of [created.changeSeq, created.changeSeq - 1]) {
    const changes = (await pullChanges(env.DB, checkpoint, 10, true, true, true, true, true)).changes
      .filter(change => change.entityId === id);
    expect(changes.map(change => change.operation))
      .toEqual([...(checkpoint < created.changeSeq ? ["task.created"] : []), "task.deleted", "workspace.changed"]);
    expect(changes.at(-1)).toMatchObject({ entityVersion: 3, payload: { taskTrash: "purged", tasks: [] } });
  }
  const { snapshot } = await bootstrap(env.DB, true, true, true);
  expect(JSON.stringify([snapshot.tasks, snapshot.tombstones])).not.toContain(id);
});

it("refuses bulk edits of a deleted task and keeps its labels and limits after a restore", async () => {
  const now = new Date().toISOString(), deviceId = "device.bulk-trash";
  const id = "task.bulk-trash", parent = "task.bulk-trash-parent", label = "label.bulk-trash";
  let sequence = 0;
  async function mutate(operation: string, entityId: string, baseEntityVersion: number | null, payload: object) {
    const next = sequence + 1;
    const raw = JSON.stringify({ ...JSON.parse(goldenCreate), operation, entityId, deviceId, deviceSequence: next,
      mutationId: "bulk-trash." + next, baseEntityVersion, clientCreatedAt: now, payload });
    const receipt = await applyMutation(env.DB, parseTaskMutation(raw, env.INSTANCE_ID), raw);
    sequence = next;
    return receipt;
  }
  const task = JSON.parse(goldenCreate).payload.task;
  for (const entity of [id, parent]) await mutate("task.create", entity, null, { task: { ...task, id: entity } });
  await env.DB.prepare("INSERT INTO labels(id,name) VALUES(?1,'Bulk trash')").bind(label).run();
  await mutate("task.patch", id, 1, { fields: {}, labelIds: [label], priorLabelBound: 0 });
  await mutate("task.delete", parent, 1, { deletedAt: now });
  await expect(mutate("task.patch", id, 2, { fields: {}, parentId: parent })).rejects.toMatchObject({ code: "version_conflict" });
  await mutate("task.delete", id, 2, { deletedAt: now });
  for (const payload of [{ fields: {}, labelIds: [], priorLabelBound: 1 }, { fields: {}, parentId: null }, { fields: { priority: 1 } }])
    await expect(mutate("task.patch", id, 3, payload)).rejects.toBeInstanceOf(ContractError);
  await mutate("task.restore", id, 3, {});
  const labels = () => env.DB.prepare("SELECT label_id FROM task_labels WHERE task_id=?1").bind(id).all();
  expect((await labels()).results).toEqual([{ label_id: label }]);
  await expect(mutate("task.patch", id, 4, { fields: {}, labelIds: [], priorLabelBound: 0 })).rejects.toMatchObject({ code: "version_conflict" });
  await mutate("task.patch", id, 4, { fields: {}, labelIds: [], priorLabelBound: 1 });
  expect((await labels()).results).toEqual([]);
});
