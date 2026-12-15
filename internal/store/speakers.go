package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jmoiron/sqlx"
)

// Speaker is an enrolled person. The row ID is their global unique userid;
// Name is the canonical display name and Aliases (中文名/英文名/昵称) all
// resolve to the same person during enrollment.
type Speaker struct {
	ID         string   `db:"id" json:"id"`
	Name       string   `db:"name" json:"name"`
	AliasesRaw string   `db:"aliases" json:"-"`
	Aliases    []string `db:"-" json:"aliases"`

	Email string `db:"email" json:"email"`
	// Display is the meeting-facing name (nickname first); computed.
	Display   string `db:"-" json:"displayName"`
	ClipCount int    `db:"clip_count" json:"clipCount"`
	// ClipCount includes filtered clips for management. Only usable clips
	// contribute to the voiceprint indicator and duration.
	UsableCount     int       `db:"usable_count" json:"usableCount"`
	OverlapCount    int       `db:"-" json:"overlapCount"`
	FilteredReasons []string  `db:"-" json:"filteredReasons,omitempty"`
	SampleSeconds   float64   `db:"sample_seconds" json:"sampleSeconds"`
	CreatedAt       time.Time `db:"created_at" json:"createdAt"`
	UpdatedAt       time.Time `db:"updated_at" json:"updatedAt"`
}

func (sp *Speaker) decodeAliases() {
	sp.Aliases = []string{}
	if sp.AliasesRaw != "" {
		_ = json.Unmarshal([]byte(sp.AliasesRaw), &sp.Aliases)
	}
	sp.Display = sp.DisplayName()
}

// Matches reports whether the given name is this person's canonical name,
// english name, email or any alias (case-insensitive).
func (sp *Speaker) Matches(name string) bool {
	name = strings.ToLower(strings.TrimSpace(name))
	if name == "" {
		return false
	}
	for _, k := range sp.AllNames() {
		if strings.ToLower(k) == name {
			return true
		}
	}
	return false
}

func isCJKName(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < 0x4E00 || r > 0x9FFF {
			return false
		}
	}
	return true
}

// DisplayName is what people call this person in meetings — meetings use
// nicknames, not full names. An explicit Chinese alias wins; otherwise the
// nickname is derived from the Chinese name (3 chars -> last two, 2 chars
// -> as-is). Transcript labels and voiceprint names use this.
func (sp *Speaker) DisplayName() string {
	// A Chinese nickname wins; otherwise any explicitly set nickname
	// (a short nickname rather than a full legal name) — the roster's "常用昵称" column is authoritative.
	for _, a := range sp.Aliases {
		if a = strings.TrimSpace(a); isCJKName(a) {
			return a
		}
	}
	for _, a := range sp.Aliases {
		if a = strings.TrimSpace(a); a != "" {
			return a
		}
	}
	// No nickname on file: derive one from the Chinese name.
	if isCJKName(sp.Name) {
		r := []rune(sp.Name)
		if len(r) == 3 {
			return string(r[1:])
		}
		if len(r) == 2 {
			return sp.Name
		}
	}
	return sp.Name
}

// AllNames is every identifier this person answers to.
func (sp *Speaker) AllNames() []string {
	out := []string{sp.Name}
	out = append(out, sp.Aliases...)
	if sp.Email != "" {
		out = append(out, sp.Email)
	}
	return out
}

const MaxSpeakerClips = 5

// SpeakerClip is one voiceprint sample, cut from a labeled segment.
type SpeakerClip struct {
	ID              string    `db:"id" json:"id"`
	SpeakerID       string    `db:"speaker_id" json:"speakerId"`
	AudioPath       string    `db:"audio_path" json:"-"`
	SourceMeetingID *string   `db:"source_meeting_id" json:"sourceMeetingId,omitempty"`
	Seconds         float64   `db:"seconds" json:"seconds"`
	StartMs         *int64    `db:"start_ms" json:"startMs,omitempty"`
	Digest          string    `db:"digest" json:"-"`
	Reason          string    `db:"reason" json:"reason,omitempty"`
	Quality         float64   `db:"quality" json:"-"`
	Model           string    `db:"model" json:"-"`
	Embedding       []byte    `db:"embedding" json:"-"`
	CreatedAt       time.Time `db:"created_at" json:"createdAt"`
}

