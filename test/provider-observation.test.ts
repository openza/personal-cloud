import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { applyMutation, mutationCapability } from "../src/mutation-apply.ts";
import { parseTaskMutation } from "../src/protocol.ts";
import { claimDelivery } from "../src/provider-delivery.ts";
import worker, { type Env } from "../src/index.ts";
import goldenCreate from "./fixtures/valid-task-create.json?raw";

const hash = "c".repeat(64);
const at = (second: number) => `2026-11-27T12:00:${String(second).padStart(2, "0")}.000Z`;

async function linkedTask(name: string) {
  const deviceId = `device_${name}`, taskId = `local_${name}`;
  let sequence = 0;
  await env.DB.prepare("INSERT INTO devices(device_id,display_name,kind,can_sync,can_bridge_provider,created_at) VALUES(?1,'Synthetic desktop','desktop',1,1,?2)")
    .bind(deviceId, at(0)).run();
  const send = async (operation: string, payload: object, extra: object = {}) => {
    const row = await env.DB.prepare("SELECT entity_version FROM tasks WHERE id=?1").bind(taskId).first<{ entity_version: number }>();
    const raw = JSON.stringify({ protocolVersion: 1, product: "tasks", instanceId: env.INSTANCE_ID, deviceId,
      mutationId: `mutation_${name}_${sequence + 1}`, deviceSequence: sequence + 1, operation, entityId: taskId,
      baseEntityVersion: row?.entity_version ?? null, payload, clientCreatedAt: at(1), ...extra });
    const receipt = await applyMutation(env.DB, parseTaskMutation(raw, env.INSTANCE_ID), raw);
    sequence++;
    return { receipt, raw };
  };
  const task = { ...JSON.parse(goldenCreate).payload.task, id: taskId, title: "Synthetic old title", createdAt: at(0) };
  await send("task.create", { task });
  await env.DB.prepare(`INSERT INTO source_descriptors(task_id,integration_kind,external_id_hash,source_title,refreshed_at) VALUES(?1,'todoist',?2,'Synthetic source title',?3)`)
    .bind(taskId, hash.slice(0, 64 - name.length) + name.replace(/[^a-f]/g, "a").padEnd(name.length, "a"), at(5)).run();
  const source = await env.DB.prepare("SELECT external_id_hash FROM source_descriptors WHERE task_id=?1").bind(taskId).first<{ external_id_hash: string }>();
  await env.DB.prepare("UPDATE tasks SET source_owner_device_id=?1 WHERE id=?2").bind(deviceId, taskId).run();
  return { deviceId, taskId, send, sourceHash: source!.external_id_hash,
    state: () => env.DB.prepare("SELECT completion_state,completed_at,entity_version FROM tasks WHERE id=?1").bind(taskId).first(),
    command: () => env.DB.prepare("SELECT command,state,error_code FROM external_commands WHERE task_id=?1").bind(taskId).first(),
    lastChange: async (changeSeq: number) => {
      const row = await env.DB.prepare("SELECT operation,entity_id AS entityId,payload_json FROM changes WHERE change_seq=?1")
        .bind(changeSeq).first<{ operation: string; entityId: string; payload_json: string }>();
      return { operation: row!.operation, entityId: row!.entityId, payload: JSON.parse(row!.payload_json) };
    } };
}

