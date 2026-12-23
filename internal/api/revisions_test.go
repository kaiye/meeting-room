package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gorilla/mux"
	"github.com/kaiye/meeting-room/internal/store"
)

func TestApplyRevisions(t *testing.T) {
	ctx := context.Background()
	s, id := recoveryServer(t)
	const original = "# 会议纪要\n14:15 – 15:00\nUATS 和 UATS\n删除此行\n## 附录\n保留此段"
	const corrected = "# 会议纪要\n14:15 – 15:00\nUI Test 和 UI Test\n## 附录\n保留此段"
	if err := s.st.SetMeetingStatus(ctx, id, "completed"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.st.StartSummarizeJob(ctx, id, "standard", "", "zh"); err != nil {
		t.Fatal(err)
	}
	if err := s.st.FinishSummary(ctx, id, original, "test", nil); err != nil {
		t.Fatal(err)
	}

	apply := func(before, after string, selected map[string]string, status int) {
		t.Helper()
		data, err := json.Marshal(map[string]any{"original": before, "content": after, "revisions": selected})
		if err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		r := mux.SetURLVars(httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(data)), map[string]string{"id": id})
		s.applyRevisions(w, r)
		if w.Code != status {
			t.Fatalf("status %d, want %d: %s", w.Code, status, w.Body.String())
		}
	}
	check := func(want string, applied int) {
		t.Helper()
		sm, err := s.st.GetSummary(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if sm.Content != want {
			t.Fatalf("summary: %q, want %q", sm.Content, want)
		}
		cs, err := s.st.ListComments(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		count := 0
		for _, c := range cs {
			if c.Applied {
				count++
			}
		}
		if count != applied {
			t.Fatalf("applied count %d, want %d", count, applied)
		}
	}

	// Script-only edits must work without any model configured.
	first, err := s.st.AddRewrites(ctx, id, "UATS", "UI Test", "tester", []store.RevisionMatch{
		{Target: "summary", Anchor: "occ:0"}, {Target: "summary", Anchor: "occ:1"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.st.AddComment(ctx, id, "summary", "delete", "删除此行", "删除", "tester", "occ:0", ""); err != nil {
		t.Fatal(err)
	}
	cs, err := s.st.ListComments(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if len(cs) != 3 || first.RevisionGroupID == "" || cs[1].RevisionGroupID != first.RevisionGroupID {
		t.Fatalf("missing rewrite group: %+v", cs)
	}
	selected := map[string]string{}
	for _, c := range cs {
		selected[c.ID] = c.Body
	}
	apply(original, corrected, selected, http.StatusOK)
	apply(original, corrected, selected, http.StatusConflict)
	apply(corrected, corrected, selected, http.StatusConflict)
	check(corrected, 3)

	note, err := s.st.AddComment(ctx, id, "general", "note", "", "改成上午11点半到12点", "tester", "", "")
	if err != nil {
		t.Fatal(err)
	}
	selected = map[string]string{note.ID: note.Body}
	apply(corrected, corrected, selected, http.StatusBadRequest)

	// A model failure or concurrent edit must not mark the note as applied.
	const updated = "改为上午11:30到12:00"
	var calls int
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Model     string
			Reasoning string `json:"reasoning_effort"`
			Messages  []struct{ Content string }
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
			return
		}
		if req.Model != "local-test" || req.Reasoning != "low" || r.Header.Get("Authorization") != "Bearer test-key" || len(req.Messages) != 2 {
			t.Errorf("unexpected model request: %+v", req)
			return
		}
		input := req.Messages[1].Content
		if !strings.Contains(input, "UI Test 和 UI Test") || strings.Contains(input, "UATS") || strings.Contains(input, "删除此行") {
			t.Errorf("wrong revision context: %s", input)
		}
		calls++
		answer := `{"edits":[{"start":2,"end":2,"text":"11:30 – 12:00"}]}`
		switch calls {
		case 1:
			answer = "invalid test-key"
		case 2:
			if _, err := s.st.UpdateComment(ctx, id, note.ID, updated); err != nil {
				t.Error(err)
			}
		}
		json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]string{"content": answer}}}})
	}))
	defer model.Close()
	if err := s.st.SaveSummarySettings(ctx, store.SummarySettings{BaseURL: model.URL, Model: "local-test", APIKey: "test-key", ReasoningEffort: "low"}); err != nil {
		t.Fatal(err)
	}
	apply(corrected, corrected, selected, http.StatusBadGateway)
	check(corrected, 3)
	apply(corrected, corrected, selected, http.StatusConflict)
	check(corrected, 3)
	selected[note.ID] = updated
	apply(corrected, corrected, selected, http.StatusOK)
	revised := strings.Replace(corrected, "14:15 – 15:00", "11:30 – 12:00", 1)
	check(revised, 4)
	if _, err := s.st.UpdateComment(ctx, id, note.ID, "再改一次"); err != nil {
		t.Fatal(err)
	}
	check(revised, 3)

	w := httptest.NewRecorder()
	s.listRevisionDebug(w, mux.SetURLVars(httptest.NewRequest(http.MethodGet, "/", nil), map[string]string{"id": id}))
	if w.Code != http.StatusOK || strings.Contains(w.Body.String(), "test-key") {
		t.Fatal("missing debug response or API key exposed")
	}
	var entries []store.DebugEntry
	if err := json.Unmarshal(w.Body.Bytes(), &entries); err != nil {
		t.Fatal(err)
	}
	if len(entries) != 7 {
		t.Fatalf("got %d attempts", len(entries))
	}
	logs := make([]revisionDebug, len(entries))
	for i, e := range entries {
		if err := json.Unmarshal([]byte(e.Info), &logs[i]); err != nil {
			t.Fatal(err)
		}
	}
	if d := logs[0]; d.Status != "completed" || d.Model != "local-test" || d.ReasoningEffort != "low" || d.Prompt == "" || !strings.Contains(d.Input, updated) || !strings.Contains(d.Response, "11:30") {
		t.Errorf("missing model trace: %+v", d)
	}
	if d := logs[1]; d.Stage != "save" || d.Status != "failed" || d.Error == "" {
		t.Errorf("stale result: %+v", d)
	}
	if d := logs[2]; d.Stage != "patch" || d.Response != "invalid [redacted]" || d.Error == "" {
		t.Errorf("invalid model response: %+v", d)
	}
	if d := logs[3]; d.Stage != "settings" || d.Status != "failed" {
		t.Errorf("missing settings: %+v", d)
	}
	if d := logs[6]; d.Status != "completed" || len(d.Revisions) != 3 || d.Revisions[1].Anchor != "occ:1" || d.Prompt != "" || d.Model != "" {
		t.Errorf("bad scripted trace: %+v", d)
	}
		if ds, err := s.st.ListSummaryDebug(ctx, id); err != nil || len(ds) != 0 {
			t.Fatalf("revision logs in summary history: %v %v", ds, err)
		}
	}

