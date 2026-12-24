package store

import (
	"context"
	"strings"
	"testing"
)

func TestSearchMeetingsTitleAndSummaryFuzzy(t *testing.T) {
	ctx := context.Background()
	st := testStore(t)

	m1, err := st.CreateMeeting(ctx, "Game Maker Weekly 2026-12-23", "zh", "", "live")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.StartSummarizeJob(ctx, m1.ID, "standard", "", "zh"); err != nil {
		t.Fatal(err)
	}
	if err := st.FinishSummary(ctx, m1.ID, "# 会议纪要\n- **设计规范**：引入 DesignLoop 提供的 Shopee Mobile 设计及交互规范\n| 任务 | 负责人 |\n| --- | --- |\n| 动效推荐 | 钟奇峰 |", "test", nil); err != nil {
		t.Fatal(err)
	}

	m2, err := st.CreateMeeting(ctx, "产品评审会", "zh", "", "import")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.StartSummarizeJob(ctx, m2.ID, "standard", "", "zh"); err != nil {
		t.Fatal(err)
	}
	if err := st.FinishSummary(ctx, m2.ID, "## 结论\n下周上线新的结算流程与灰度开关。", "test", nil); err != nil {
		t.Fatal(err)
	}

	m3, err := st.CreateMeeting(ctx, "空白记录", "zh", "", "live")
	if err != nil {
		t.Fatal(err)
	}
	_ = m3

	// Empty query returns all meetings with no search metadata.
	all, err := st.SearchMeetings(ctx, "   ")
	if err != nil || len(all) != 3 {
		t.Fatalf("empty search got %d, err=%v", len(all), err)
	}
	if all[0].MatchIn != "" || all[0].SummarySnippet != "" {
		t.Fatalf("unexpected metadata on empty query: %+v", all[0])
	}

	// Summary substring match (case-insensitive English) returns clean snippet without Markdown markers.
	res, err := st.SearchMeetings(ctx, "designloop")
	if err != nil || len(res) != 1 || res[0].ID != m1.ID {
		t.Fatalf("summary match failed: %+v, err=%v", res, err)
	}
	if res[0].MatchIn != "summary" {
		t.Fatalf("expected matchIn=summary, got %q", res[0].MatchIn)
	}
	if !strings.Contains(res[0].SummarySnippet, "DesignLoop") || strings.Contains(res[0].SummarySnippet, "**") {
		t.Fatalf("unexpected snippet: %q", res[0].SummarySnippet)
	}

	// Fuzzy subsequence match across skipped characters in summary ("设计规范" matches "设计及交互规范",
	// and "灰度开关" / "结算灰度" fuzzy matches within compact window).
	res, err = st.SearchMeetings(ctx, "结算灰度")
	if err != nil || len(res) != 1 || res[0].ID != m2.ID {
		t.Fatalf("fuzzy summary match failed: %+v, err=%v", res, err)
	}

	// Multi-token search spanning title + summary.
	res, err = st.SearchMeetings(ctx, "weekly 钟奇峰")
	if err != nil || len(res) != 1 || res[0].ID != m1.ID || res[0].MatchIn != "both" {
		t.Fatalf("multi-token cross-field match failed: %+v, err=%v", res, err)
	}

	// Title-only match still works even without a summary.
	res, err = st.SearchMeetings(ctx, "空白")
	if err != nil || len(res) != 1 || res[0].ID != m3.ID || res[0].MatchIn != "title" || res[0].SummarySnippet != "" {
		t.Fatalf("title-only match failed: %+v, err=%v", res, err)
	}

	// Unrelated scattered characters far apart must not produce false fuzzy matches.
	res, err = st.SearchMeetings(ctx, "会灰")
	if err != nil || len(res) != 0 {
		t.Fatalf("unexpected false-positive fuzzy match: %+v, err=%v", res, err)
	}
}
