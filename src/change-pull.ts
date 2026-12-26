import { ContractError } from "./protocol.ts";
import {maximumSyncResponseBytes,utf8Bytes,oversizedResponse} from './workspace-paging.ts';
export type TaskCreatedChange = {
  protocolVersion: 1;
  product: "tasks";
  changeSeq: number;
  mutationId: string;
  operation: "task.created";
  entityKind: "task";
  entityId: string;
  entityVersion: 1;
  payload: {
    task: {
      id: string;
      spaceId: string;
      title: string;
      completionState: "open" | "completed";
      completedAt?: string | null;
      workflowStatus: "inbox";
      createdAt: string;
    };
  };
  serverAcceptedAt: string;
};

export type TaskTitleUpdatedChange = {
  protocolVersion: 1;
  product: "tasks";
  changeSeq: number;
  mutationId: string;
  operation: "task.updatedOpenzaFields";
  entityKind: "task";
  entityId: string;
  entityVersion: number;
  payload: {
    task: {
      id: string;
      title: string;
    };
  };
  serverAcceptedAt: string;
};

export type TaskWorkflowStatusUpdatedChange = {
  protocolVersion: 1;
  product: "tasks";
  changeSeq: number;
  mutationId: string;
  operation: "task.updatedOpenzaFields";
  entityKind: "task";
  entityId: string;
  entityVersion: number;
  payload: {
    task: {
      id: string;
      workflowStatus: "none" | "inbox" | "next" | "waiting" | "someday";
    };
  };
  serverAcceptedAt: string;
};

export type TaskPriorityUpdatedChange = {
  protocolVersion: 1;
  product: "tasks";
  changeSeq: number;
  mutationId: string;
  operation: "task.updatedOpenzaFields";
  entityKind: "task";
  entityId: string;
  entityVersion: number;
  payload: {
    task: {
      id: string;
      priority: 1 | 2 | 3 | 4;
    };
  };
  serverAcceptedAt: string;
};

export type TaskPlannedOnUpdatedChange = {
  protocolVersion: 1;
  product: "tasks";
  changeSeq: number;
  mutationId: string;
  operation: "task.updatedOpenzaFields";
  entityKind: "task";
  entityId: string;
  entityVersion: number;
  payload: { task: { id: string; plannedOn: string | null } };
  serverAcceptedAt: string;
};

export type TaskPlannedAtUpdatedChange = {
  protocolVersion: 1;
  product: "tasks";
  changeSeq: number;
  mutationId: string;
  operation: "task.updatedOpenzaFields";
  entityKind: "task";
  entityId: string;
  entityVersion: number;
  payload: { task: { id: string; plannedAt: string | null } };
  serverAcceptedAt: string;
};

export type TaskNotesUpdatedChange = {
  protocolVersion: 1; product: "tasks"; changeSeq: number; mutationId: string;
  operation: "task.updatedOpenzaFields"; entityKind: "task"; entityId: string; entityVersion: number;
  payload: { task: { id: string; notes: string | null } }; serverAcceptedAt: string;
};

export type TaskDeadlineOnUpdatedChange = {
  protocolVersion: 1; product: "tasks"; changeSeq: number; mutationId: string;
  operation: "task.updatedOpenzaFields"; entityKind: "task"; entityId: string; entityVersion: number;
  payload: { task: { id: string; deadlineOn: string | null } }; serverAcceptedAt: string;
};

export type TaskCompletedChange = {
  protocolVersion: 1;
  product: "tasks";
  changeSeq: number;
  mutationId: string;
  operation: "task.completed";
  entityKind: "task";
  entityId: string;
  entityVersion: number;
  payload: {
    task: {
      id: string;
      completionState: "completed";
      completedAt: string;
    };
  };
  serverAcceptedAt: string;
};

export type TaskReopenedChange = {
  protocolVersion: 1;
  product: "tasks";
  changeSeq: number;
  mutationId: string;
  operation: "task.reopened";
  entityKind: "task";
  entityId: string;
  entityVersion: number;
  payload: {
    task: {
      id: string;
      completionState: "open";
      completedAt: null;
    };
  };
  serverAcceptedAt: string;
};

export type TaskDeletedChange = {
  protocolVersion: 1; product: "tasks"; changeSeq: number; mutationId: string;
  operation: "task.deleted"; entityKind: "task"; entityId: string; entityVersion: number;
  payload: { task: { id: string; deletedAt: string }; restorable?: true }; serverAcceptedAt: string;
};

