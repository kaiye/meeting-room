package api

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/kaiye/meeting-room/internal/store"
	"github.com/kaiye/meeting-room/internal/summarize"
)

type commentLocation struct {
	Line       int    `json:"line,omitempty"`
	EndLine    int    `json:"endLine,omitempty"`
	AnchorLine string `json:"anchorLine,omitempty"`
}

type revisionRequest struct {
	Original  string                     `json:"original"`
	Content   string                     `json:"content"`
	Revisions map[string]string          `json:"revisions"` // pending comment ID -> reviewed body
	Locations map[string]commentLocation `json:"locations,omitempty"`
	// Additional selected occurrences for legacy rewrites and transcript deletions.
	ExtraMatches map[string][]string `json:"extraMatches"`
	Unapplied    []string            `json:"unapplied"`
}

type revisionDebug struct {
	Action          string              `json:"action,omitempty"`
	Status          string              `json:"status"`
	Stage           string              `json:"stage"`
	ElapsedMS       int64               `json:"elapsedMs"`
	Error           string              `json:"error,omitempty"`
	Count           int                 `json:"count"`
	Revisions       []store.Comment     `json:"revisions,omitempty"`
	ExtraMatches    map[string][]string `json:"extraMatches,omitempty"`
	Unapplied       []string            `json:"unapplied,omitempty"`
	Model           string              `json:"model,omitempty"`
	BaseURL         string              `json:"baseUrl,omitempty"`
	ReasoningEffort string              `json:"reasoningEffort,omitempty"`
	summarize.RevisionTrace
}

func (s *Server) listRevisionDebug(w http.ResponseWriter, r *http.Request) {
	entries, err := s.st.ListRevisionDebug(r.Context(), mux.Vars(r)["id"])
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, entries)
}

// The editor resolves Markdown selections with the same source map as copy/export.
// Use that corrected text as the base, without running the full summary pipeline.
func (s *Server) applyRevisions(w http.ResponseWriter, r *http.Request) {
	id := mux.Vars(r)["id"]
	var req revisionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || len(req.Revisions) == 0 {
		writeError(w, http.StatusBadRequest, "没有可应用的修订或纪要为空")
		return
	}
	if _, busy := s.applyingRevisions.LoadOrStore(id, true); busy {
		writeError(w, http.StatusConflict, "正在应用修订，请稍候")
		return
	}
	defer s.applyingRevisions.Delete(id)
	start := time.Now()
	info := revisionDebug{Stage: "check", Count: len(req.Revisions)}
	code, err := s.runRevisions(r.Context(), id, req, &info)
	info.ElapsedMS = time.Since(start).Milliseconds()
	info.Status = "completed"
	if err != nil {
		info.Status, info.Error = "failed", err.Error()
	}
	// Save after the transaction so a rollback or canceled request is also visible.
	// A failure to write diagnostics must never undo a successful application.
	if data, marshalErr := json.Marshal(info); marshalErr == nil {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 3*time.Second)
		defer cancel()
		if logErr := s.st.AddRevisionDebug(ctx, id, string(data)); logErr != nil {
			log.Printf("api: save revision debug: %v", logErr)
		}
	}
	if err != nil {
		if code == 0 {
			writeStoreError(w, err)
		} else {
			writeError(w, code, info.Error)
		}
		return
	}
	s.hub.Broadcast(map[string]any{"type": "summary-update", "meetingId": id, "status": "completed"})
	writeJSON(w, http.StatusOK, map[string]any{"applied": info.Count})
}

