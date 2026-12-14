-- Keep the revision history (including the glossary source) after merging it.
CREATE TABLE applied_summary_revisions (
    comment_id TEXT PRIMARY KEY REFERENCES meeting_comments(id) ON DELETE CASCADE
);
CREATE TRIGGER revision_body_changed AFTER UPDATE OF body ON meeting_comments
WHEN OLD.body <> NEW.body
BEGIN
    DELETE FROM applied_summary_revisions WHERE comment_id = NEW.id;
END;
