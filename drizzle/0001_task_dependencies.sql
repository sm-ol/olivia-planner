CREATE TABLE task_dependencies (
  task_id INTEGER NOT NULL REFERENCES tasks(num) ON DELETE CASCADE,
  prerequisite_id INTEGER NOT NULL REFERENCES tasks(num) ON DELETE CASCADE,
  PRIMARY KEY (task_id, prerequisite_id),
  CHECK (task_id != prerequisite_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX dependencies_prerequisite ON task_dependencies(prerequisite_id);
--> statement-breakpoint
CREATE TRIGGER dependencies_validate BEFORE INSERT ON task_dependencies BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM tasks t JOIN tasks p ON t.user_id = p.user_id
    WHERE t.num = NEW.task_id AND p.num = NEW.prerequisite_id AND t.num != p.num
  ) THEN RAISE(ABORT, 'dependency_invalid') END;
  SELECT CASE WHEN EXISTS (
    WITH RECURSIVE ancestors(id) AS (
      SELECT NEW.prerequisite_id
      UNION
      SELECT d.prerequisite_id FROM task_dependencies d JOIN ancestors a ON d.task_id = a.id
    ) SELECT 1 FROM ancestors WHERE id = NEW.task_id
  ) THEN RAISE(ABORT, 'dependency_cycle') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM tasks t JOIN tasks p ON p.num = NEW.prerequisite_id
    WHERE t.num = NEW.task_id AND t.completed = 1 AND p.completed = 0
  ) THEN RAISE(ABORT, 'dependency_blocked') END;
END;
--> statement-breakpoint
CREATE TRIGGER tasks_completion_dependencies BEFORE UPDATE OF completed ON tasks BEGIN
  SELECT CASE WHEN NEW.completed = 1 AND EXISTS (
    SELECT 1 FROM task_dependencies d JOIN tasks p ON p.num = d.prerequisite_id
    WHERE d.task_id = NEW.num AND p.completed = 0
  ) THEN RAISE(ABORT, 'dependency_blocked') END;
  SELECT CASE WHEN NEW.completed = 0 AND EXISTS (
    SELECT 1 FROM task_dependencies d JOIN tasks t ON t.num = d.task_id
    WHERE d.prerequisite_id = NEW.num AND t.completed = 1
  ) THEN RAISE(ABORT, 'dependency_reopen') END;
END;
