package summarize

import (
	"strings"
	"testing"
)

func TestLocalEdits(t *testing.T) {
	lines := []string{"# 会议纪要", "- **会议时间**：14:15 – 15:00", "已使用 UI Test", "## 行动项", "- 明天提交报告", "## 附录", "保留原文。"}
	result, err := applyEdits(lines, "```json\n"+`{"edits":[{"start":4,"end":5,"text":""},{"start":2,"end":2,"text":"- **会议时间**：11:30 – 12:00"}]}`+"\n```")
	if err != nil || result != "# 会议纪要\n- **会议时间**：11:30 – 12:00\n已使用 UI Test\n## 附录\n保留原文。" {
		t.Fatalf("localized result %q, %v", result, err)
	}
	if _, err := applyEdits([]string{"标题", "主要内容"}, `{"edits":[{"start":1,"end":2,"text":"全部换掉"}]}`); err == nil {
		t.Error("accepted a wholesale replacement of short minutes")
	}
	for _, response := range []string{
		"replacement summary", `{}`, `{"edits":[]}`, `{"edits":[{"start":1,"end":1,"text":"# 会议纪要"}]}`, `{"edits":[{"start":1,"end":1}]}`,
		`{"edits":[{"start":0,"end":1,"text":"test"}]}`,
		`{"edits":[{"start":1,"end":8,"text":"test"}]}`,
		`{"edits":[{"start":2,"end":3,"text":"x"},{"start":3,"end":4,"text":"y"}]}`,
		`{"edits":[{"start":1,"end":7,"text":""}]}`,
		`{"edits":[{"start":1,"end":1,"text":"` + strings.Repeat("x", 100) + `"}]}`,
	} {
		if _, err := applyEdits(lines, response); err == nil {
			t.Errorf("accepted unsafe patch %q", response)
		}
	}
}
