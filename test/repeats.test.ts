import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { pullChanges } from "../src/change-pull.ts";
import { applyMutation } from "../src/mutation-apply.ts";
import { parseTaskMutation } from "../src/protocol.ts";
import { nextRoundId } from "../src/repeats.ts";

const weekly = "openza-repeat/1;FREQ=WEEKLY;BYDAY=MO";

/** One device's ordered writes, the way the Web or a computer sends them. */
function device(name: string) {
  let sequence = 0;
  const base = { protocolVersion: 1, product: "tasks", instanceId: env.INSTANCE_ID, deviceId: `device.${name}`,
    clientCreatedAt: "2027-01-04T09:00:00.000Z" };
  let lastRaw = "";
  const send = async function send(operation: string, entityId: string, baseEntityVersion: number | null, payload: object,
    options: { fanoutBound?: number } = {}) {
    sequence++;
    const raw = lastRaw = JSON.stringify({ ...base, mutationId: `${name}.${sequence}`, deviceSequence: sequence, operation, entityId, baseEntityVersion, payload });
    try { return await applyMutation(env.DB, parseTaskMutation(raw, env.INSTANCE_ID), raw, options); }
    catch (error) { sequence--; throw error; }
  };
  return Object.assign(send, { replayLast: () => applyMutation(env.DB, parseTaskMutation(lastRaw, env.INSTANCE_ID), lastRaw) });
}

function richTask(id: string, fields: Record<string, unknown> = {}) {
  return { task: { id, spaceId: "space_default", createdAt: "2027-01-01T09:00:00.000Z", title: "Put the bins out", notes: "Both bins",
    workflowStatus: "next", priority: 2, plannedOn: "2027-01-04", plannedAt: null, deadlineOn: "2027-01-08", deadlineAt: null,
    scheduledStart: null, scheduledEnd: null, durationMinutes: 10, recurrenceRule: weekly, projectId: null, labels: [], ...fields } };
}

async function task(id: string) {
  return env.DB.prepare(`SELECT id,title,notes,completion_state,workflow_status,priority,planned_on,deadline_on,duration_minutes,
      recurrence_rule,parent_id,deleted_at,entity_version FROM tasks WHERE id=?1`).bind(id).first<Record<string, any>>();
}
const labelsOf = async (id: string) => (await env.DB.prepare("SELECT label_id FROM task_labels WHERE task_id=?1 ORDER BY label_id").bind(id)
  .all<{ label_id: string }>()).results.map(row => row.label_id);
const changeFor = (seq: number) => env.DB.prepare("SELECT operation,payload_json FROM changes WHERE change_seq=?1").bind(seq)
  .first<{ operation: string; payload_json: string }>();