func (s *Server) runRevisions(ctx context.Context, id string, req revisionRequest, info *revisionDebug) (int, error) {
	current, err := s.st.GetSummary(ctx, id)
	if err != nil {
		return 0, err
	}
	if current.Status != "completed" || current.Content != req.Original {
		return http.StatusConflict, store.ErrRevisionsChanged
	}
	comments, err := s.st.ListComments(ctx, id)
	if err != nil {
		return 0, err
	}
	var suggestions []summarize.Suggestion
	for _, c := range comments {
		body, ok := req.Revisions[c.ID]
		if !ok || c.Applied || c.Body != body {
			continue
		}
			info.Revisions = append(info.Revisions, c)
			if c.Kind == "comment" || c.Kind == "note" {
				loc := req.Locations[c.ID]
				suggestions = append(suggestions, summarize.Suggestion{
					Target:     c.Target,
					Quote:      c.Quote,
					Line:       loc.Line,
					EndLine:    loc.EndLine,
					AnchorLine: loc.AnchorLine,
					Body:       c.Body,
				})
			}
		}
		if len(info.Revisions) != info.Count {
		return http.StatusConflict, store.ErrRevisionsChanged
	}
	info.Stage = "script"
	info.ExtraMatches, info.Unapplied = req.ExtraMatches, req.Unapplied
	if len(req.Unapplied) > 0 {
		return http.StatusBadRequest, errors.New("修订重叠或找不到原文")
	}
	content := req.Content
	if strings.TrimSpace(content) == "" {
		return http.StatusBadRequest, errors.New("应用后纪要为空，请检查删除范围")
	}
	if len(suggestions) == info.Count && content != req.Original {
		return http.StatusConflict, store.ErrRevisionsChanged
	}
	if len(suggestions) > 0 {
		info.Stage = "settings"
		ss, err := s.st.GetSummarySettings(ctx)
		if err != nil {
			return 0, err
		}
		if ss.BaseURL == "" || ss.Model == "" {
			return http.StatusBadRequest, errors.New("请先在设置中配置纪要模型，再应用评论和备注")
		}
		client := summarize.New(ss.BaseURL, ss.Model, ss.APIKey)
		client.ReasoningEffort = ss.ReasoningEffort
		info.Stage, info.Model, info.ReasoningEffort = "model", ss.Model, ss.ReasoningEffort
		if u, parseErr := url.Parse(client.BaseURL); parseErr == nil && u.Host != "" {
			u.User, u.RawQuery, u.Fragment, u.ForceQuery = nil, "", "", false
			info.BaseURL = u.String()
		}
		content, info.RevisionTrace, err = client.Revise(ctx, content, suggestions)
		// Providers may echo credentials in error messages or unexpected replies.
		redact := func(text string) string {
			text = strings.ReplaceAll(text, client.BaseURL, info.BaseURL)
			if ss.APIKey != "" {
				text = strings.ReplaceAll(text, ss.APIKey, "[redacted]")
			}
			return text
		}
		info.Response = redact(info.Response)
		if err != nil {
			if errors.Is(err, summarize.ErrInvalidEdits) || errors.Is(err, summarize.ErrLargeEdit) {
				info.Stage = "patch"
			}
			return http.StatusBadGateway, errors.New(redact(err.Error()))
		}
	}
	info.Stage = "save"
	if err := s.st.ApplyRevisions(ctx, id, req.Original, content, req.Revisions); err != nil {
		if errors.Is(err, store.ErrRevisionsChanged) {
			return http.StatusConflict, err
		}
		return 0, err
		}
		return http.StatusOK, nil
	}

func (s *Server) undoRevision(w http.ResponseWriter, r *http.Request) {
	id := mux.Vars(r)["id"]
	var req struct {
		Content string `json:"content"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(r.Body).Decode(&req)
	}
	if _, busy := s.applyingRevisions.LoadOrStore(id, true); busy {
		writeError(w, http.StatusConflict, "正在应用修订，请稍候")
		return
	}
	defer s.applyingRevisions.Delete(id)
	start := time.Now()
	batch, err := s.st.UndoLatestRevision(r.Context(), id, req.Content)
	info := revisionDebug{
		Action:    "undo",
		Stage:     "undo",
		ElapsedMS: time.Since(start).Milliseconds(),
		Status:    "completed",
	}
	if batch != nil {
		info.Count = len(batch.CommentIDs)
	}
	if err != nil {
		info.Status, info.Error = "failed", err.Error()
	}
	if data, marshalErr := json.Marshal(info); marshalErr == nil {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 3*time.Second)
		defer cancel()
		if logErr := s.st.AddRevisionDebug(ctx, id, string(data)); logErr != nil {
			log.Printf("api: save undo revision debug: %v", logErr)
		}
	}
	if err != nil {
		switch {
		case errors.Is(err, store.ErrNoUndoableRevision):
			writeError(w, http.StatusConflict, err.Error())
		case errors.Is(err, store.ErrRevisionsChanged):
			writeError(w, http.StatusConflict, err.Error())
		default:
			writeStoreError(w, err)
		}
		return
	}
	s.hub.Broadcast(map[string]any{"type": "summary-update", "meetingId": id, "status": "completed"})
	writeJSON(w, http.StatusOK, map[string]any{"undone": len(batch.CommentIDs)})
}
