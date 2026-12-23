-- Record applied revision batches so the latest revision can be undone cleanly.
CREATE TABLE summary_revision_batches (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    meeting_id     TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    before_content TEXT NOT NULL,
    after_content  TEXT NOT NULL,
    comment_ids    TEXT NOT NULL DEFAULT '[]',
    created_at     DATETIME NOT NULL DEFAULT (datetime('now','subsec'))
);
CREATE INDEX summary_revision_batches_meeting_idx ON summary_revision_batches(meeting_id, id DESC);
CREATE TRIGGER prune_summary_revision_batches AFTER INSERT ON summary_revision_batches
BEGIN
    DELETE FROM summary_revision_batches WHERE meeting_id = NEW.meeting_id AND id < (
        SELECT id FROM summary_revision_batches WHERE meeting_id = NEW.meeting_id
        ORDER BY id DESC LIMIT 1 OFFSET 19
    );
END;
