DROP TRIGGER workspace_task_project_update;
CREATE TRIGGER workspace_task_project_update BEFORE UPDATE OF project_id,space_id ON tasks
WHEN NEW.project_id IS NOT NULL AND (NEW.project_id IS NOT OLD.project_id OR NEW.space_id<>OLD.space_id)
 AND NOT EXISTS(SELECT 1 FROM projects WHERE id=NEW.project_id AND space_id=NEW.space_id AND deleted_at IS NULL
   AND (status<>'archived' OR NEW.project_id=OLD.project_id))
BEGIN SELECT RAISE(ABORT,'active target project required'); END;

CREATE INDEX project_move_children ON projects(parent_id) WHERE deleted_at IS NULL;
CREATE INDEX project_move_label_links ON task_labels(label_id,task_id);
