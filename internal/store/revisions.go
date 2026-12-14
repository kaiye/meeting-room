package store

import (
	"context"
	"errors"
)

var ErrRevisionsChanged = errors.New("纪要或修订已变更，请刷新后重试")

// Commit only the version the user reviewed. Do not hold a SQLite transaction
// open while the model is working. New comments remain pending.
func (s *Store) ApplyRevisions(ctx context.Context, id, original, content string, revisions map[string]string) error {
	tx, err := s.db.BeginTxx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, `
        UPDATE summaries SET content = ?, updated_at = datetime('now','subsec')
        WHERE meeting_id = ? AND status = 'completed' AND content = ?`, content, id, original)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return ErrRevisionsChanged
	}
	for cid, body := range revisions {
		res, err = tx.ExecContext(ctx, `
            INSERT OR IGNORE INTO applied_summary_revisions(comment_id)
            SELECT id FROM meeting_comments WHERE meeting_id = ? AND id = ? AND body = ?`, id, cid, body)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return ErrRevisionsChanged
		}
	}
	return tx.Commit()
}
