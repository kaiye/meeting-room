package store

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestCopyLibrary(t *testing.T) {
	root := t.TempDir()
	from := filepath.Join(root, "old 会议 #1's %")
	dest := filepath.Join(root, "新 library")
	db, err := Connect(context.Background(), filepath.Join(from, "meetingroom.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	folders := map[string]string{"meetings": "meetings", "speaker_clips": "speakers"}
	for table, folder := range folders {
		dir := filepath.Join(from, folder)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		audio := filepath.Join(dir, "音频.wav")
		if err := os.WriteFile(audio, []byte(folder), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := db.db.Exec("CREATE TABLE " + table + " (audio_path TEXT)"); err != nil {
			t.Fatal(err)
		}
		if _, err := db.db.Exec("INSERT INTO "+table+" VALUES (?)", audio); err != nil {
			t.Fatal(err)
		}
	}
	if err := CopyLibrary(from, filepath.Join(from, "nested")); err == nil {
		t.Fatal("nested destination allowed")
	}
	if err := CopyLibrary(from, dest); err != nil {
		t.Fatal(err)
	}
	if err := CopyLibrary(from, dest); err == nil {
		t.Fatal("overwrote existing data")
	}
	copy, err := Connect(context.Background(), filepath.Join(dest, "meetingroom.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer copy.Close()
	for table, folder := range folders {
		for path, st := range map[string]*Store{from: db, dest: copy} {
			var name string
			if err := st.db.Get(&name, "SELECT audio_path FROM "+table); err != nil {
				t.Fatal(err)
			}
			content, err := os.ReadFile(name)
			if err != nil || string(content) != folder || name != filepath.Join(path, folder, "音频.wav") {
				t.Fatal(name, err)
			}
		}
	}
}
