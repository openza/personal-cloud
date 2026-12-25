import {workspaceOperations,type WorkspaceMutation} from "./workspace-protocol.ts";
import {applyWorkspaceMutation} from "./workspace-mutations.ts";
import type { TaskMutation, TaskRelationshipMutation } from "./protocol.ts";
import { isRevokedDevice, revokedDevice } from "./device-access.ts";
import { DailyQuotaError } from "./daily-quota.ts";
import { applyTaskCreate } from "./task-create.ts";
import { applyTaskOpenzaFieldsUpdate } from "./task-title-update.ts";
import { applyTaskComplete } from "./task-complete.ts";
import { applyTaskReopen } from "./task-reopen.ts";
import { applyTaskProviderObservedReopen } from "./task-provider-observed-reopen.ts";
import { applySourceTakeover, applySourceUnlink, applyTaskProviderObservedCompletion } from "./provider-observation.ts";
import { applyTaskDelete } from "./task-delete.ts";
import { applyTaskRelationship } from "./task-relationships.ts";
import { applyExternalCommandCancel, applyExternalCommandResult, applySourceRefresh } from "./source-lifecycle.ts";

// Observations and source.unlink ask the connected app for nothing, so every paired desktop may send them.
// source.takeover makes the sender the computer that talks to the connected app, so it needs provider access.
export function mutationCapability(mutation: TaskMutation): "desktop_sync" | "provider_bridge" {
  return mutation.operation.startsWith("provider.") && mutation.operation!=="provider.intent.request" || (mutation.operation==="task.createRich"&&Boolean("source" in mutation.payload && mutation.payload.source)) || ((mutation.operation==="task.create" || mutation.operation==="task.createHistoricalCompletion")&&Boolean("source" in mutation.payload && mutation.payload.source)) || mutation.operation === "source.refreshSnapshot" || mutation.operation === "source.takeover" || mutation.operation.startsWith("externalCommand.")
    ? "provider_bridge" : "desktop_sync";
}

// Access is checked before a handler starts, so a request can still be in flight when its device is
// revoked. This statement opens the handler's own transaction: it writes nothing for a paired device
// or a Web replica, and violates the guard's CHECK for a revoked one, which rolls everything back.
function refuseRevokedSender(db: D1Database, mutation: TaskMutation): D1Database {
  return {
    prepare: (sql: string) => db.prepare(sql),
    batch: async (statements: D1PreparedStatement[]) => (await db.batch([
      db.prepare("INSERT INTO workspace_guards(id,valid) SELECT ?1,0 FROM devices WHERE device_id=?2 AND revoked_at IS NOT NULL")
        .bind(`${mutation.mutationId}:sender`, mutation.deviceId), ...statements])).slice(1),
  } as unknown as D1Database;
}

// Single and sequential batch endpoints share the exact existing handlers.
export async function applyMutation(db: D1Database, mutation: TaskMutation, raw: string, options:{fanoutBound?:number;ownerSession?:boolean}={}) {
  try { return await dispatchMutation(refuseRevokedSender(db, mutation), mutation, raw, options); }
  catch (error) {
    if (error instanceof DailyQuotaError) throw error;
    // Handlers report a failed guard as a conflict; a revoked sender must see the real reason.
    if (await isRevokedDevice(db, mutation.deviceId).catch(() => false)) throw revokedDevice();
    throw error;
  }
}

async function dispatchMutation(db: D1Database, mutation: TaskMutation, raw: string, options:{fanoutBound?:number;ownerSession?:boolean}) {
  if(workspaceOperations.includes(mutation.operation as any)) return applyWorkspaceMutation(db,mutation as WorkspaceMutation,raw,options);
  if (mutation.operation === "task.create") return applyTaskCreate(db, mutation, raw);
  if (mutation.operation === "task.createHistoricalCompletion") return applyTaskCreate(db, mutation, raw);
  if (mutation.operation === "task.complete") return applyTaskComplete(db, mutation, raw, {writeBound: options.fanoutBound});
  if (mutation.operation === "task.reopen") return applyTaskReopen(db, mutation, raw, {writeBound: options.fanoutBound});
  if (mutation.operation === "task.providerObservedReopen") return applyTaskProviderObservedReopen(db, mutation, raw);
  if (mutation.operation === "task.providerObservedCompletion") return applyTaskProviderObservedCompletion(db, mutation, raw);
  if (mutation.operation === "source.unlink") return applySourceUnlink(db, mutation, raw);
  if (mutation.operation === "source.takeover") return applySourceTakeover(db, mutation, raw);
  if (mutation.operation === "task.delete") return applyTaskDelete(db, mutation, raw);
  if (mutation.operation === "task.updateOpenzaFields") return applyTaskOpenzaFieldsUpdate(db, mutation, raw);
  if (mutation.operation === "source.refreshSnapshot") return applySourceRefresh(db, mutation, raw);
  if (mutation.operation === "externalCommand.cancel") return applyExternalCommandCancel(db, mutation, raw);
  if (mutation.operation === "externalCommand.confirm" || mutation.operation === "externalCommand.reject")
    return applyExternalCommandResult(db, mutation, raw);
  return applyTaskRelationship(db, mutation as TaskRelationshipMutation, raw);
}