export type TaskRelationshipChange = {
  protocolVersion: 1; product: "tasks"; changeSeq: number; mutationId: string;
  operation: "task.projectSet" | "task.moved" | "task.labelAdded" | "task.labelRemoved" | "task.parentSet";
  entityKind: "task"; entityId: string; entityVersion: number;
  payload: { task: Record<string, unknown> & { id: string } }; serverAcceptedAt: string;
};

export type TaskSourceRefreshedChange = {
  protocolVersion: 1; product: "tasks"; changeSeq: number; mutationId: string;
  operation: "task.updatedOpenzaFields"; entityKind: "task"; entityId: string; entityVersion: number;
  payload: { task: { id: string; source: Record<string, unknown> } }; serverAcceptedAt: string;
};

export type TaskExternalCommandChanged = {
  protocolVersion: 1; product: "tasks"; changeSeq: number; mutationId: string;
  operation: "task.updatedOpenzaFields"; entityKind: "task"; entityId: string; entityVersion: number;
  payload: { task: { id: string; externalCommand: {
    command: "complete" | "reopen"; state: "pending_desktop" | "confirmed" | "rejected" | "cancelled"; errorCode: string | null;
    requestedChangeSeq?: number;
  } } }; serverAcceptedAt: string;
};

export type TaskChange =
  TaskCreatedChange | TaskTitleUpdatedChange | TaskWorkflowStatusUpdatedChange | TaskPriorityUpdatedChange |
  TaskPlannedOnUpdatedChange | TaskPlannedAtUpdatedChange | TaskNotesUpdatedChange | TaskDeadlineOnUpdatedChange |
  TaskCompletedChange | TaskReopenedChange | TaskDeletedChange | TaskRelationshipChange |
  TaskSourceRefreshedChange | TaskExternalCommandChanged | WorkspaceChange;

export type WorkspaceChange={protocolVersion:1;product:"tasks";changeSeq:number;mutationId:string;operation:"workspace.changed";entityKind:"workspace";entityId:string;entityVersion:number;payload:Record<string,unknown>;serverAcceptedAt:string};

export type ChangePage = {
  protocolVersion: 1;
  product: "tasks";
  changes: TaskChange[];
  nextCheckpoint: number;
  hasMore?:boolean;
};

type ChangeRow = {
  protocol_version: number;
  product: string;
  change_seq: number;
  mutation_id: string;
  operation: string;
  entity_kind: string;
  entity_id: string;
  entity_version: number;
  payload_json: string;
  restorable_delete: number;
  server_accepted_at: string;
};

export async function pullChanges(db: D1Database, after: number, limit: number,workspace=false,paged=false,labelSpaces=false,projectMove=false,taskTrash=false,checklistOrder=false,reminders=false): Promise<ChangePage> {
  const result = await db.prepare(`
    WITH candidates AS (
      SELECT change_seq,length(CAST(payload_json AS BLOB)) AS payload_bytes FROM changes WHERE product='tasks' AND change_seq>?1 ORDER BY change_seq LIMIT ?2
    ), budget AS (
      SELECT *,row_number() OVER(ORDER BY change_seq) AS ordinal,count(*) OVER() AS candidate_count,
        sum(payload_bytes+1024) OVER(ORDER BY change_seq) AS cumulative_bytes
      FROM candidates
    ) SELECT c.protocol_version,c.product,c.change_seq,c.mutation_id,c.operation,c.entity_kind,
      c.entity_id,c.entity_version,c.payload_json,c.server_accepted_at,c.restorable_delete,b.candidate_count
      FROM budget b JOIN changes c ON c.change_seq=b.change_seq
      WHERE b.ordinal<=?3 AND (b.cumulative_bytes<=?4 OR b.ordinal=1) ORDER BY c.change_seq
  `).bind(after, limit+1,limit,maximumSyncResponseBytes-256).all<ChangeRow&{candidate_count:number}>();

  if(!workspace&&result.results.some(row=>row.operation==="workspace.changed"))throw new ContractError("upgrade_required","This change requires workspace v1; do not advance the checkpoint.");
  if(!projectMove&&result.results.some(row=>row.operation==='workspace.changed'&&
    dbProjectMovePayload(row.payload_json)))throw new ContractError('upgrade_required','This change requires project move support; do not advance the checkpoint.');
  if(!taskTrash&&result.results.some(row=>row.operation==='workspace.changed'&&JSON.parse(row.payload_json).taskTrash))
    throw new ContractError('upgrade_required','This change requires Recently deleted support; do not advance the checkpoint.');
  const changes = result.results.map(row=>toChange(row,taskTrash,checklistOrder,reminders));
  if(!labelSpaces&&changes.some(change=>change.operation==='workspace.changed'&&Object.hasOwn(change.payload,'labels')))
    throw new ContractError('upgrade_required','This change requires label spaces; do not advance the checkpoint.');
  const page:ChangePage={
    protocolVersion: 1,
    product: "tasks",
    changes,
    nextCheckpoint: changes.at(-1)?.changeSeq ?? after,
  };
  const hasMore=(result.results[0]?.candidate_count??0)>changes.length;
  if(paged)page.hasMore=hasMore;
  if(utf8Bytes(page)>maximumSyncResponseBytes){if(paged)oversizedResponse();throw new ContractError('upgrade_required','This workspace requires bounded sync paging.');}
  if(!paged&&changes.length<Math.min(limit,result.results[0]?.candidate_count??0))throw new ContractError('upgrade_required','This workspace requires bounded sync paging.');
  return page;
}