// ListSpeakers returns speakers newest-updated first, which doubles as the
// priority order when only 4 people's references fit on a request.
func (s *Store) ListSpeakers(ctx context.Context) ([]Speaker, error) {
	sp := []Speaker{}
	err := s.db.SelectContext(ctx, &sp, `
		SELECT s.id, s.name, s.aliases, s.email, s.created_at, s.updated_at,
		       (SELECT count(*) FROM speaker_clips c WHERE c.speaker_id = s.id) AS clip_count,
		       COALESCE(f.usable_count,0) AS usable_count, COALESCE(f.seconds,0) AS sample_seconds
		FROM speakers s LEFT JOIN (
            SELECT c.speaker_id, COUNT(*) AS usable_count, SUM(c.seconds) AS seconds
            FROM speaker_clips c JOIN speaker_clip_features f ON f.clip_id=c.id
            WHERE f.quality>0 GROUP BY c.speaker_id
        ) f ON f.speaker_id=s.id ORDER BY s.updated_at DESC`)
	for i := range sp {
		sp[i].decodeAliases()
	}
	return sp, err
}

// EnrollSpeakerName resolves the typed name against canonical names AND
// aliases (中文名/英文名/昵称 all mean the same person); only when nothing
// matches is a new person created.
func (s *Store) EnrollSpeakerName(ctx context.Context, name string) (*Speaker, error) {
	speakers, err := s.ListSpeakers(ctx)
	if err != nil {
		return nil, err
	}
	for i := range speakers {
		if speakers[i].Matches(name) {
			_, err := s.db.ExecContext(ctx,
				`UPDATE speakers SET updated_at = datetime('now','subsec') WHERE id = $1`, speakers[i].ID)
			return &speakers[i], err
		}
	}
	var sp Speaker
	err = s.db.GetContext(ctx, &sp, `
		INSERT INTO speakers (id, name) VALUES ($1, $2)
		RETURNING id, name, aliases, email, 0 AS clip_count, 0.0 AS sample_seconds, created_at, updated_at`,
		uuid.NewString(), name)
	sp.decodeAliases()
	return &sp, err
}

// EnsureMember resolves a calendar attendee (display name + email) to an
// existing member or creates a profile-only one (no voiceprint yet).
// Returns the member and whether it was created.
func (s *Store) EnsureMember(ctx context.Context, name, email string) (*Speaker, bool, error) {
	name, email = strings.TrimSpace(name), strings.TrimSpace(email)
	if name == "" && email == "" {
		return nil, false, errors.New("empty attendee")
	}
	speakers, err := s.ListSpeakers(ctx)
	if err != nil {
		return nil, false, err
	}
	for i := range speakers {
		if (email != "" && speakers[i].Matches(email)) || (name != "" && speakers[i].Matches(name)) {
			// Backfill the email we just learned about.
			if email != "" && speakers[i].Email == "" {
				_, _ = s.db.ExecContext(ctx, `UPDATE speakers SET email = $2 WHERE id = $1`, speakers[i].ID, email)
				speakers[i].Email = email
			}
			return &speakers[i], false, nil
		}
	}
	display := name
	if display == "" {
		display = strings.SplitN(email, "@", 2)[0]
	}
	var sp Speaker
	err = s.db.GetContext(ctx, &sp, `
		INSERT INTO speakers (id, name, email) VALUES ($1, $2, $3)
		RETURNING id, name, aliases, email, 0 AS clip_count, 0.0 AS sample_seconds, created_at, updated_at`,
		uuid.NewString(), display, email)
	sp.decodeAliases()
	return &sp, true, err
}

// MergeMembers folds sources into target: every name they answered to
// becomes an alias, profile gaps are filled, and up to five distinct
// samples move to the target along with transcript labels.
// Returns audio paths of discarded samples for cleanup.
func (s *Store) MergeMembers(ctx context.Context, targetID string, sourceIDs []string) ([]string, error) {
	speakers, err := s.ListSpeakers(ctx)
	if err != nil {
		return nil, err
	}
	byID := map[string]*Speaker{}
	for i := range speakers {
		byID[speakers[i].ID] = &speakers[i]
	}
	target := byID[targetID]
	if target == nil {
		return nil, ErrNotFound
	}

	aliases := append([]string{}, target.Aliases...)
	seen := map[string]bool{strings.ToLower(target.Name): true}
	for _, a := range aliases {
		seen[strings.ToLower(a)] = true
	}
	email := target.Email
	var stale []string

	tx, err := s.db.BeginTxx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	for _, sid := range sourceIDs {
		src := byID[sid]
		if src == nil || sid == targetID {
			continue
		}
		for _, n := range src.AllNames() {
			if n = strings.TrimSpace(n); n != "" && !seen[strings.ToLower(n)] {
				seen[strings.ToLower(n)] = true
				aliases = append(aliases, n)
			}
		}
		if email == "" {
			email = src.Email
		}
		// Transcript labels of the merged-away identity become the target's.
		if _, err := tx.ExecContext(ctx,
			`UPDATE transcript_segments SET speaker = $2 WHERE speaker = $1`, src.Name, target.Name); err != nil {
			return nil, err
		}
	}

	for _, sid := range sourceIDs {
		if _, err := tx.ExecContext(ctx, "UPDATE speaker_clips SET speaker_id = $2 WHERE speaker_id = $1", sid, targetID); err != nil {
			return nil, err
		}
	}
	stale, err = trimSpeakerClips(ctx, tx, targetID)
	if err != nil {
		return nil, err
	}

	raw, err := json.Marshal(aliases)
	if err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE speakers SET aliases = $2, email = $3, updated_at = datetime('now','subsec')
		WHERE id = $1`, targetID, string(raw), email); err != nil {
		return nil, err
	}
	for _, sid := range sourceIDs {
		if sid == targetID {
			continue
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM speakers WHERE id = $1`, sid); err != nil {
			return nil, err
		}
	}
	return stale, tx.Commit()
}

