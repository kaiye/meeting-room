-- Keep revision attempts independent of summary generation and auto-titling.
CREATE TABLE revision_debug (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
    info       TEXT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT (datetime('now','subsec'))
);
CREATE INDEX revision_debug_meeting_idx ON revision_debug(meeting_id, id DESC);
CREATE TRIGGER prune_revision_debug AFTER INSERT ON revision_debug
BEGIN
    DELETE FROM revision_debug WHERE meeting_id = NEW.meeting_id AND id < (
        SELECT id FROM revision_debug WHERE meeting_id = NEW.meeting_id
        ORDER BY id DESC LIMIT 1 OFFSET 49
    );
END;
