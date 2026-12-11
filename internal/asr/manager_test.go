package asr

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestIsLocalURL(t *testing.T) {
	m := NewManager("", 8100, 15*time.Minute)
	cases := []struct {
		url  string
		want bool
	}{
		{"http://127.0.0.1:8100/v1", true},
		{"http://localhost:8100/v1", true},
		{"http://127.0.0.1:8100", true},
		{"http://127.0.0.1:7860/v1", false},
		{"https://api.openai.com/v1", false},
		{"http://192.168.1.10:8100/v1", false},
	}
	for _, tc := range cases {
		if got := m.IsLocalURL(tc.url); got != tc.want {
			t.Errorf("IsLocalURL(%q) = %v, want %v", tc.url, got, tc.want)
		}
	}
}

func TestManagedRequiresScriptsAndVenv(t *testing.T) {
	dir := t.TempDir()
	m := NewManager(dir, 8100, 15*time.Minute)
	if m.Managed() {
		t.Fatal("empty dir should not be managed")
	}
	for _, rel := range []string{"start.sh", "stop.sh", ".venv/bin/python"} {
		full := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if !m.Managed() {
		t.Fatal("dir with start.sh, stop.sh and .venv/bin/python should be managed")
	}
}
