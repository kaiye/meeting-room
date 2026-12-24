package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/kaiye/meeting-room/internal/store"
)

func TestListMeetingsSearchQuery(t *testing.T) {
	ctx := context.Background()
	s, id := recoveryServer(t)
	if _, err := s.st.StartSummarizeJob(ctx, id, "standard", "", "zh"); err != nil {
		t.Fatal(err)
	}
	if err := s.st.FinishSummary(ctx, id, "# 周会\n- 本次重点评审 Shopee Mobile 设计规范", "test", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := s.st.CreateMeeting(ctx, "另一个会议", "zh", "", "import"); err != nil {
		t.Fatal(err)
	}

	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, "/api/v1/meetings?q="+url.QueryEscape("shopee 规范"), nil)
	s.listMeetings(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	var meetings []store.Meeting
	if err := json.Unmarshal(w.Body.Bytes(), &meetings); err != nil {
		t.Fatal(err)
	}
	if len(meetings) != 1 || meetings[0].ID != id {
		t.Fatalf("expected 1 matched meeting %s, got %+v", id, meetings)
	}
	if meetings[0].MatchIn != "summary" || meetings[0].SummarySnippet == "" {
		t.Fatalf("missing search snippet metadata: %+v", meetings[0])
	}
}
