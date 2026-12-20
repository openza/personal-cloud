import type {WorkspaceMutation} from './workspace-protocol.ts';
import {ContractError} from './protocol.ts';

const sourceSpace = '(SELECT space_id FROM projects WHERE id=?1)';
const projects = `WITH RECURSIVE moved(id) AS (
 SELECT id FROM projects WHERE id=?1 AND deleted_at IS NULL
 UNION SELECT p.id FROM projects p JOIN moved m ON p.parent_id=m.id WHERE p.deleted_at IS NULL AND p.space_id=${sourceSpace}
) SELECT id FROM moved`;

const tasks = `WITH RECURSIVE moved(id) AS (
 SELECT id FROM tasks WHERE project_id IN (${projects}) AND deleted_at IS NULL AND space_id=${sourceSpace}
 UNION SELECT t.id FROM tasks t JOIN moved m ON t.parent_id=m.id WHERE t.deleted_at IS NULL AND t.space_id=${sourceSpace}
) SELECT id FROM moved`;

export const projectMoveFanout = `SELECT id FROM (${projects}) UNION ALL SELECT id FROM (${tasks})`;

// The slash cannot occur in protocol IDs, so raw task claims occupy a separate namespace.
export const projectClaimPrefix = 'project/';
export const labelClaimPrefix = 'label/';

