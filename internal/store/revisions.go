package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"sort"
	"time"
)

var ErrRevisionsChanged = errors.New("纪要或修订已变更，请刷新后重试")
var ErrNoUndoableRevision = errors.New("没有可撤销的修订记录")

type RevisionBatch struct {
	ID         int64     `json:"id"`
	CommentIDs []string  `json:"commentIds"`
	CreatedAt  time.Time `json:"createdAt"`
}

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
	commentIDs := make([]string, 0, len(revisions))
	for cid := range revisions {
		commentIDs = append(commentIDs, cid)
	}
	sort.Strings(commentIDs)
	idsJSON, err := json.Marshal(commentIDs)
	if err != nil {
		return err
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
	if _, err = tx.ExecContext(ctx, `
        INSERT INTO summary_revision_batches(meeting_id, before_content, after_content, comment_ids)
        VALUES (?, ?, ?, ?)`, id, original, content, string(idsJSON)); err != nil {
		return err
	}
	return tx.Commit()
}

// UndoableRevisionCount reports how many consecutive latest batches match the
// current completed summary chain and can still be rolled back.
func (s *Store) UndoableRevisionCount(ctx context.Context, meetingID string) (int, error) {
	var sm struct {
		Status  string `db:"status"`
		Content string `db:"content"`
	}
	err := s.db.GetContext(ctx, &sm, `SELECT status, content FROM summaries WHERE meeting_id = ?`, meetingID)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	if sm.Status != "completed" {
		return 0, nil
	}
	var rows []struct {
		BeforeContent string `db:"before_content"`
		AfterContent  string `db:"after_content"`
	}
	if err := s.db.SelectContext(ctx, &rows, `
        SELECT before_content, after_content FROM summary_revision_batches
        WHERE meeting_id = ? ORDER BY id DESC`, meetingID); err != nil {
		return 0, err
	}
	count := 0
	expected := sm.Content
	for _, row := range rows {
		if row.AfterContent != expected {
			break
		}
		count++
		expected = row.BeforeContent
	}
	return count, nil
}

// UndoLatestRevision reverts the most recent applied revision batch back to
// its pre-edit snapshot and moves those revisions back to pending.
func (s *Store) UndoLatestRevision(ctx context.Context, meetingID, currentContent string) (*RevisionBatch, error) {
	tx, err := s.db.BeginTxx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var row struct {
		ID            int64     `db:"id"`
		BeforeContent string    `db:"before_content"`
		AfterContent  string    `db:"after_content"`
		CommentIDs    string    `db:"comment_ids"`
		CreatedAt     time.Time `db:"created_at"`
	}
	err = tx.GetContext(ctx, &row, `
        SELECT id, before_content, after_content, comment_ids, created_at
        FROM summary_revision_batches
        WHERE meeting_id = ? ORDER BY id DESC LIMIT 1`, meetingID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNoUndoableRevision
	}
	if err != nil {
		return nil, err
	}
	if currentContent != "" && currentContent != row.AfterContent {
		return nil, ErrRevisionsChanged
	}
	res, err := tx.ExecContext(ctx, `
        UPDATE summaries SET content = ?, updated_at = datetime('now','subsec')
        WHERE meeting_id = ? AND status = 'completed' AND content = ?`, row.BeforeContent, meetingID, row.AfterContent)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return nil, ErrRevisionsChanged
	}
	var commentIDs []string
	_ = json.Unmarshal([]byte(row.CommentIDs), &commentIDs)
	for _, cid := range commentIDs {
		if _, err := tx.ExecContext(ctx, `DELETE FROM applied_summary_revisions WHERE comment_id = ?`, cid); err != nil {
			return nil, err
		}
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM summary_revision_batches WHERE id = ?`, row.ID); err != nil {
		return nil, err
	}
	return &RevisionBatch{ID: row.ID, CommentIDs: commentIDs, CreatedAt: row.CreatedAt}, tx.Commit()
}
