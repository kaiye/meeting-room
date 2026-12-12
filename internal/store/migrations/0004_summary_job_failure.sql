-- A job can fail before the worker reaches the model call, including a
-- cancellation while queued. Keep the previous summary content in both cases.
CREATE TRIGGER summary_job_failed
AFTER UPDATE OF status ON jobs
WHEN NEW.type = 'summarize' AND NEW.status = 'failed'
BEGIN
    UPDATE summaries
    SET status = 'failed', error = NEW.error, updated_at = datetime('now','subsec')
    WHERE meeting_id = NEW.meeting_id AND status = 'generating'
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE meeting_id = NEW.meeting_id
                      AND type = 'summarize' AND status IN ('queued','running'));
END;

UPDATE summaries
SET status = 'failed', updated_at = datetime('now','subsec'),
    error = (SELECT error FROM jobs WHERE meeting_id = summaries.meeting_id
             AND type = 'summarize' ORDER BY created_at DESC, rowid DESC LIMIT 1)
WHERE status = 'generating'
  AND NOT EXISTS (SELECT 1 FROM jobs WHERE meeting_id = summaries.meeting_id
                  AND type = 'summarize' AND status IN ('queued','running'));