// UpdateSpeaker sets the member's profile: display name, nicknames,
// english name and email.
func (s *Store) UpdateSpeaker(ctx context.Context, id, name string, aliases []string, email string) error {
	raw, err := json.Marshal(aliases)
	if err != nil {
		return err
	}
	res, err := s.db.ExecContext(ctx,
		`UPDATE speakers SET name = $2, aliases = $3, email = $4, updated_at = datetime('now','subsec') WHERE id = $1`,
		id, name, string(raw), email)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// DeleteSpeaker removes the speaker (clips cascade) and returns the clip
// paths so the caller can clean up files.
func (s *Store) DeleteSpeaker(ctx context.Context, id string) ([]string, error) {
	paths := []string{}
	if err := s.db.SelectContext(ctx, &paths,
		`SELECT audio_path FROM speaker_clips WHERE speaker_id = $1`, id); err != nil {
		return nil, err
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM speakers WHERE id = $1`, id)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, ErrNotFound
	}
	return paths, nil
}

// trimSpeakerClips keeps the newest distinct, quality-checked samples.
// Caller removes the returned files only after a successful commit.
func trimSpeakerClips(ctx context.Context, tx *sqlx.Tx, speakerID string) ([]string, error) {
	var stale []string
	err := tx.SelectContext(ctx, &stale, `
        DELETE FROM speaker_clips WHERE speaker_id = $1 AND id NOT IN (
            SELECT id FROM (
                SELECT c.id,c.created_at,c.rowid AS seq,
                    row_number() OVER (PARTITION BY COALESCE(NULLIF(f.digest,''),c.id)
                        ORDER BY c.created_at DESC,c.rowid DESC) AS duplicate
                FROM speaker_clips c LEFT JOIN speaker_clip_features f ON f.clip_id = c.id
                WHERE c.speaker_id = $1
            ) WHERE duplicate=1 ORDER BY created_at DESC,seq DESC LIMIT $2
        ) RETURNING audio_path`, speakerID, MaxSpeakerClips)
	return stale, err
}

// Store features only while the source clip still exists. Never resurrect a
// deleted sample if extraction raced with an edit, deletion or merge.
func (s *Store) CacheSpeakerFeatures(ctx context.Context, c SpeakerClip) error {
	_, err := s.db.ExecContext(ctx, `
        INSERT INTO speaker_clip_features(clip_id,digest,quality,model,embedding,reason)
        SELECT id,$2,$3,$4,$5,$6 FROM speaker_clips WHERE id=$1
        ON CONFLICT(clip_id) DO UPDATE SET digest=excluded.digest,quality=excluded.quality,reason=excluded.reason,
            model=excluded.model,embedding=excluded.embedding`, c.ID, c.Digest, c.Quality, c.Model, c.Embedding, c.Reason)
	return err
}

// HasSpeakerOverlap checks explicit overlapping transcript turns. A short
// boundary overlap can be caused by rounding or VAD padding.
func (s *Store) HasSpeakerOverlap(ctx context.Context, seg *TranscriptSegment, endMs int64) (bool, error) {
	var overlap bool
	err := s.db.GetContext(ctx, &overlap, `SELECT EXISTS(
        SELECT 1 FROM transcript_segments WHERE meeting_id=$1 AND id<>$2
        AND speaker IS NOT NULL AND speaker<>'' AND speaker<>COALESCE($3,'')
        AND MIN(end_ms,$4)-MAX(start_ms,$5)>=150)`, seg.MeetingID, seg.ID, seg.Speaker, endMs, seg.StartMs)
	return overlap, err
}

// SaveMeetingVoiceprint publishes the new sample and the meeting roster together.
// Read the current roster under the write lock so a concurrent enrollment isn't lost.
// Old files are only safe to remove after commit.
func (s *Store) SaveMeetingVoiceprint(ctx context.Context, meetingID string, sp *Speaker, clip *SpeakerClip) ([]string, error) {
	tx, err := s.db.BeginTxx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var stale []string
	if _, err := tx.ExecContext(ctx, `UPDATE speakers SET updated_at=datetime('now','subsec') WHERE id=$1`, sp.ID); err != nil {
		return nil, err
	}
	if clip != nil {
		// Re-labeling the same utterance must not count it twice or leave
		// its voiceprint under the previously assigned identity.
		if err := tx.SelectContext(ctx, &stale, `
            DELETE FROM speaker_clips WHERE source_meeting_id=$1 AND id IN
             (SELECT clip_id FROM speaker_clip_features WHERE start_ms=$2)
             RETURNING audio_path`, meetingID, clip.StartMs); err != nil {
			return nil, err
		}
		clip.ID = uuid.NewString()
		if _, err := tx.ExecContext(ctx, `INSERT INTO speaker_clips(id,speaker_id,audio_path,source_meeting_id,seconds)
            VALUES($1,$2,$3,$4,$5)`, clip.ID, sp.ID, clip.AudioPath, meetingID, clip.Seconds); err != nil {
			return nil, err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO speaker_clip_features(clip_id,start_ms,digest,quality,model,embedding,reason)
            VALUES($1,$2,$3,$4,$5,$6,$7)`, clip.ID, clip.StartMs, clip.Digest, clip.Quality, clip.Model, clip.Embedding, clip.Reason); err != nil {
			return nil, err
		}
		extra, err := trimSpeakerClips(ctx, tx, sp.ID)
		if err != nil {
			return nil, err
		}
		stale = append(stale, extra...)
	}
	if err := tx.QueryRowxContext(ctx, `SELECT COUNT(*),COUNT(*) FILTER (WHERE f.quality>0),
        COALESCE(SUM(c.seconds) FILTER (WHERE f.quality>0),0)
        FROM speaker_clips c LEFT JOIN speaker_clip_features f ON f.clip_id=c.id
        WHERE c.speaker_id=$1`, sp.ID).Scan(&sp.ClipCount, &sp.UsableCount, &sp.SampleSeconds); err != nil {
		return nil, err
	}

	var raw string
	if err := tx.GetContext(ctx, &raw, "SELECT participants FROM meetings WHERE id = $1", meetingID); err != nil {
		return nil, err
	}
	var names []string
	if err := json.Unmarshal([]byte(raw), &names); err != nil {
		return nil, err
	}
	// Keep the canonical name once, even for older rosters containing aliases.
	participants := make([]string, 0, len(names)+1)
	added := false
	for _, name := range names {
		if sp.Matches(name) {
			if added {
				continue
			}
			name, added = sp.Name, true
		}
		participants = append(participants, name)
	}
	if !added {
		participants = append(participants, sp.Name)
	}
	encoded, err := json.Marshal(participants)
	if err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `
		UPDATE meetings SET participants = $2, updated_at = datetime('now','subsec') WHERE id = $1`,
		meetingID, string(encoded)); err != nil {
		return nil, err
	}
	return stale, tx.Commit()
}

