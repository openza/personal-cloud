import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { bootstrap } from "../src/bootstrap.ts";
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
