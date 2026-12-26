// Openza's own repeating tasks, for completions and reopenings that ask the cloud to look after
// the next round (the Web sends `completedOn` and `takeBackNextRound`). The desktop app makes and
// takes back its own next rounds, so its plain task.complete and task.reopen are unchanged.
//
// IDs follow the desktop exactly: a round's next round, and each subtask copy, get an ID worked out
// from the round (or subtask) they come from. A round finished on the Web and on a computer
// therefore names the same next round, and the desktop settles the duplicate quietly.
import {ContractError} from "./protocol.ts";
import {formatRepeatRule,nextRoundDates,nextRoundId,parseRepeatRule,ruleForNextRound} from "../public/repeat-rule.js";
export {nextRoundId};

export const repeatsCapability = {protocolVersion: 1} as const;
/** Tasks plus label links one completion may create: a bound on the D1 writes it can cost. */
export const maxNextRoundWrites = 200;
const idAttempts = 8;

type TaskRow = {
  id: string; space_id: string; project_id: string | null; parent_id: string | null; title: string;
  notes: string | null; priority: number; workflow_status: string; completion_state: string;
  planned_on: string | null; planned_at: string | null; deadline_on: string | null; deadline_at: string | null;
  duration_minutes: number | null; recurrence_rule: string | null; created_at: string; entity_version: number;
  deleted_at: string | null; source_owner_device_id: string | null; has_source: number; reminder_at: string | null;
};
type IdUse = "free" | "active" | "used";

const taskColumns = `t.id,t.space_id,t.project_id,t.parent_id,t.title,t.notes,t.priority,t.workflow_status,t.completion_state,
  t.planned_on,t.planned_at,t.deadline_on,t.deadline_at,t.duration_minutes,t.recurrence_rule,t.created_at,t.entity_version,
  t.deleted_at,t.source_owner_device_id,t.reminder_at,EXISTS(SELECT 1 FROM source_descriptors sd WHERE sd.task_id=t.id) AS has_source`;

async function readTask(db: D1Database, id: string): Promise<TaskRow | null> {
  return db.prepare(`SELECT ${taskColumns} FROM tasks t WHERE t.id=?1 AND t.deleted_at IS NULL`).bind(id).first<TaskRow>();
}

