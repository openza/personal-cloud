import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { applyMutation, mutationCapability } from "../src/mutation-apply.ts";
import { parseTaskMutation } from "../src/protocol.ts";
import goldenCreate from "./fixtures/valid-task-create.json?raw";

const at = (second: number) => `2026-12-25T12:00:${String(second).padStart(2, "0")}.000Z`;

async function device(deviceId: string, bridge = 1) {
  await env.DB.prepare("INSERT INTO devices(device_id,display_name,kind,can_sync,can_bridge_provider,created_at) VALUES(?1,'Synthetic desktop','desktop',1,?2,?3)")
    .bind(deviceId, bridge, at(0)).run();
  let sequence = 0;
  return {
    deviceId,
    revoke: () => env.DB.prepare("UPDATE devices SET revoked_at=?2 WHERE device_id=?1").bind(deviceId, at(30)).run(),
    send: async (operation: string, entityId: string, payload: object) => {
      const row = await env.DB.prepare("SELECT entity_version FROM tasks WHERE id=?1").bind(entityId).first<{ entity_version: number }>();
      const raw = JSON.stringify({ protocolVersion: 1, product: "tasks", instanceId: env.INSTANCE_ID, deviceId,
        mutationId: `mutation_${deviceId}_${sequence + 1}`, deviceSequence: sequence + 1, operation, entityId,
        baseEntityVersion: row?.entity_version ?? null, payload, clientCreatedAt: at(1) });
      const receipt = await applyMutation(env.DB, parseTaskMutation(raw, env.INSTANCE_ID), raw);
      sequence++;
      return receipt;
    },
  };
}

// A task that the old computer added from Todoist, with its catalog entry, as the Worker keeps them.
async function linkedTask(name: string, owner: Awaited<ReturnType<typeof device>> | null) {
  const taskId = `local_${name}`;
  const hash = Array.from(new TextEncoder().encode(name)).map(b => (b % 16).toString(16)).join("").padEnd(64, "a").slice(0, 64);
  const creator = owner ?? await device(`device_creator_${name}`);
  const task = { ...JSON.parse(goldenCreate).payload.task, id: taskId, title: "Synthetic task", createdAt: at(0) };
  await creator.send("task.create", taskId, { task });
  await env.DB.prepare("INSERT INTO source_descriptors(task_id,integration_kind,external_id_hash,source_title,refreshed_at) VALUES(?1,'todoist',?2,'Synthetic source',?3)")
    .bind(taskId, hash, at(5)).run();
  await env.DB.prepare("UPDATE tasks SET source_owner_device_id=?1 WHERE id=?2").bind(owner?.deviceId ?? null, taskId).run();
  if (owner) {
    await env.DB.prepare(`INSERT INTO provider_catalog(id,bridge_device_id,scope_id,integration_kind,external_id_hash,item_json,entity_version,refreshed_at,created_at,updated_at)
      VALUES(?1,?2,NULL,'todoist',?3,?4,1,?5,?5,?5)`)
      .bind(`catalog_${name}`, owner.deviceId, hash, JSON.stringify({ available: true, adoptedTaskId: taskId, labelNames: [], projectChoices: [],
        source: { integrationKind: "todoist", externalIdHash: hash, title: "Synthetic source" } }), at(5)).run();
  }
  return {
    taskId, hash, payload: { integrationKind: "todoist", externalIdHash: hash },
    owner: async () => (await env.DB.prepare("SELECT source_owner_device_id AS owner FROM tasks WHERE id=?1").bind(taskId).first<{ owner: string | null }>())!.owner,
    catalog: () => env.DB.prepare("SELECT external_id_hash AS hash,json_extract(item_json,'$.available') AS available FROM provider_catalog WHERE id=?1")
      .bind(`catalog_${name}`).first<{ hash: string; available: number }>(),
  };
}