// ListSpeakerClips returns a speaker's samples newest first.
func (s *Store) ListSpeakerClips(ctx context.Context, speakerID string) ([]SpeakerClip, error) {
	cs := []SpeakerClip{}
	err := s.db.SelectContext(ctx, &cs, `
		SELECT c.*, f.start_ms,COALESCE(f.digest,'') AS digest,COALESCE(f.quality,0) AS quality,
            COALESCE(f.model,'') AS model,f.embedding,COALESCE(f.reason,'') AS reason
        FROM speaker_clips c LEFT JOIN speaker_clip_features f ON f.clip_id=c.id
        WHERE c.speaker_id = $1 ORDER BY c.created_at DESC,c.rowid DESC`, speakerID)
	return cs, err
}

func (s *Store) GetSpeakerClip(ctx context.Context, clipID string) (*SpeakerClip, error) {
	var c SpeakerClip
	err := s.db.GetContext(ctx, &c, `SELECT * FROM speaker_clips WHERE id = $1`, clipID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return &c, err
}

func (s *Store) DeleteSpeakerClip(ctx context.Context, clipID string) (*SpeakerClip, error) {
	var c SpeakerClip
	err := s.db.GetContext(ctx, &c, `DELETE FROM speaker_clips WHERE id = $1 RETURNING *`, clipID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return &c, err
}