export async function planProjectMove(db:D1Database,m:WorkspaceMutation,source:string,now:string,
 addGuard:(sql:string,values:unknown[])=>void){
 const {spaceId,name,labels}=m.payload;
 if(source===spaceId)throw new ContractError('invalid_request','Choose a different target Space.');
 const guard=(sql:string,values:unknown[])=>addGuard(sql.replace(/\?([1-5])/g,(_,n)=>`?${Number(n)+1}`),values);
 const blockedTasks=`WITH moved AS (${tasks})
  SELECT t.title,p.title AS parent_title FROM moved m JOIN tasks t ON t.id=m.id
  JOIN tasks p ON p.id=t.parent_id AND p.deleted_at IS NULL
  WHERE p.id NOT IN(SELECT id FROM moved)`;
 const blocked=await db.prepare(`${blockedTasks} ORDER BY t.id LIMIT 1`).bind(m.entityId)
  .first<{title:string,parent_title:string}>();
 if(blocked)throw new ContractError('version_conflict',`'${blocked.title}' is a subtask of '${blocked.parent_title}', which isn't in this project. Move or detach it first.`);
 guard(`NOT EXISTS(${blockedTasks})`,[m.entityId]);
 const plan=JSON.stringify(labels);
 const labelPlan=`SELECT json_extract(value,'$.id') AS id,json_extract(value,'$.targetId') AS target FROM json_each(?3)`;
 const movingLabels=`SELECT DISTINCT l.id FROM labels l JOIN task_labels tl ON tl.label_id=l.id
  WHERE l.space_id=(SELECT space_id FROM projects WHERE id=?1) AND l.deleted_at IS NULL AND tl.task_id IN(${tasks})`;
 const shared=`EXISTS(SELECT 1 FROM task_labels x JOIN tasks t ON t.id=x.task_id
  WHERE x.label_id=q.id AND t.deleted_at IS NULL AND t.id NOT IN(${tasks}))`;
 const targetMatch=`SELECT l.id FROM labels l WHERE l.space_id=?2 AND l.deleted_at IS NULL AND lower(trim(l.name))=lower(trim(s.name)) ORDER BY l.id LIMIT 1`;
 const namesAvailable=`NOT EXISTS(SELECT 1 FROM projects p JOIN projects other
  ON other.space_id=?2 AND other.deleted_at IS NULL
   AND lower(trim(other.name))=lower(trim(CASE WHEN p.id=?1 THEN ?3 ELSE p.name END))
  WHERE p.id IN(${projects}))`;
 if(!(await db.prepare(`SELECT ${namesAvailable} AS ok`).bind(m.entityId,spaceId,name).first<number>('ok')))
  throw new ContractError('version_conflict','A project already has that name in the target Space.');
 guard(namesAvailable,[m.entityId,spaceId,name]);
 guard(`NOT EXISTS(SELECT id FROM (${movingLabels}) EXCEPT SELECT id FROM (${labelPlan}))
  AND NOT EXISTS(SELECT id FROM (${labelPlan}) EXCEPT SELECT id FROM (${movingLabels}))
  AND NOT EXISTS(SELECT 1 FROM (${labelPlan}) q JOIN labels s ON s.id=q.id WHERE
   CASE WHEN EXISTS(${targetMatch}) THEN q.target<>(${targetMatch})
        WHEN ${shared} THEN EXISTS(SELECT 1 FROM labels WHERE id=q.target)
        ELSE q.target<>q.id END)
  AND NOT EXISTS(SELECT q.target FROM (${labelPlan}) q WHERE NOT EXISTS(SELECT 1 FROM labels WHERE id=q.target)
   GROUP BY q.target HAVING count(*)>1)`,[m.entityId,spaceId,plan]);
 const claims=`SELECT '${projectClaimPrefix}'||id,entity_version FROM projects WHERE id IN(${projects})
  UNION ALL SELECT id,entity_version FROM tasks WHERE id IN(${tasks})`;
 const changedProjects=`SELECT substr(entity_id,9) FROM entity_version_claims WHERE mutation_id=?2 AND entity_id GLOB '${projectClaimPrefix}*'`;
 const changedTasks=`SELECT t.id FROM tasks t JOIN entity_version_claims v ON v.entity_id=t.id WHERE v.mutation_id=?2`;
 return {
  statements:[
   db.prepare(`INSERT INTO entity_version_claims(entity_id,base_entity_version,mutation_id) SELECT *,?2 FROM (${claims})`).bind(m.entityId,m.mutationId),
   db.prepare(`INSERT INTO entity_version_claims(entity_id,base_entity_version,mutation_id)
      SELECT '${labelClaimPrefix}'||s.id,s.entity_version,?2 FROM labels s JOIN
      (SELECT json_extract(value,'$.id') id,json_extract(value,'$.targetId') target FROM json_each(?3)) q
      ON q.id=s.id WHERE q.id=q.target OR NOT ${shared}`).bind(m.entityId,m.mutationId,plan),
   db.prepare(`UPDATE labels SET space_id=?1,entity_version=entity_version+1
      WHERE id IN(SELECT json_extract(value,'$.id') FROM json_each(?2)
      WHERE json_extract(value,'$.id')=json_extract(value,'$.targetId'))`).bind(spaceId,plan),
   db.prepare(`INSERT INTO labels(id,name,space_id,entity_version)
      SELECT q.target,s.name,?2,1 FROM (${labelPlan}) q JOIN labels s ON s.id=q.id WHERE NOT EXISTS(SELECT 1 FROM labels WHERE id=q.target)`).bind(m.entityId,spaceId,plan),
   db.prepare(`UPDATE projects SET space_id=?3,name=CASE WHEN id=?1 THEN ?4 ELSE name END,
     parent_id=CASE WHEN id=?1 THEN NULL ELSE parent_id END,updated_at=?5,entity_version=entity_version+1
     WHERE id IN(${changedProjects})`).bind(m.entityId,m.mutationId,spaceId,name,now),
   db.prepare(`UPDATE tasks SET space_id=?3,entity_version=entity_version+1,updated_at=?4,
     project_id=CASE WHEN project_id IN(${changedProjects}) THEN project_id ELSE NULL END,
     parent_id=CASE WHEN EXISTS(SELECT 1 FROM tasks p WHERE p.id=tasks.parent_id AND p.deleted_at IS NULL) THEN parent_id ELSE NULL END
     WHERE id IN(${changedTasks})`).bind(m.entityId,m.mutationId,spaceId,now),
   db.prepare(`INSERT INTO task_labels(task_id,label_id)
     SELECT tl.task_id,q.target FROM task_labels tl JOIN (${labelPlan}) q ON q.id=tl.label_id
     WHERE tl.task_id IN(${changedTasks}) AND q.id<>q.target ON CONFLICT DO NOTHING`).bind(m.entityId,m.mutationId,plan),
   db.prepare(`DELETE FROM task_labels WHERE task_id IN(${changedTasks})
     AND label_id IN(SELECT q.id FROM (${labelPlan}) q WHERE q.id<>q.target)`).bind(m.entityId,m.mutationId,plan),
   db.prepare(`UPDATE labels SET deleted_at=?1,entity_version=entity_version+1
      WHERE '${labelClaimPrefix}'||id IN(SELECT entity_id FROM entity_version_claims WHERE mutation_id=?2)
      AND id IN(SELECT json_extract(value,'$.id') FROM json_each(?3)
         WHERE json_extract(value,'$.id')<>json_extract(value,'$.targetId'))`).bind(now,m.mutationId,plan),
  ],
  projects:`p.id IN(${changedProjects})`,
  tasks:`t.id IN(${changedTasks})`,
  labels:`'${labelClaimPrefix}'||l.id IN(SELECT entity_id FROM entity_version_claims WHERE mutation_id=?2) OR l.id IN(SELECT json_extract(value,'$.targetId') FROM json_each(?5))`,
 };
}
