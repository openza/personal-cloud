import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { bootstrap, compact } from "../src/bootstrap.ts";
import { pullChanges } from "../src/change-pull.ts";
import { applyMutation } from "../src/mutation-apply.ts";
import { parseTaskMutation } from "../src/protocol.ts";
import goldenCreate from "./fixtures/valid-task-create.json?raw";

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
