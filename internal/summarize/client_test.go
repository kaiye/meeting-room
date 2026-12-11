package summarize

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestChatReasoningEffortPayload(t *testing.T) {
	for _, effort := range []string{"", "high"} {
		t.Run("effort="+effort, func(t *testing.T) {
			var got map[string]any
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if err := json.NewDecoder(r.Body).Decode(&got); err != nil {
					t.Errorf("decode request: %v", err)
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"choices": []map[string]any{
						{"message": map[string]string{"content": "ok"}},
					},
				})
			}))
			defer srv.Close()

			c := New(srv.URL, "codex/gpt-6.1-sol", "")
			c.ReasoningEffort = effort
			res, err := c.Chat(context.Background(), "sys", "usr")
			if err != nil {
				t.Fatalf("Chat error: %v", err)
			}
			if res != "ok" {
				t.Fatalf("Chat = %q, want ok", res)
			}
			val, exists := got["reasoning_effort"]
			if effort == "" && exists {
				t.Fatalf("reasoning_effort should be omitted when empty, got %v", val)
			}
			if effort != "" && val != effort {
				t.Fatalf("reasoning_effort = %v, want %q", val, effort)
			}
		})
	}
}