// Stored task records carry checklistOrder from schema 32 on and the reminder from schema 33 on. Readers that
// did not ask never see those keys; readers that did see them on every record, null for older records.
function optionalFields(task:unknown,checklistOrder:boolean,reminders:boolean):unknown{
  if(!task||typeof task!=='object'||Array.isArray(task))throw new Error("Invalid workspace payload.");
  const {checklistOrder:order=null,reminderAt=null,reminderHandledAt=null,...record}=task as Record<string,unknown>;
  if(order!==null&&!Number.isSafeInteger(order)||[reminderAt,reminderHandledAt].some(value=>value!==null&&typeof value!=='string'))throw new Error("Invalid workspace payload.");
  return {...record,...(checklistOrder?{checklistOrder:order}:{}),...(reminders?{reminderAt,reminderHandledAt}:{})};
}

function dbProjectMovePayload(json:string):boolean{return JSON.parse(json).projectMove===true;}

function toChange(row: ChangeRow,taskTrash:boolean,checklistOrder:boolean,reminders:boolean): TaskChange {
  if(row.operation==="workspace.changed"&&row.entity_kind==="workspace"&&row.protocol_version===1&&row.product==="tasks"&&Number.isSafeInteger(row.entity_version)&&row.entity_version>0){const {projectMove,taskTrash,...stored}=JSON.parse(row.payload_json),keys=Object.keys(stored).sort().join(",");if((projectMove!==undefined&&projectMove!==true)||(taskTrash!==undefined&&taskTrash!=='restored'&&taskTrash!=='purged')||!["catalog,intents,projects,routes,spaces,tasks","catalog,intents,projects,routes,scopes,spaces,tasks","catalog,intents,labels,projects,routes,scopes,spaces,tasks"].includes(keys)||Object.values(stored).some(v=>!Array.isArray(v)))throw new Error("Invalid workspace payload.");const payload={...stored,tasks:stored.tasks.map((task:unknown)=>optionalFields(task,checklistOrder,reminders)),scopes:stored.scopes??[],...(taskTrash?{taskTrash}:{})};return {protocolVersion:1,product:"tasks",changeSeq:row.change_seq,mutationId:row.mutation_id,operation:"workspace.changed",entityKind:"workspace",entityId:row.entity_id,entityVersion:row.entity_version,payload,serverAcceptedAt:row.server_accepted_at};}
  if (row.protocol_version !== 1 || row.product !== "tasks" || row.entity_kind !== "task" ||
      !Number.isSafeInteger(row.entity_version) || row.entity_version <= 0) {
    throw new Error("The stored change is outside the Tasks change contract.");
  }

  const common = {
    protocolVersion: 1 as const,
    product: "tasks" as const,
    changeSeq: row.change_seq,
    mutationId: row.mutation_id,
    entityKind: "task" as const,
    entityId: row.entity_id,
    entityVersion: row.entity_version,
    serverAcceptedAt: row.server_accepted_at,
  };

  if (row.operation === "task.created" && row.entity_version === 1) {
    return {
      ...common,
      operation: "task.created",
      entityVersion: 1,
      payload: JSON.parse(row.payload_json) as TaskCreatedChange["payload"],
    };
  }
  if (row.operation === "task.updatedOpenzaFields") {
    const payload = parseOpenzaFieldsUpdatePayload(row.payload_json, row.entity_id);
    if ("title" in payload.task) {
      return {
        ...common,
        operation: "task.updatedOpenzaFields",
        payload: payload as TaskTitleUpdatedChange["payload"],
      };
    }
    if ("workflowStatus" in payload.task) {
      return {
        ...common,
        operation: "task.updatedOpenzaFields",
        payload: payload as TaskWorkflowStatusUpdatedChange["payload"],
      };
    }
    if ("plannedOn" in payload.task) {
      return {
        ...common,
        operation: "task.updatedOpenzaFields",
        payload: payload as TaskPlannedOnUpdatedChange["payload"],
      };
    }
    if ("plannedAt" in payload.task) {
      return {
        ...common,
        operation: "task.updatedOpenzaFields",
        payload: payload as TaskPlannedAtUpdatedChange["payload"],
      };
    }
    if ("notes" in payload.task) {
      return { ...common, operation: "task.updatedOpenzaFields", payload: payload as TaskNotesUpdatedChange["payload"] };
    }
    if ("deadlineOn" in payload.task) {
      return { ...common, operation: "task.updatedOpenzaFields", payload: payload as TaskDeadlineOnUpdatedChange["payload"] };
    }
    if ("source" in payload.task) {
      return { ...common, operation: "task.updatedOpenzaFields", payload: payload as TaskSourceRefreshedChange["payload"] };
    }
    if ("externalCommand" in payload.task) {
      return { ...common, operation: "task.updatedOpenzaFields", payload: payload as TaskExternalCommandChanged["payload"] };
    }
    return {
      ...common,
      operation: "task.updatedOpenzaFields",
      payload: payload as TaskPriorityUpdatedChange["payload"],
    };
  }
  if (row.operation === "task.completed" && row.entity_version > 1) {
    return {
      ...common,
      operation: "task.completed",
      payload: parseCompletedPayload(row.payload_json, row.entity_id),
    };
  }
  if (row.operation === "task.reopened" && row.entity_version > 1) {
    return {
      ...common,
      operation: "task.reopened",
      payload: parseReopenedPayload(row.payload_json, row.entity_id),
    };
  }
  if (row.operation === "task.deleted" && row.entity_version > 1) {
    const payload=parseDeletedPayload(row.payload_json,row.entity_id);
    if(taskTrash&&row.restorable_delete===1)payload.restorable=true;
    return { ...common, operation: "task.deleted", payload };
  }
  if (["task.projectSet", "task.moved", "task.labelAdded", "task.labelRemoved", "task.parentSet"].includes(row.operation) && row.entity_version > 1) {
    const payload = JSON.parse(row.payload_json) as unknown;
    if (!isExactObject(payload, ["task"]) || payload.task === null || typeof payload.task !== "object" ||
        Array.isArray(payload.task) || (payload.task as Record<string, unknown>).id !== row.entity_id) {
      throw new Error("The stored task relationship payload is invalid.");
    }
    return { ...common, operation: row.operation as TaskRelationshipChange["operation"], payload: payload as TaskRelationshipChange["payload"] };
  }
  throw new Error("The stored change operation is outside the Tasks change contract.");
}