func TestUndoRevisionAndAnchoredCommentLocation(t *testing.T) {
	ctx := context.Background()
	s, id := recoveryServer(t)
	const original = "# 周会纪要\n- 参会人员：井依璞、钟奇峰\n## 行动项\n- 任务 A：井依璞负责\n- 任务 B：井依璞负责"
	const afterScript = "# 周会纪要\n- 参会人员：井依璞、钟奇峰\n## 行动项\n- 任务 A：井依璞负责\n- 任务 B：井依璞负责（已确认）"
	const afterModel = "# 周会纪要\n- 参会人员：井依璞、钟奇峰\n## 行动项\n- 任务 A：井依璞负责\n- 任务 B：钟奇峰负责（已确认）"

	if err := s.st.SetMeetingStatus(ctx, id, "completed"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.st.StartSummarizeJob(ctx, id, "standard", "", "zh"); err != nil {
		t.Fatal(err)
	}
	if err := s.st.FinishSummary(ctx, id, original, "test", nil); err != nil {
		t.Fatal(err)
	}

	// Batch 1: script-only rewrite
	rw, err := s.st.AddComment(ctx, id, "summary", "rewrite", "任务 B：井依璞负责", "任务 B：井依璞负责（已确认）", "tester", "occ:0", "")
	if err != nil {
		t.Fatal(err)
	}
	post := func(handler http.HandlerFunc, payload any, wantStatus int) {
		t.Helper()
		data, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		r := mux.SetURLVars(httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(data)), map[string]string{"id": id})
		handler(w, r)
		if w.Code != wantStatus {
			t.Fatalf("status %d, want %d: %s", w.Code, wantStatus, w.Body.String())
		}
	}
	post(s.applyRevisions, map[string]any{
		"original":  original,
		"content":   afterScript,
		"revisions": map[string]string{rw.ID: rw.Body},
	}, http.StatusOK)

	// Batch 2: anchored comment on person name must pass exact line & anchorLine to LLM
	cmt, err := s.st.AddComment(ctx, id, "summary", "comment", "井依璞", "钟奇峰", "tester", "occ:2", "")
	if err != nil {
		t.Fatal(err)
	}
	var sawLine bool
	var sawScopeRule bool
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Messages []struct{ Content string }
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
			return
		}
		if len(req.Messages) == 2 {
			sawScopeRule = strings.Contains(req.Messages[0].Content, "NEVER replace other occurrences")
			sawLine = strings.Contains(req.Messages[1].Content, `"line":5`) &&
				strings.Contains(req.Messages[1].Content, `"anchorLine":"- 任务 B：井依璞负责（已确认）"`)
		}
		json.NewEncoder(w).Encode(map[string]any{
			"choices": []any{map[string]any{
				"message": map[string]string{
					"content": `{"edits":[{"start":5,"end":5,"text":"- 任务 B：钟奇峰负责（已确认）"}]}`,
				},
			}},
		})
	}))
	defer model.Close()
	if err := s.st.SaveSummarySettings(ctx, store.SummarySettings{BaseURL: model.URL, Model: "local-test"}); err != nil {
		t.Fatal(err)
	}
	post(s.applyRevisions, map[string]any{
		"original":  afterScript,
		"content":   afterScript,
		"revisions": map[string]string{cmt.ID: cmt.Body},
		"locations": map[string]any{
			cmt.ID: map[string]any{"line": 5, "anchorLine": "- 任务 B：井依璞负责（已确认）"},
		},
	}, http.StatusOK)
	if !sawLine || !sawScopeRule {
		t.Fatalf("model did not receive anchored line context or scope rule: line=%v rule=%v", sawLine, sawScopeRule)
	}

	assertState := func(wantContent string, wantUndoable int, wantApplied int) {
		t.Helper()
		sm, err := s.st.GetSummary(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if sm.Content != wantContent || sm.UndoableRevisions != wantUndoable {
			t.Fatalf("summary content=%q undoable=%d, want %q / %d", sm.Content, sm.UndoableRevisions, wantContent, wantUndoable)
		}
		cs, err := s.st.ListComments(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		applied := 0
		for _, c := range cs {
			if c.Applied {
				applied++
			}
		}
		if applied != wantApplied {
			t.Fatalf("applied=%d, want %d", applied, wantApplied)
		}
	}

	assertState(afterModel, 2, 2)

	// Reject stale content on undo
	post(s.undoRevision, map[string]any{"content": original}, http.StatusConflict)
	assertState(afterModel, 2, 2)

	// Undo batch 2 -> restores afterScript and moves comment back to pending
	post(s.undoRevision, map[string]any{"content": afterModel}, http.StatusOK)
	assertState(afterScript, 1, 1)

	// Undo batch 1 -> restores original and moves rewrite back to pending
	post(s.undoRevision, map[string]any{"content": afterScript}, http.StatusOK)
	assertState(original, 0, 0)

	// Nothing left to undo
	post(s.undoRevision, map[string]any{"content": original}, http.StatusConflict)

	// Re-apply once and verify FinishSummary clears undo history
	post(s.applyRevisions, map[string]any{
		"original":  original,
		"content":   afterScript,
		"revisions": map[string]string{rw.ID: rw.Body},
	}, http.StatusOK)
	assertState(afterScript, 1, 1)
	if err := s.st.FinishSummary(ctx, id, "# 全新纪要", "test", nil); err != nil {
		t.Fatal(err)
	}
	assertState("# 全新纪要", 0, 1)
}
