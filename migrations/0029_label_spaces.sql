ALTER TABLE labels ADD COLUMN space_id TEXT REFERENCES spaces(id);
ALTER TABLE labels ADD COLUMN entity_version INTEGER NOT NULL DEFAULT 0 CHECK(entity_version>=0);
CREATE INDEX labels_space_id ON labels(space_id);
CREATE TRIGGER task_label_visible_before_insert BEFORE INSERT ON task_labels
WHEN EXISTS(SELECT 1 FROM labels l JOIN tasks t ON t.id=NEW.task_id
            WHERE l.id=NEW.label_id AND l.space_id IS NOT NULL AND l.space_id<>t.space_id)
BEGIN
  SELECT RAISE(ABORT,'label is outside task Space');
END;