function parseDeletedPayload(json: string, expectedEntityId: string): TaskDeletedChange["payload"] {
  const value = JSON.parse(json) as unknown;
  if (!isExactObject(value, ["task"]) || !isExactObject(value.task, ["deletedAt", "id"]) ||
      value.task.id !== expectedEntityId || !isTimestamp(value.task.deletedAt))
    throw new Error("The stored task deletion payload is invalid.");
  return value as TaskDeletedChange["payload"];
}

function parseReopenedPayload(json: string, expectedEntityId: string): TaskReopenedChange["payload"] {
  const value = JSON.parse(json) as unknown;
  if (!isExactObject(value, ["task"]) ||
      !isExactObject(value.task, ["completedAt", "completionState", "id"]) ||
      value.task.id !== expectedEntityId || value.task.completionState !== "open" ||
      value.task.completedAt !== null) {
    throw new Error("The stored task reopening payload is invalid.");
  }
  return value as TaskReopenedChange["payload"];
}

function parseCompletedPayload(json: string, expectedEntityId: string): TaskCompletedChange["payload"] {
  const value = JSON.parse(json) as unknown;
  if (!isExactObject(value, ["task"]) ||
      !isExactObject(value.task, ["completedAt", "completionState", "id"]) ||
      value.task.id !== expectedEntityId || value.task.completionState !== "completed" ||
      typeof value.task.completedAt !== "string") {
    throw new Error("The stored task completion payload is invalid.");
  }
  return value as TaskCompletedChange["payload"];
}