describe.sequential("provider observations", () => {
  it("completes a task the provider completed without asking the provider to do anything", async () => {
    const task = await linkedTask("observed_done");
    const { receipt, raw } = await task.send("task.providerObservedCompletion", { completedAt: at(8), observedAt: at(10) });
    expect(receipt).toMatchObject({ outcome: "accepted", entityVersion: 2 });
    expect(await task.state()).toEqual({ completion_state: "completed", completed_at: at(8), entity_version: 2 });
    expect(await task.command()).toBeNull();
    const change = await task.lastChange(receipt.changeSeq);
    expect(change).toMatchObject({ operation: "workspace.changed", entityId: task.taskId });
    expect(JSON.stringify(change)).toContain('"completionState":"completed"');
    expect(await applyMutation(env.DB, parseTaskMutation(raw, env.INSTANCE_ID), raw))
      .toMatchObject({ outcome: "duplicate", changeSeq: receipt.changeSeq });
    const again = await task.send("task.providerObservedCompletion", { completedAt: at(9), observedAt: at(12) });
    expect(again.receipt).toMatchObject({ outcome: "accepted", entityVersion: 2 });
    expect(await task.state()).toMatchObject({ completed_at: at(8) });
    // The next ordinary change continues the device sequence after a no-change receipt.
    await task.send("task.providerObservedReopen", { observedAt: at(20) });
    expect(await task.state()).toMatchObject({ completion_state: "open", completed_at: null });
  });

  it("keeps a newer reopen instead of an older observed completion", async () => {
    const task = await linkedTask("observed_race");
    await task.send("task.complete", { completedAt: at(6) });
    await task.send("task.reopen", { reopenedAt: at(7) });
    expect(await task.command()).toMatchObject({ command: "reopen", state: "pending_desktop" });
    const before = await task.state();
    // Far in the future: only the waiting reopen can stop it.
    await task.send("task.providerObservedCompletion", { completedAt: at(8), observedAt: "2099-01-01T00:00:00.000Z" });
    expect(await task.state()).toEqual(before);
    await env.DB.prepare("UPDATE external_commands SET state='confirmed',updated_at=?2 WHERE task_id=?1").bind(task.taskId, at(9)).run();
    await task.send("task.providerObservedCompletion", { completedAt: at(8), observedAt: at(10) });
    expect(await task.state()).toEqual(before);
    await task.send("task.providerObservedCompletion", { completedAt: at(30), observedAt: "2099-01-01T00:00:00.000Z" });
    expect(await task.state()).toMatchObject({ completion_state: "completed", completed_at: at(30) });
    expect(await task.command()).toMatchObject({ command: "reopen", state: "confirmed" });
  });

  it.each(["cancelled", "rejected"])("keeps a task open after its reopen was %s until the desktop has seen that reopen", async state => {
    const task = await linkedTask(`reopen_${state}`);
    const seen = (await task.send("task.complete", { completedAt: at(6) })).receipt.entityVersion - 1;
    await task.send("task.reopen", { reopenedAt: at(7) });
    await env.DB.prepare("UPDATE external_commands SET state=?2,updated_at=?3 WHERE task_id=?1").bind(task.taskId, state, at(9)).run();
    const before = await task.state();
    const { requested_change_seq } = (await env.DB.prepare("SELECT requested_change_seq FROM external_commands WHERE task_id=?1").bind(task.taskId).first<{ requested_change_seq: number }>())!;
    const claim = { protocolVersion: 1, product: "tasks", instanceId: env.INSTANCE_ID, claimId: `claim_${state}`, taskId: task.taskId,
      deviceId: task.deviceId, integrationKind: "todoist", externalIdHash: task.sourceHash } as any;
    await expect(claimDelivery(env.DB, { ...claim, requestedChangeSeq: requested_change_seq })).rejects.toMatchObject({ code: "command_superseded", requestState: state });
    await expect(claimDelivery(env.DB, { ...claim, requestedChangeSeq: requested_change_seq + 1 })).rejects.toMatchObject({ code: "command_superseded", requestState: undefined });
    // Another computer never saw the completion or the reopen. It saw the connected app long after both.
    const late = { completedAt: at(6), observedAt: "2099-01-01T00:00:00.000Z" };
    await task.send("task.providerObservedCompletion", late, { baseEntityVersion: seen });
    expect(await task.state()).toEqual(before);
    // A computer that knows about the reopen reports only a completion that came after it.
    await task.send("task.providerObservedCompletion", late);
    expect(await task.state()).toMatchObject({ completion_state: "completed" });
  });

  it("refuses observations of a deleted task and malformed payloads", async () => {
    const task = await linkedTask("observed_bad");
    await expect(task.send("task.providerObservedCompletion", { observedAt: at(10) })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(task.send("source.unlink", { integrationKind: "todoist", externalIdHash: "raw-id", observedAt: at(10) })).rejects.toMatchObject({ code: "invalid_request" });
    await task.send("task.delete", { deletedAt: at(9) });
    await expect(task.send("task.providerObservedCompletion", { completedAt: at(8), observedAt: at(10) })).rejects.toMatchObject({ code: "entity_not_found" });
  });

  it("unlinks a source that is gone and cancels its waiting request", async () => {
    const task = await linkedTask("unlink_gone");
    await env.DB.prepare(`INSERT INTO provider_catalog(id,bridge_device_id,integration_kind,external_id_hash,item_json,entity_version,refreshed_at,created_at,updated_at)
      VALUES('catalog_unlink_gone',?1,'todoist',?2,?3,1,?4,?4,?4)`)
      .bind(task.deviceId, task.sourceHash, JSON.stringify({ available: true, adoptedTaskId: task.taskId }), at(5)).run();
    await task.send("task.complete", { completedAt: at(6) });
    expect(await task.command()).toMatchObject({ state: "pending_desktop" });
    const payload = { integrationKind: "todoist", externalIdHash: task.sourceHash, observedAt: at(10) };
    expect(mutationCapability({ operation: "source.unlink" } as any)).toBe("desktop_sync");

    const stale = await task.send("source.unlink", { ...payload, observedAt: at(4) });
    expect(stale.receipt.entityVersion).toBe(2);
    const other = await task.send("source.unlink", { ...payload, externalIdHash: "d".repeat(64) });
    expect(other.receipt.entityVersion).toBe(2);

    const { receipt } = await task.send("source.unlink", payload);
    expect(receipt.entityVersion).toBe(3);
    expect(await env.DB.prepare("SELECT title,source_owner_device_id,completion_state FROM tasks WHERE id=?1").bind(task.taskId).first())
      .toEqual({ title: "Synthetic source title", source_owner_device_id: null, completion_state: "completed" });
    expect(await env.DB.prepare("SELECT 1 FROM source_descriptors WHERE task_id=?1").bind(task.taskId).first()).toBeNull();
    expect(await task.command()).toEqual({ command: "complete", state: "cancelled", error_code: "missing_source" });
    expect(JSON.parse((await env.DB.prepare("SELECT item_json FROM provider_catalog WHERE id='catalog_unlink_gone'").first<{ item_json: string }>())!.item_json))
      .toEqual({ available: false, adoptedTaskId: null });
    const change = await task.lastChange(receipt.changeSeq);
    expect(change.operation).toBe("workspace.changed");
    expect(JSON.stringify(change)).toContain('"source":null');
    expect(JSON.stringify(change)).toContain('"id":"catalog_unlink_gone"');
  });

  it("does not unlink while a provider request is being delivered", async () => {
    const task = await linkedTask("unlink_busy");
    const { receipt } = await task.send("task.complete", { completedAt: at(6) });
    await env.DB.prepare(`INSERT INTO provider_delivery_claims(claim_id,device_id,task_id,requested_change_seq,command,integration_kind,external_id_hash,state,created_at,started_at)
      VALUES('attempt_unlink_busy',?1,?2,?3,'complete','todoist',?4,'started',?5,?5)`)
      .bind(task.deviceId, task.taskId, receipt.changeSeq, task.sourceHash, at(7)).run();
    await expect(task.send("source.unlink", { integrationKind: "todoist", externalIdHash: task.sourceHash, observedAt: at(10) }))
      .rejects.toMatchObject({ code: "command_busy" });
    expect(await env.DB.prepare("SELECT 1 AS linked FROM source_descriptors WHERE task_id=?1").bind(task.taskId).first()).toEqual({ linked: 1 });

    // Reopening replaces the request, but the completion is still being delivered.
    await task.send("task.reopen", { reopenedAt: at(8) });
    await expect(task.send("source.unlink", { integrationKind: "todoist", externalIdHash: task.sourceHash, observedAt: at(10) }))
      .rejects.toMatchObject({ code: "command_busy" });
    await env.DB.prepare("UPDATE provider_delivery_claims SET state='resolved' WHERE claim_id='attempt_unlink_busy'").run();
    await task.send("source.unlink", { integrationKind: "todoist", externalIdHash: task.sourceHash, observedAt: at(10) });
    expect(await env.DB.prepare("SELECT 1 FROM source_descriptors WHERE task_id=?1").bind(task.taskId).first()).toBeNull();
  });

  it("can send the same unlink again when a delivery started while it was applied", async () => {
    const task = await linkedTask("unlink_race");
    const { receipt } = await task.send("task.complete", { completedAt: at(6) });
    await env.DB.prepare(`INSERT INTO provider_delivery_claims(claim_id,device_id,task_id,requested_change_seq,command,integration_kind,external_id_hash,state,created_at)
      VALUES('attempt_unlink_race',?1,?2,?3,'complete','todoist',?4,'reserved',?5)`)
      .bind(task.deviceId, task.taskId, receipt.changeSeq, task.sourceHash, at(7)).run();
    const raw = JSON.stringify({ protocolVersion: 1, product: "tasks", instanceId: env.INSTANCE_ID, deviceId: task.deviceId,
      mutationId: "mutation_unlink_race", deviceSequence: 3, operation: "source.unlink", entityId: task.taskId, baseEntityVersion: 2,
      payload: { integrationKind: "todoist", externalIdHash: task.sourceHash, observedAt: at(10) }, clientCreatedAt: at(11) });
    const racing = { prepare: (sql: string) => env.DB.prepare(sql), batch: async (statements: D1PreparedStatement[]) => {
      await env.DB.prepare("UPDATE provider_delivery_claims SET state='started',started_at=?1 WHERE claim_id='attempt_unlink_race'").bind(at(10)).run();
      return env.DB.batch(statements);
    } } as unknown as D1Database;
    await expect(applyMutation(racing, parseTaskMutation(raw, env.INSTANCE_ID), raw)).rejects.toMatchObject({ code: "command_busy" });
    await env.DB.prepare("UPDATE provider_delivery_claims SET state='resolved' WHERE claim_id='attempt_unlink_race'").run();
    expect(await applyMutation(env.DB, parseTaskMutation(raw, env.INSTANCE_ID), raw)).toMatchObject({ outcome: "accepted" });
    expect(await env.DB.prepare("SELECT 1 FROM source_descriptors WHERE task_id=?1").bind(task.taskId).first()).toBeNull();
  });

  it("unlinks every integration kind that a source may have", async () => {
    const task = await linkedTask("unlink_kind");
    await env.DB.prepare("UPDATE source_descriptors SET integration_kind='custom/provider' WHERE task_id=?1").bind(task.taskId).run();
    for (const integrationKind of ["", "x".repeat(65)])
      await expect(task.send("source.unlink", { integrationKind, externalIdHash: task.sourceHash, observedAt: at(10) })).rejects.toMatchObject({ code: "invalid_request" });
    await task.send("source.unlink", { integrationKind: "custom/provider", externalIdHash: task.sourceHash, observedAt: at(10) });
    expect(await env.DB.prepare("SELECT 1 FROM source_descriptors WHERE task_id=?1").bind(task.taskId).first()).toBeNull();
  });
});

describe.sequential("a computer paired without permission for connected apps", () => {
  const origin = "https://personal-cloud.local";
  // Real access checks: no test mode.
  const fetchAs = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    worker.fetch(new Request(origin + path, { method: "POST", body: JSON.stringify(body), headers }), { ...env, TEST_MODE: undefined } as unknown as Env);

  async function pairedComputer(name: string) {
    const grant = `pair-${name}-${crypto.randomUUID()}`;
    await env.DB.prepare("INSERT INTO pairing_grants(grant_hash,expires_at,created_at) VALUES(?1,?2,?3)")
      .bind(await digest(grant), new Date(Date.now() + 60_000).toISOString(), new Date().toISOString()).run();
    const paired = await (await fetchAs("/auth/pair", { grant, deviceName: "Synthetic laptop", capabilities: ["desktop_sync"] })).json() as any;
    const token = await (await fetchAs("/auth/device/token", { deviceId: paired.deviceId, refreshCredential: paired.refreshCredential })).json() as any;
    expect(token.capabilities).toEqual(["desktop_sync"]);
    let sequence = 0;
    return async (operation: string, entityId: string, baseEntityVersion: number | null, payload: object) => {
      const mutation = { protocolVersion: 1, product: "tasks", instanceId: env.INSTANCE_ID, deviceId: paired.deviceId,
        mutationId: `mutation_laptop_${name}_${sequence + 1}`, deviceSequence: sequence + 1, operation, entityId, baseEntityVersion, payload, clientCreatedAt: at(11) };
      const response = await fetchAs("/v1/tasks/mutations", mutation, { authorization: `Bearer ${token.accessToken}` });
      if (response.ok) sequence++;
      return response;
    };
  }

  it("may unlink a task that the app no longer has, and nothing more", async () => {
    const task = await linkedTask("unlink_plain");
    const send = await pairedComputer("unlink_plain");
    const link = { integrationKind: "todoist", externalIdHash: task.sourceHash, observedAt: at(10) };
    expect((await send("source.unlink", task.taskId, 1, link)).status).toBe(201);
    expect(await env.DB.prepare("SELECT 1 FROM source_descriptors WHERE task_id=?1").bind(task.taskId).first()).toBeNull();
    expect((await send("task.providerObservedCompletion", task.taskId, 2, { completedAt: at(8), observedAt: at(10) })).status).toBe(201);
  });

  it("still cannot publish a link, answer a request or drop a running one", async () => {
    const task = await linkedTask("unlink_limits");
    const send = await pairedComputer("unlink_limits");
    const { receipt } = await task.send("task.complete", { completedAt: at(6) });
    await env.DB.prepare(`INSERT INTO provider_delivery_claims(claim_id,device_id,task_id,requested_change_seq,command,integration_kind,external_id_hash,state,created_at,started_at)
      VALUES('claim_unlink_limits',?1,?2,?3,'complete','todoist',?4,'started',?5,?5)`)
      .bind(task.deviceId, task.taskId, receipt.changeSeq, task.sourceHash, at(7)).run();
    const busy = await send("source.unlink", task.taskId, 2, { integrationKind: "todoist", externalIdHash: task.sourceHash, observedAt: at(10) });
    expect([busy.status, (await busy.json() as any).error.code]).toEqual([409, "command_busy"]);
    const source = { integrationKind: "todoist", externalIdHash: task.sourceHash, sourceUrl: null, title: "Synthetic", description: null, projectName: null,
      priority: null, plannedOn: null, plannedAt: null, deadlineOn: null, deadlineAt: null, recurrenceRule: null, refreshedAt: at(9) };
    expect((await send("source.refreshSnapshot", task.taskId, null, { source })).status).toBe(401);
    const created = { id: "local_unlink_limits_new", spaceId: "space_default", title: "Synthetic", completionState: "open", workflowStatus: "inbox", createdAt: at(9) };
    expect((await send("task.create", created.id, null, { task: created, source: { ...source, externalIdHash: "e".repeat(64) } })).status).toBe(401);
    expect((await send("externalCommand.reject", task.taskId, null,
      { claimId: "claim_unlink_limits", requestedChangeSeq: receipt.changeSeq, resolvedAt: at(9), errorCode: "provider_rejected" })).status).toBe(401);
    expect(await task.command()).toMatchObject({ state: "pending_desktop" });
  });
});

async function digest(value: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
