package store

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/google/uuid"
)

type Summary struct {
	PromptLanguage string  `db:"prompt_language" json:"promptLanguage"`
	MeetingID      string  `db:"meeting_id" json:"meetingId"`
	Template       string  `db:"template" json:"template"`
	CustomPrompt   string  `db:"custom_prompt" json:"customPrompt"`
	Content        string  `db:"content" json:"content"`
	Model          *string `db:"model" json:"model,omitempty"`
	Status         string  `db:"status" json:"status"`
	Error          *string `db:"error" json:"error,omitempty"`
	// Prompt/Input are the exact system prompt and user message of the
	// latest generation, kept for the debug view.
	Prompt    string    `db:"prompt" json:"prompt"`
	Input     string    `db:"input" json:"input"`
	// UndoableRevisions is populated by GetSummary to tell the UI how many
	// applied revision batches can be rolled back in LIFO order.
	UndoableRevisions int       `db:"-" json:"undoableRevisions"`
	CreatedAt time.Time `db:"created_at" json:"createdAt"`
	UpdatedAt time.Time `db:"updated_at" json:"updatedAt"`
}

// SetSummaryDebug records what is about to be sent to the LLM.
func (s *Store) SetSummaryDebug(ctx context.Context, meetingID, prompt, input string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE summaries SET prompt = $2, input = $3, updated_at = datetime('now','subsec')
		WHERE meeting_id = $1`, meetingID, prompt, input)
	return err
}

// ErrSummaryBusy means a summary job for this meeting is already queued
// or running, so a second one was not created.
var ErrSummaryBusy = errors.New("该会议的纪要正在生成中")

// StartSummarizeJob marks the summary as generating and queues the job in
// one transaction, refusing when a run is already in flight.
//
// Both halves must be atomic so concurrent manual requests and automatic
// triggers cannot queue duplicate runs or replace an active run's template.
func (s *Store) StartSummarizeJob(ctx context.Context, meetingID, template, customPrompt, promptLanguage string) (*Job, error) {
	tx, err := s.db.BeginTxx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback() //nolint:errcheck // no-op after a successful Commit

	j := &Job{}
	err = tx.GetContext(ctx, j, `
		INSERT INTO jobs (id, meeting_id, type)
		SELECT $1, $2, 'summarize'
		WHERE NOT EXISTS (
			SELECT 1 FROM jobs
			WHERE meeting_id = $2 AND type = 'summarize'
			  AND status IN ('queued','running'))
		RETURNING *`, uuid.NewString(), meetingID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrSummaryBusy
	}
	if err != nil {
		return nil, err
	}
	// Only now is this request the one that owns the next run, so only now
	// may it overwrite the template the in-flight job would have read.
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO summaries (meeting_id, template, custom_prompt, prompt_language,content, status, error)
		VALUES ($1, $2, $3,$4, '', 'generating', NULL)
		ON CONFLICT (meeting_id) DO UPDATE SET
			prompt_language=EXCLUDED.prompt_language,template = EXCLUDED.template, custom_prompt = EXCLUDED.custom_prompt,
			status = 'generating', error = NULL, updated_at = datetime('now','subsec')`,
		meetingID, template, customPrompt, promptLanguage); err != nil {
		return nil, err
	}
	return j, tx.Commit()
}

func (s *Store) UpdateSummaryPrompt(ctx context.Context, meetingID, template, customPrompt string) error {
	_, err := s.db.ExecContext(ctx, `
		UPDATE summaries SET template = $2, custom_prompt = $3, updated_at = datetime('now','subsec')
		WHERE meeting_id = $1`, meetingID, template, customPrompt)
	return err
}

// FinishSummary stores the result; on failure/cancel the previous content
// survives so nothing readable is lost.
func (s *Store) FinishSummary(ctx context.Context, meetingID, content, model string, genErr error) error {
	status := "completed"
	var errMsg *string
	if genErr != nil {
		status = "failed"
		m := genErr.Error()
		errMsg = &m
	}
	tx, err := s.db.BeginTxx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(ctx, `
		UPDATE summaries SET
			content = CASE WHEN $4 = 'completed' THEN $2 ELSE content END,
			model = $3, status = $4, error = $5, updated_at = datetime('now','subsec')
		WHERE meeting_id = $1`, meetingID, content, model, status, errMsg)
	if err != nil {
		return err
	}
	if status == "completed" {
		// A freshly generated summary supersedes earlier revision snapshots.
		if _, err := tx.ExecContext(ctx, `DELETE FROM summary_revision_batches WHERE meeting_id = ?`, meetingID); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) GetSummary(ctx context.Context, meetingID string) (*Summary, error) {
	var sm Summary
	err := s.db.GetContext(ctx, &sm, `SELECT * FROM summaries WHERE meeting_id = $1`, meetingID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	sm.UndoableRevisions, err = s.UndoableRevisionCount(ctx, meetingID)
	if err != nil {
		return nil, err
	}
	return &sm, nil
}