function parseOpenzaFieldsUpdatePayload(
  json: string,
  expectedEntityId: string,
): TaskTitleUpdatedChange["payload"] |
   TaskWorkflowStatusUpdatedChange["payload"] |
   TaskPriorityUpdatedChange["payload"] |
   TaskPlannedOnUpdatedChange["payload"] |
   TaskPlannedAtUpdatedChange["payload"] |
   TaskNotesUpdatedChange["payload"] |
   TaskDeadlineOnUpdatedChange["payload"] |
   TaskSourceRefreshedChange["payload"] |
   TaskExternalCommandChanged["payload"] {
  const value = JSON.parse(json) as unknown;
  if (!isExactObject(value, ["task"]) || value.task === null || typeof value.task !== "object" ||
      Array.isArray(value.task) || (value.task as Record<string, unknown>).id !== expectedEntityId) {
    throw new Error("The stored Openza fields update payload is invalid.");
  }
  if (isExactObject(value.task, ["id", "title"]) && typeof value.task.title === "string") {
    return value as TaskTitleUpdatedChange["payload"];
  }
  if (isExactObject(value.task, ["id", "workflowStatus"]) &&
      isWorkflowStatus(value.task.workflowStatus)) {
    return value as TaskWorkflowStatusUpdatedChange["payload"];
  }
  if (isExactObject(value.task, ["id", "priority"]) && isPriority(value.task.priority)) {
    return value as TaskPriorityUpdatedChange["payload"];
  }
  if (isExactObject(value.task, ["id", "plannedOn"]) &&
      (value.task.plannedOn === null || isDate(value.task.plannedOn))) {
    return value as TaskPlannedOnUpdatedChange["payload"];
  }
  if (isExactObject(value.task, ["id", "plannedAt"]) &&
      (value.task.plannedAt === null || isTimestamp(value.task.plannedAt))) {
    return value as TaskPlannedAtUpdatedChange["payload"];
  }
  if (isExactObject(value.task, ["id", "notes"]) &&
      (value.task.notes === null || typeof value.task.notes === "string")) {
    return value as TaskNotesUpdatedChange["payload"];
  }
  if (isExactObject(value.task, ["id", "deadlineOn"]) &&
      (value.task.deadlineOn === null || isDate(value.task.deadlineOn))) {
    return value as TaskDeadlineOnUpdatedChange["payload"];
  }
  if (isExactObject(value.task, ["id", "source"]) && value.task.source !== null &&
      typeof value.task.source === "object" && !Array.isArray(value.task.source)) {
    return value as TaskSourceRefreshedChange["payload"];
  }
  if (isExactObject(value.task, ["externalCommand", "id"]) &&
      (isExactObject(value.task.externalCommand, ["command", "errorCode", "state"]) ||
       (isExactObject(value.task.externalCommand, ["command", "errorCode", "requestedChangeSeq", "state"]) &&
        Number.isSafeInteger(value.task.externalCommand.requestedChangeSeq) && (value.task.externalCommand.requestedChangeSeq as number)>0)) &&
      (value.task.externalCommand.command === "complete" || value.task.externalCommand.command === "reopen") &&
      (value.task.externalCommand.state === "confirmed" || value.task.externalCommand.state === "rejected" || value.task.externalCommand.state === "cancelled" ||
       (value.task.externalCommand.state === "pending_desktop" && "requestedChangeSeq" in value.task.externalCommand)) &&
      (value.task.externalCommand.errorCode === null || typeof value.task.externalCommand.errorCode === "string")) {
    return value as TaskExternalCommandChanged["payload"];
  }
  throw new Error("The stored Openza fields update payload is invalid.");
}

function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString() === value;
}

function isPriority(value: unknown): value is TaskPriorityUpdatedChange["payload"]["task"]["priority"] {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

function isWorkflowStatus(value: unknown): value is TaskWorkflowStatusUpdatedChange["payload"]["task"]["workflowStatus"] {
  return value === "none" || value === "inbox" || value === "next" || value === "waiting" || value === "someday";
}

function isExactObject(value: unknown, keys: string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}
