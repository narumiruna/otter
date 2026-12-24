-- The journal must survive deletion of an expense or its whole trip.
CREATE TABLE receipt_objects (
  id TEXT PRIMARY KEY,
  object_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('uploading', 'staged', 'active', 'retired', 'deleting')),
  cleanup_at INTEGER,
  CHECK ((state = 'active') = (cleanup_at IS NULL))
) STRICT;

CREATE INDEX receipt_objects_due ON receipt_objects(cleanup_at)
  WHERE cleanup_at IS NOT NULL;

-- Only a completed upload can become a reference. In particular, an alarm
-- that has claimed an object for deletion wins against a late commit.
CREATE TRIGGER receipt_insert AFTER INSERT ON receipt_attachments
BEGIN
  UPDATE receipt_objects SET state = 'active', cleanup_at = NULL
    WHERE id = NEW.id AND state = 'staged';
  SELECT RAISE(ABORT, 'Receipt upload not staged') WHERE changes() != 1;
END;

-- Zero marks a detached receipt until onCommit sets the recovery deadline.
CREATE TRIGGER receipt_replace AFTER UPDATE OF id ON receipt_attachments
WHEN OLD.id != NEW.id
BEGIN
  UPDATE receipt_objects SET state = 'active', cleanup_at = NULL
    WHERE id = NEW.id AND state = 'staged';
  SELECT RAISE(ABORT, 'Receipt upload not staged') WHERE changes() != 1;
  UPDATE receipt_objects SET state = 'retired', cleanup_at = 0 WHERE id = OLD.id;
END;

CREATE TRIGGER receipt_remove AFTER DELETE ON receipt_attachments
BEGIN
  UPDATE receipt_objects SET state = 'retired', cleanup_at = 0 WHERE id = OLD.id;
END;
