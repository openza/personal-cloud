ALTER TABLE tombstones ADD COLUMN restorable INTEGER NOT NULL DEFAULT 0 CHECK (restorable IN (0, 1));
ALTER TABLE changes ADD COLUMN restorable_delete INTEGER NOT NULL DEFAULT 0 CHECK (restorable_delete IN (0, 1));

UPDATE changes
SET restorable_delete = 1
WHERE operation = 'task.deleted'
  AND mutation_id GLOB 'trash1_*'
  AND EXISTS (
    SELECT 1 FROM tombstones ts
    WHERE ts.entity_id = changes.entity_id AND ts.entity_version = changes.entity_version
  )
  AND NOT EXISTS (SELECT 1 FROM source_descriptors WHERE task_id = changes.entity_id);

UPDATE tombstones
SET restorable = 1
WHERE EXISTS (
  SELECT 1 FROM changes c
  WHERE c.entity_id = tombstones.entity_id AND c.entity_version = tombstones.entity_version
    AND c.operation = 'task.deleted' AND c.restorable_delete = 1
);

CREATE TRIGGER task_delete_marks_recently_deleted
AFTER INSERT ON changes
WHEN NEW.operation = 'task.deleted' AND NEW.restorable_delete = 1
BEGIN
  UPDATE tombstones
  SET restorable = 1
  WHERE entity_id = NEW.entity_id AND entity_version = NEW.entity_version;
END;