/** Live subtasks at every level, parents before children, siblings by creation time then ID. */
async function readDescendants(db: D1Database, rootId: string): Promise<TaskRow[]> {
  const rows = (await db.prepare(`WITH RECURSIVE tree(id) AS (
      SELECT id FROM tasks WHERE parent_id=?1 AND deleted_at IS NULL
      UNION SELECT t.id FROM tasks t JOIN tree x ON t.parent_id=x.id WHERE t.deleted_at IS NULL)
    SELECT ${taskColumns} FROM tasks t WHERE t.id IN (SELECT id FROM tree)`).bind(rootId).all<TaskRow>()).results;
  const children = new Map<string, TaskRow[]>();
  for (const row of rows) children.set(row.parent_id!, [...children.get(row.parent_id!) ?? [], row]);
  const ordered: TaskRow[] = [], queue = [rootId], seen = new Set([rootId]);
  while (queue.length) {
    const parent = queue.shift()!;
    const kids = (children.get(parent) ?? []).sort((a, b) =>
      a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    for (const kid of kids) if (!seen.has(kid.id)) { seen.add(kid.id); ordered.push(kid); queue.push(kid.id); }
  }
  return ordered;
}

/** Whether each ID is free for a new task. A deleted ID is never used again. */
async function readIdUses(db: D1Database, ids: string[]): Promise<Map<string, {use: IdUse; parentId: string | null; version: number | null}>> {
  const rows = (await db.prepare(`SELECT j.value AS id,t.id IS NOT NULL AS present,t.deleted_at,t.parent_id,t.entity_version,
      EXISTS(SELECT 1 FROM tombstones ts WHERE ts.entity_id=j.value) AS tombstoned,
      EXISTS(SELECT 1 FROM changes c WHERE c.entity_id=j.value AND c.operation='task.deleted') AS deleted
    FROM json_each(?1) j LEFT JOIN tasks t ON t.id=j.value`).bind(JSON.stringify(ids)).all<{
      id: string; present: number; deleted_at: string | null; parent_id: string | null; entity_version: number | null; tombstoned: number; deleted: number;
    }>()).results;
  return new Map(rows.map(row => [row.id, {
    use: row.present ? (row.deleted_at === null ? "active" : "used") : row.tombstoned || row.deleted ? "used" : "free",
    parentId: row.parent_id, version: row.entity_version,
  }]));
}

const isOpenzaRepeat = (task: TaskRow) => !task.has_source && task.source_owner_device_id === null && parseRepeatRule(task.recurrence_rule) !== null;
const utcDay = (moment: string | null) => moment === null ? null : moment.slice(0, 10);
// The next round keeps the reminder's time on its new date. The Worker does not know the person's time
// zone, so it moves whole days, which keeps the clock time everywhere the clocks do not change in between.
function movedReminder(reminderAt: string | null, from: string | null, to: string | null): string | null {
  if (reminderAt === null || from === null || to === null) return null;
  const moved = new Date(Date.parse(reminderAt) + Date.parse(to) - Date.parse(from)).toISOString();
  // Years outside 0000-9999 are written with a sign, which is not a timestamp here.
  return /^\d{4}-/.test(moved) ? moved : null;
}
const randomTaskId = () => "task_" + crypto.randomUUID().replaceAll("-", "");

async function candidates(id: string) {
  return Promise.all(Array.from({length: idAttempts}, (_, attempt) => nextRoundId(id, attempt)));
}

export type RepeatWrites = {statements: D1PreparedStatement[]; taskIds: string[]};

/**
 * What finishing `roundId` on `completedOn` adds: the next round, its label links and unticked
 * copies of every subtask. Null when the task is not an Openza repeat, the repeat has ended, or
 * the next round already exists. Statements join the completion's own D1 batch.
 */
export async function planNextRound(db: D1Database, roundId: string, completedOn: string, mutationId: string,
  now: string, writeBound?: number): Promise<RepeatWrites | null> {
  const round = await readTask(db, roundId);
  if (!round || !isOpenzaRepeat(round)) return null;
  const rule = parseRepeatRule(round.recurrence_rule)!;
  const dates = nextRoundDates(rule, {
    plannedOn: round.planned_on ?? utcDay(round.planned_at), deadlineOn: round.deadline_on ?? utcDay(round.deadline_at),
  }, completedOn);
  if (!dates) return null;

  // The next round can only live where new tasks can: an archived Space cannot take it, and a
  // deleted or archived project is left off, so the round stays in its list without it.
  const place = await db.prepare(`SELECT
      EXISTS(SELECT 1 FROM spaces WHERE id=?1 AND deleted_at IS NULL AND is_archived=0) AS space_ok,
      ?2 IS NULL OR EXISTS(SELECT 1 FROM projects WHERE id=?2 AND space_id=?1 AND deleted_at IS NULL AND status<>'archived') AS project_ok`)
    .bind(round.space_id, round.project_id).first<{space_ok: number; project_ok: number}>();
  if (!place?.space_ok)
    throw new ContractError("invalid_transition", "This task's Space is archived. Restore the Space to finish this repeating task.");
  const projectId = place.project_ok ? round.project_id : null;
  const descendants = await readDescendants(db, roundId);
  const roundIds = await candidates(roundId);
  const copyIds = new Map<string, string[]>();
  for (const source of descendants) copyIds.set(source.id, await candidates(source.id));
  const uses = await readIdUses(db, [...roundIds, ...[...copyIds.values()].flat()]);

  let nextId: string | null = null;
  for (const id of roundIds) {
    const use = uses.get(id)!.use;
    if (use === "active") return null; // Already made, for example by a computer that finished this round too.
    if (use === "free") { nextId = id; break; }
  }
  nextId ??= randomTaskId();

  const newIds = new Map<string, string>([[roundId, nextId]]);
  const copies: Record<string, unknown>[] = [];
  for (const source of descendants) {
    const parentId = source.parent_id === null ? undefined : newIds.get(source.parent_id);
    if (parentId === undefined) continue;
    let copyId: string | null = null;
    for (const id of copyIds.get(source.id)!) {
      const use = uses.get(id)!;
      if (use.use === "active" && use.parentId === parentId) { copyId = id; break; }
      if (use.use === "free") {
        copyId = id;
        copies.push(copy(source, id, parentId));
        break;
      }
    }
    if (copyId === null) { copyId = randomTaskId(); copies.push(copy(source, copyId, parentId)); }
    newIds.set(source.id, copyId);
  }
  function copy(source: TaskRow, id: string, parentId: string) {
    return {id, sourceId: source.id, parentId, title: source.title, notes: source.notes, priority: source.priority,
      workflowStatus: source.workflow_status, durationMinutes: source.duration_minutes};
  }

  const labelSources = [roundId, ...copies.map(c => c.sourceId as string)];
  const labelLinks = (await db.prepare(`SELECT tl.task_id,tl.label_id FROM task_labels tl JOIN labels l ON l.id=tl.label_id
      WHERE tl.task_id IN (SELECT value FROM json_each(?1)) AND l.deleted_at IS NULL AND (l.space_id IS NULL OR l.space_id=?2)`)
    .bind(JSON.stringify(labelSources), round.space_id).all<{task_id: string; label_id: string}>()).results
    .map(link => ({taskId: newIds.get(link.task_id)!, labelId: link.label_id}));
  const writes = 1 + copies.length + labelLinks.length;
  if (writes > maxNextRoundWrites)
    throw new ContractError("invalid_request", "This repeating task has too many subtasks or labels to continue from the web. Finish it on a computer.");
  if (writeBound !== undefined && writes > writeBound)
    throw new ContractError("fanout_bound_exceeded", "The task changed. Refresh and try again.");

  const nextMutation = `${mutationId}.next`;
  const reminderAt = movedReminder(round.reminder_at,
    round.planned_on ?? utcDay(round.planned_at) ?? round.deadline_on ?? utcDay(round.deadline_at), dates.plannedOn ?? dates.deadlineOn);
  // A reminder that would already be past is not something to be told about.
  const handledAt = reminderAt !== null && reminderAt <= now ? reminderAt : null;
  const statements = [
    db.prepare(`INSERT INTO tasks(id,product,space_id,title,completion_state,workflow_status,priority,created_at,entity_version,
        created_by_mutation_id,notes,planned_on,planned_at,deadline_on,deadline_at,scheduled_start,scheduled_end,duration_minutes,
        recurrence_rule,project_id,parent_id,source_owner_device_id,reminder_at,reminder_handled_at)
      VALUES(?1,'tasks',?2,?3,'open',?4,?5,?6,1,?7,?8,?9,NULL,?10,NULL,NULL,NULL,?11,?12,?13,?14,NULL,?15,?16)`)
      .bind(nextId, round.space_id, round.title, round.workflow_status, round.priority, now, nextMutation, round.notes,
        dates.plannedOn, dates.deadlineOn, round.duration_minutes, formatRepeatRule(ruleForNextRound(rule)), projectId, round.parent_id, reminderAt, handledAt),
  ];
  if (copies.length) statements.push(db.prepare(`INSERT INTO tasks(id,product,space_id,title,completion_state,workflow_status,priority,
        created_at,entity_version,created_by_mutation_id,notes,planned_on,planned_at,deadline_on,deadline_at,scheduled_start,scheduled_end,
        duration_minutes,recurrence_rule,project_id,parent_id,source_owner_device_id)
      SELECT json_extract(value,'$.id'),'tasks',?1,json_extract(value,'$.title'),'open',json_extract(value,'$.workflowStatus'),
        json_extract(value,'$.priority'),?2,1,?3||'.copy.'||key,json_extract(value,'$.notes'),NULL,NULL,NULL,NULL,NULL,NULL,
        json_extract(value,'$.durationMinutes'),NULL,?4,json_extract(value,'$.parentId'),NULL
      FROM json_each(?5)`).bind(round.space_id, now, mutationId, projectId, JSON.stringify(copies)));
  if (labelLinks.length) statements.push(db.prepare(`INSERT INTO task_labels(task_id,label_id)
      SELECT json_extract(value,'$.taskId'),json_extract(value,'$.labelId') FROM json_each(?1)`).bind(JSON.stringify(labelLinks)));
  return {statements, taskIds: [roundId, nextId, ...copies.map(c => c.id as string)]};
}

/**
 * What reopening `roundId` takes back: its next round and that round's subtask copies, but only
 * while every one of them is still exactly as it was made (open, never changed). Anything else
 * stays, so nothing the person did is lost. Taken-back rounds are not offered in Recently
 * deleted, because the person never made them.
 */
export async function planTakeBack(db: D1Database, roundId: string, mutationId: string, now: string, writeBound?: number): Promise<RepeatWrites | null> {
  const round = await readTask(db, roundId);
  if (!round || !isOpenzaRepeat(round)) return null;
  const rule = parseRepeatRule(round.recurrence_rule)!;
  const roundIds = await candidates(roundId);
  const uses = await readIdUses(db, roundIds);
  let next: TaskRow | null = null;
  for (const id of roundIds) {
    const use = uses.get(id)!.use;
    if (use === "free") return null;
    if (use === "active") { next = await readTask(db, id); break; }
  }
  // Only the round this one made: same title, parent and Space, the rule one step on, never changed.
  if (!next || next.has_source || next.source_owner_device_id !== null || next.entity_version !== 1 || next.completion_state !== "open" ||
    next.title !== round.title || next.parent_id !== round.parent_id || next.space_id !== round.space_id ||
    next.recurrence_rule !== formatRepeatRule(ruleForNextRound(rule))) return null;
  const [copies, sources] = await Promise.all([readDescendants(db, next.id), readDescendants(db, roundId)]);
  if (copies.length !== sources.length || copies.some(c => c.entity_version !== 1 || c.completion_state !== "open" || c.has_source)) return null;
  const copyIds = new Set((await Promise.all(sources.map(source => candidates(source.id)))).flat());
  if (copies.some(c => !copyIds.has(c.id))) return null;
  const ids = [next.id, ...copies.map(c => c.id)], json = JSON.stringify(ids);
  // Removing more than the page reserved would cost writes nobody charged: keep them instead.
  if (ids.length > maxNextRoundWrites || (writeBound !== undefined && ids.length > writeBound)) return null;
  return {
    statements: [
      db.prepare(`INSERT INTO workspace_guards(id,valid) SELECT ?1,CASE WHEN (SELECT count(*) FROM tasks WHERE id IN (SELECT value FROM json_each(?2))
          AND entity_version=1 AND completion_state='open' AND deleted_at IS NULL)=?3
        AND (WITH RECURSIVE tree(id) AS (SELECT id FROM tasks WHERE parent_id=?4 AND deleted_at IS NULL
          UNION SELECT t.id FROM tasks t JOIN tree x ON t.parent_id=x.id WHERE t.deleted_at IS NULL) SELECT count(*) FROM tree)=?5
        THEN 1 ELSE 0 END`).bind(`${mutationId}:repeat`, json, ids.length, next.id, copies.length),
      db.prepare(`INSERT INTO entity_version_claims(entity_id,base_entity_version,mutation_id) SELECT value,1,?1 FROM json_each(?2)`).bind(mutationId, json),
      db.prepare(`UPDATE tasks SET deleted_at=?1,entity_version=2 WHERE id IN (SELECT value FROM json_each(?2)) AND entity_version=1 AND deleted_at IS NULL`).bind(now, json),
      db.prepare(`INSERT INTO tombstones(entity_kind,entity_id,entity_version,deleted_at,purge_after,restorable) SELECT 'task',value,2,?1,?1,0 FROM json_each(?2)`).bind(now, json),
    ],
    taskIds: [roundId, ...ids],
  };
}