async function change(changeSeq: number) {
  const row = await env.DB.prepare("SELECT payload_json FROM changes WHERE change_seq=?1").bind(changeSeq).first<{ payload_json: string }>();
  return JSON.parse(row!.payload_json);
}

describe.sequential("source takeover", () => {
  it("needs provider access", () => {
    expect(mutationCapability({ operation: "source.takeover" } as any)).toBe("provider_bridge");
  });

  it("moves the source of a live task from a revoked computer and frees its catalog entry", async () => {
    const old = await device("device_takeover_old"), fresh = await device("device_takeover_new");
    const task = await linkedTask("moved", old);
    await old.revoke();
    const receipt = await fresh.send("source.takeover", task.taskId, task.payload);
    expect(receipt).toMatchObject({ outcome: "accepted", entityVersion: 2 });
    expect(await task.owner()).toBe(fresh.deviceId);
    const catalog = await task.catalog();
    expect(catalog!.hash).not.toBe(task.hash);
    expect(catalog!.available).toBe(0);
    const published = await change(receipt.changeSeq);
    expect(published.tasks[0]).toMatchObject({ id: task.taskId, sourceOwnerDeviceId: fresh.deviceId });
    expect(published.catalog[0]).toMatchObject({ id: "catalog_moved", available: false, adoptedTaskId: null });
    expect(published.catalog[0].source.externalIdHash).not.toBe(task.hash);
    // The new computer may now publish this source itself.
    const allowed = await env.DB.prepare(`SELECT NOT EXISTS(SELECT 1 FROM provider_catalog WHERE integration_kind='todoist' AND external_id_hash=?1 AND bridge_device_id<>?2) AS free`)
      .bind(task.hash, fresh.deviceId).first<{ free: number }>();
    expect(allowed!.free).toBe(1);
  });

  it("never takes a source from an active computer", async () => {
    const old = await device("device_active_old"), fresh = await device("device_active_new");
    const task = await linkedTask("active", old);
    const receipt = await fresh.send("source.takeover", task.taskId, task.payload);
    expect(receipt).toMatchObject({ outcome: "accepted", entityVersion: 1 });
    expect(await task.owner()).toBe(old.deviceId);
    expect((await task.catalog())!.hash).toBe(task.hash);
  });

  it("leaves a task without a recorded owner, and a wrong source, unchanged", async () => {
    const fresh = await device("device_unowned_new");
    const unowned = await linkedTask("unowned", null);
    await fresh.send("source.takeover", unowned.taskId, unowned.payload);
    expect(await unowned.owner()).toBeNull();

    const old = await device("device_wrong_old");
    const task = await linkedTask("wrong", old);
    await old.revoke();
    await fresh.send("source.takeover", task.taskId, { integrationKind: "todoist", externalIdHash: "f".repeat(64) });
    await fresh.send("source.takeover", task.taskId, { integrationKind: "microsoft_todo", externalIdHash: task.hash });
    expect(await task.owner()).toBe(old.deviceId);
  });

  it("waits while the old computer's delivery has started, and cancels one that can never start", async () => {
    const old = await device("device_started_old"), fresh = await device("device_started_new");
    const task = await linkedTask("started", old);
    await old.send("task.complete", task.taskId, { completedAt: at(8) });
    const request = await env.DB.prepare("SELECT requested_change_seq AS seq FROM external_commands WHERE task_id=?1").bind(task.taskId).first<{ seq: number }>();
    await env.DB.prepare(`INSERT INTO provider_delivery_claims(claim_id,task_id,requested_change_seq,device_id,command,integration_kind,external_id_hash,state,created_at,started_at)
      VALUES('claim_started',?1,?2,?3,'complete','todoist',?4,'started',?5,?5)`).bind(task.taskId, request!.seq, old.deviceId, task.hash, at(9)).run();
    await old.revoke();
    await fresh.send("source.takeover", task.taskId, task.payload);
    expect(await task.owner()).toBe(old.deviceId);

    await env.DB.prepare("UPDATE provider_delivery_claims SET state='reserved',started_at=NULL WHERE claim_id='claim_started'").run();
    await fresh.send("source.takeover", task.taskId, task.payload);
    expect(await task.owner()).toBe(fresh.deviceId);
    expect(await env.DB.prepare("SELECT state FROM provider_delivery_claims WHERE claim_id='claim_started'").first()).toEqual({ state: "cancelled" });
    // The request still waits, now for the new computer.
    expect(await env.DB.prepare("SELECT state FROM external_commands WHERE task_id=?1").bind(task.taskId).first()).toEqual({ state: "pending_desktop" });
  });

  it("refuses a computer without provider access and a malformed hash", async () => {
    const old = await device("device_noaccess_old"), viewer = await device("device_noaccess_viewer", 0);
    const task = await linkedTask("noaccess", old);
    await old.revoke();
    await viewer.send("source.takeover", task.taskId, task.payload);
    expect(await task.owner()).toBe(old.deviceId);
    await expect(viewer.send("source.takeover", task.taskId, { integrationKind: "todoist", externalIdHash: "raw-id" }))
      .rejects.toMatchObject({ code: "invalid_request" });
  });

  it("lets exactly one of two computers take over", async () => {
    const old = await device("device_race_old"), first = await device("device_race_a"), second = await device("device_race_b");
    const task = await linkedTask("race", old);
    await old.revoke();
    await Promise.all([first.send("source.takeover", task.taskId, task.payload), second.send("source.takeover", task.taskId, task.payload)]);
    expect([first.deviceId, second.deviceId]).toContain(await task.owner());
    const changes = await env.DB.prepare("SELECT COUNT(*) AS n FROM changes WHERE entity_id=?1 AND mutation_id IN(?2,?3)")
      .bind(task.taskId, `mutation_${first.deviceId}_1`, `mutation_${second.deviceId}_1`).first<{ n: number }>();
    expect(changes!.n).toBe(1);
  });

  it("is advertised in the health response", async () => {
    const worker = (await import("../src/index.ts")).default;
    const response = await worker.fetch(new Request("https://cloud.example/health"), env as any);
    expect((await response.json() as any).capabilities.sourceTakeover)
      .toEqual({ protocolVersion: 1, candidatesPath: "/v1/provider/takeover-candidates" });
  });

  it("offers a computer exactly the tasks it may take over", async () => {
    const worker = (await import("../src/index.ts")).default;
    const read = async (deviceId: string, query = "") => worker.fetch(new Request(`https://cloud.example/v1/provider/takeover-candidates${query}`,
      { headers: { "x-openza-test-device": deviceId } }), env as any);
    const gone = await device("device_offer_gone"), active = await device("device_offer_active"), fresh = await device("device_offer_new");
    const offered = await linkedTask("offer_gone", gone);
    const kept = await linkedTask("offer_active", active);
    await gone.revoke();
    const body = await (await read(fresh.deviceId)).json() as any;
    const ids = body.candidates.map((c: any) => c.taskId);
    expect(ids).toContain(offered.taskId);
    expect(ids).not.toContain(kept.taskId);
    expect(body.candidates.find((c: any) => c.taskId === offered.taskId)).toEqual({ taskId: offered.taskId, integrationKind: "todoist", externalIdHash: offered.hash });
    expect(body.nextCursor).toBeNull();
    // The cursor continues after a task ID, and nothing is offered once it is taken over.
    expect(((await (await read(fresh.deviceId, `?cursor=${offered.taskId}`)).json()) as any).candidates.map((c: any) => c.taskId)).not.toContain(offered.taskId);
    await fresh.send("source.takeover", offered.taskId, offered.payload);
    expect(((await (await read(fresh.deviceId)).json()) as any).candidates.map((c: any) => c.taskId)).not.toContain(offered.taskId);
    expect((await read(fresh.deviceId, "?other=1")).status).toBe(400);
  });
});