describe.sequential("repeating tasks finished on the Web", () => {
  it("names the next round exactly as the desktop does", async () => {
    expect(await nextRoundId("task_round1")).toBe("task_12c417c35c212296e9863ecc5e2f1bd5");
    expect(await nextRoundId("task_round1", 1)).toBe("task_b03a1eafe26c2a32522f71b42700fa14");
  });

  it("makes the next round, its labels and unticked subtask copies in the same change", async () => {
    const send = device("web-finish"), round = "task.repeat-finish";
    await send("label.put", "label.bins", null, { label: { name: "Bins", spaceId: null, allowRemoval: false } });
    await send("task.createRich", round, null, richTask(round, { labels: [{ id: "label.bins", name: "Bins" }] }));
    for (const [id, title] of [["task.repeat-finish-a", "Green bin"], ["task.repeat-finish-b", "Black bin"]] as const) {
      await send("task.createRich", id, null, richTask(id, { title, plannedOn: null, deadlineOn: null, recurrenceRule: null, durationMinutes: null }));
      await send("task.patch", id, 1, { fields: {}, parentId: round });
    }
    await send("task.complete", "task.repeat-finish-a", 2, { completedAt: "2027-01-04T08:00:00.000Z" });

    const receipt = await send("task.complete", round, 1, { completedAt: "2027-01-04T09:00:00.000Z", completedOn: "2027-01-04" });
    expect(receipt).toMatchObject({ outcome: "accepted", entityId: round, entityVersion: 2 });
    const nextId = await nextRoundId(round);
    expect(await task(nextId)).toMatchObject({ title: "Put the bins out", notes: "Both bins", completion_state: "open", workflow_status: "next",
      priority: 2, planned_on: "2027-01-11", deadline_on: "2027-01-15", duration_minutes: 10, recurrence_rule: weekly, parent_id: null, entity_version: 1 });
    expect(await labelsOf(nextId)).toEqual(["label.bins"]);
    const copies = (await env.DB.prepare("SELECT id,title,completion_state,parent_id,planned_on FROM tasks WHERE parent_id=?1 ORDER BY title")
      .bind(nextId).all()).results;
    expect(copies).toEqual([
      { id: await nextRoundId("task.repeat-finish-b"), title: "Black bin", completion_state: "open", parent_id: nextId, planned_on: null },
      { id: await nextRoundId("task.repeat-finish-a"), title: "Green bin", completion_state: "open", parent_id: nextId, planned_on: null },
    ]);
    const change = await changeFor(receipt.changeSeq);
    expect(change!.operation).toBe("workspace.changed");
    const records = JSON.parse(change!.payload_json).tasks;
    expect(records.map((t: any) => t.id).sort()).toEqual([round, nextId, ...copies.map(c => c.id)].sort());
    expect(records.find((t: any) => t.id === round)).toMatchObject({ completionState: "completed", entityVersion: 2 });

    // Desktops read it as an ordinary workspace change.
    const pulled = await pullChanges(env.DB, receipt.changeSeq - 1, 1, true, true, true, true, true);
    expect(pulled.changes[0]).toMatchObject({ operation: "workspace.changed", entityId: round });

    // A lost reply is retried with the same envelope: nothing new is made.
    expect(await send.replayLast()).toMatchObject({ outcome: "duplicate" });
    expect((await env.DB.prepare("SELECT count(*) AS n FROM tasks WHERE parent_id IS NULL AND id IN (?1,?2)").bind(round, nextId).first())!.n).toBe(2);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM tasks WHERE id=?1").bind(await nextRoundId(round, 1)).first())!.n).toBe(0);
  });

  it("takes back an untouched next round on reopen, and a later finish uses a fresh ID", async () => {
    const send = device("web-undo"), round = "task.repeat-undo";
    await send("task.createRich", round, null, richTask(round));
    await send("task.createRich", "task.repeat-undo-sub", null, richTask("task.repeat-undo-sub", { plannedOn: null, deadlineOn: null, recurrenceRule: null }));
    await send("task.patch", "task.repeat-undo-sub", 1, { fields: {}, parentId: round });
    await send("task.complete", round, 1, { completedAt: "2027-01-04T09:00:00.000Z", completedOn: "2027-01-04" });
    const first = await nextRoundId(round), firstCopy = await nextRoundId("task.repeat-undo-sub");
    expect(await task(first)).toMatchObject({ deleted_at: null });

    const reopened = await send("task.reopen", round, 2, { reopenedAt: "2027-01-04T09:01:00.000Z", takeBackNextRound: true });
    expect(await task(round)).toMatchObject({ completion_state: "open", recurrence_rule: weekly, entity_version: 3 });
    for (const id of [first, firstCopy]) {
      expect(await task(id)).toMatchObject({ deleted_at: expect.any(String), entity_version: 2 });
      expect(await env.DB.prepare("SELECT restorable FROM tombstones WHERE entity_id=?1").bind(id).first()).toEqual({ restorable: 0 });
    }
    const records = JSON.parse((await changeFor(reopened.changeSeq))!.payload_json).tasks;
    expect(records.map((t: any) => [t.id, t.deletedAt !== null]).sort()).toEqual([[first, true], [firstCopy, true], [round, false]].sort());

    await send("task.complete", round, 3, { completedAt: "2027-01-04T10:00:00.000Z", completedOn: "2027-01-04" });
    expect(await task(await nextRoundId(round, 1))).toMatchObject({ planned_on: "2027-01-11", completion_state: "open", deleted_at: null });
    expect(await task(await nextRoundId("task.repeat-undo-sub", 1))).toMatchObject({ parent_id: await nextRoundId(round, 1) });
  });

  it("keeps a next round that was changed, and reopens the round anyway", async () => {
    const send = device("web-keep"), round = "task.repeat-keep";
    await send("task.createRich", round, null, richTask(round));
    await send("task.complete", round, 1, { completedAt: "2027-01-04T09:00:00.000Z", completedOn: "2027-01-04" });
    const next = await nextRoundId(round);
    await send("task.patch", next, 1, { fields: { title: "Put the bins out early" } });
    await send("task.reopen", round, 2, { reopenedAt: "2027-01-04T09:05:00.000Z", takeBackNextRound: true });
    expect(await task(round)).toMatchObject({ completion_state: "open" });
    expect(await task(next)).toMatchObject({ title: "Put the bins out early", deleted_at: null, completion_state: "open" });
  });

  it("leaves desktop completions to the desktop, which makes its own next round", async () => {
    const send = device("desktop-plain"), round = "task.repeat-desktop";
    await send("task.createRich", round, null, richTask(round));
    const receipt = await send("task.complete", round, 1, { completedAt: "2027-01-04T09:00:00.000Z" });
    expect((await changeFor(receipt.changeSeq))!.operation).toBe("task.completed");
    expect(await task(await nextRoundId(round))).toBeNull();
    // Reopening without asking takes nothing back either.
    const next = await nextRoundId(round);
    await send("task.createRich", next, null, richTask(next, { plannedOn: "2027-01-11", deadlineOn: "2027-01-15" }));
    await send("task.reopen", round, 2, { reopenedAt: "2027-01-04T09:05:00.000Z" });
    expect(await task(next)).toMatchObject({ deleted_at: null });
  });

  it("makes only one next round when a computer already made it", async () => {
    const desktop = device("both-desktop"), web = device("both-web"), round = "task.repeat-both";
    await desktop("task.createRich", round, null, richTask(round));
    // The computer finished it offline and has sent only its next round so far.
    const next = await nextRoundId(round);
    await desktop("task.createRich", next, null, richTask(next, { plannedOn: "2027-01-11", deadlineOn: "2027-01-15" }));
    await web("task.complete", round, 1, { completedAt: "2027-01-05T09:00:00.000Z", completedOn: "2027-01-05" });
    expect(await task(next)).toMatchObject({ planned_on: "2027-01-11", entity_version: 1, deleted_at: null });
    expect(await task(await nextRoundId(round, 1))).toBeNull();
    // The computer's own completion now meets a finished round, which it settles quietly.
    await expect(desktop("task.complete", round, 1, { completedAt: "2027-01-04T09:00:00.000Z" })).rejects.toMatchObject({ code: "version_conflict" });
  });

  it("stops after the last counted round and ignores repeats Openza did not write", async () => {
    const send = device("web-ends");
    await send("task.createRich", "task.repeat-last", null, richTask("task.repeat-last", { recurrenceRule: "openza-repeat/1;FREQ=DAILY;COUNT=1" }));
    await send("task.complete", "task.repeat-last", 1, { completedAt: "2027-01-04T09:00:00.000Z", completedOn: "2027-01-04" });
    expect(await task(await nextRoundId("task.repeat-last"))).toBeNull();

    await send("task.createRich", "task.repeat-count", null, richTask("task.repeat-count", { recurrenceRule: "openza-repeat/1;FREQ=DAILY;COUNT=3" }));
    await send("task.complete", "task.repeat-count", 1, { completedAt: "2027-01-04T09:00:00.000Z", completedOn: "2027-01-04" });
    expect(await task(await nextRoundId("task.repeat-count"))).toMatchObject({ planned_on: "2027-01-05", deadline_on: "2027-01-09",
      recurrence_rule: "openza-repeat/1;FREQ=DAILY;COUNT=2" });

    await send("task.createRich", "task.repeat-opaque", null, richTask("task.repeat-opaque", { recurrenceRule: "every monday" }));
    await send("task.complete", "task.repeat-opaque", 1, { completedAt: "2027-01-04T09:00:00.000Z", completedOn: "2027-01-04" });
    expect(await task(await nextRoundId("task.repeat-opaque"))).toBeNull();

    // A late finish gives one next round after today, not a backlog.
    await send("task.createRich", "task.repeat-late", null, richTask("task.repeat-late", { recurrenceRule: "openza-repeat/1;FREQ=DAILY", plannedOn: "2026-12-20", deadlineOn: null }));
    await send("task.complete", "task.repeat-late", 1, { completedAt: "2026-12-24T09:00:00.000Z", completedOn: "2026-12-24" });
    expect(await task(await nextRoundId("task.repeat-late"))).toMatchObject({ planned_on: "2026-12-25" });
  });

  it("refuses a completion whose next round would cost more than the page reserved, writing nothing", async () => {
    const send = device("web-bound"), round = "task.repeat-bound";
    await send("task.createRich", round, null, richTask(round));
    await send("task.createRich", "task.repeat-bound-sub", null, richTask("task.repeat-bound-sub", { recurrenceRule: null }));
    await send("task.patch", "task.repeat-bound-sub", 1, { fields: {}, parentId: round });
    await expect(send("task.complete", round, 1, { completedAt: "2027-01-04T09:00:00.000Z", completedOn: "2027-01-04" }, { fanoutBound: 1 }))
      .rejects.toMatchObject({ code: "fanout_bound_exceeded" });
    expect(await task(round)).toMatchObject({ completion_state: "open", entity_version: 1 });
    expect(await task(await nextRoundId(round))).toBeNull();
    await send("task.complete", round, 1, { completedAt: "2027-01-04T09:00:00.000Z", completedOn: "2027-01-04" }, { fanoutBound: 2 });
    expect(await task(await nextRoundId(round))).toMatchObject({ completion_state: "open" });
  });

  it("validates the new fields", async () => {
    const send = device("web-invalid");
    await send("task.createRich", "task.repeat-invalid", null, richTask("task.repeat-invalid"));
    for (const completedOn of ["2027-02-30", "4 Jan", 20270104, null])
      await expect(send("task.complete", "task.repeat-invalid", 1, { completedAt: "2027-01-04T09:00:00.000Z", completedOn })).rejects.toMatchObject({ code: "invalid_request" });
    await send("task.complete", "task.repeat-invalid", 1, { completedAt: "2027-01-04T09:00:00.000Z" });
    await expect(send("task.reopen", "task.repeat-invalid", 2, { reopenedAt: "2027-01-04T09:00:00.000Z", takeBackNextRound: false })).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("leaves an archived project off the next round and refuses an archived Space clearly", async () => {
    const send = device("web-archived"), round = "task.repeat-archived";
    await send("project.put", "project.repeat-old", null, { project: { spaceId: "space_default", name: "Old", description: null, color: null, icon: null,
      parentId: null, sortOrder: 0, status: "active", isFavorite: false, createdAt: "2027-01-01T09:00:00.000Z" } });
    await send("task.createRich", round, null, richTask(round, { projectId: "project.repeat-old" }));
    await env.DB.prepare("UPDATE projects SET status='archived' WHERE id='project.repeat-old'").run();
    await send("task.complete", round, 1, { completedAt: "2027-01-04T09:00:00.000Z", completedOn: "2027-01-04" });
    expect(await env.DB.prepare("SELECT project_id,workflow_status FROM tasks WHERE id=?1").bind(await nextRoundId(round)).first())
      .toEqual({ project_id: null, workflow_status: "next" });

    await send("space.put", "space.repeat-old", null, { space: { name: "Old space", color: null, icon: null, sortOrder: 9, isArchived: false, createdAt: "2027-01-01T09:00:00.000Z" } });
    await send("task.createRich", "task.repeat-space", null, richTask("task.repeat-space", { spaceId: "space.repeat-old" }));
    await env.DB.prepare("UPDATE spaces SET is_archived=1 WHERE id='space.repeat-old'").run();
    await expect(send("task.complete", "task.repeat-space", 1, { completedAt: "2027-01-04T09:00:00.000Z", completedOn: "2027-01-04" }))
      .rejects.toMatchObject({ code: "invalid_transition" });
    expect(await task("task.repeat-space")).toMatchObject({ completion_state: "open" });
  });

  it("takes back only the round this one made, within what the page reserved", async () => {
    const send = device("web-lineage"), round = "task.repeat-lineage";
    await send("task.createRich", round, null, richTask(round));
    await send("task.complete", round, 1, { completedAt: "2027-01-04T09:00:00.000Z", completedOn: "2027-01-04" });
    const next = await nextRoundId(round);
    // Too little reserved: the round reopens and the next one stays.
    await send("task.reopen", round, 2, { reopenedAt: "2027-01-04T09:01:00.000Z", takeBackNextRound: true }, { fanoutBound: 0 });
    expect(await task(next)).toMatchObject({ deleted_at: null });

    // A task that merely sits at the derived ID, with another title, is not taken back.
    const other = "task.repeat-impostor", otherNext = await nextRoundId(other);
    await send("task.createRich", other, null, richTask(other));
    await send("task.createRich", otherNext, null, richTask(otherNext, { title: "Something else" }));
    await send("task.complete", other, 1, { completedAt: "2027-01-04T09:00:00.000Z" });
    await send("task.reopen", other, 2, { reopenedAt: "2027-01-04T09:01:00.000Z", takeBackNextRound: true });
    expect(await task(otherNext)).toMatchObject({ title: "Something else", deleted_at: null });
  });
});
