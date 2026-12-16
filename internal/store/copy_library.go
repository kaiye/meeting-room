package store

import (
	"database/sql"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// CopyLibrary is run before the desktop server starts. The original library
// stays intact even if the copy, database check or final rename fails.
func CopyLibrary(from, to string) error {
	if !filepath.IsAbs(from) || !filepath.IsAbs(to) {
		return fmt.Errorf("absolute library paths required")
	}
	from = filepath.Clean(from)
	to = filepath.Clean(to)
	source, err := filepath.EvalSymlinks(from)
	if err != nil {
		return err
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(to))
	if err != nil {
		return err
	}
	dest := filepath.Join(parent, filepath.Base(to))
	if rel, err := filepath.Rel(source, dest); err == nil && (rel == "." || filepath.IsLocal(rel)) {
		return fmt.Errorf("choose a destination outside the current library")
	}
	if _, err := os.Lstat(dest); !os.IsNotExist(err) {
		return fmt.Errorf("destination already exists or is inaccessible")
	}
	stage, err := os.MkdirTemp(parent, ".meeting-room-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	for _, folder := range []string{"meetings", "speakers"} {
		base := filepath.Join(source, folder)
		if _, err := os.Lstat(base); os.IsNotExist(err) {
			continue
		}
		err := filepath.WalkDir(base, func(name string, e fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			rel, err := filepath.Rel(source, name)
			if err != nil {
				return err
			}
			target := filepath.Join(stage, rel)
			if e.IsDir() {
				return os.Mkdir(target, 0700)
			}
			if !e.Type().IsRegular() {
				return fmt.Errorf("unsupported file in meeting library: %s", rel)
			}
			in, err := os.Open(name)
			if err != nil {
				return err
			}
			defer in.Close()
			out, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
			if err != nil {
				return err
			}
			_, err = out.ReadFrom(in)
			closeErr := out.Close()
			if err != nil {
				return err
			}
			return closeErr
		})
		if err != nil {
			return err
		}
	}
	if err := copyDatabase(from, to, stage); err != nil {
		return err
	}
	return os.Rename(stage, dest)
}

func copyDatabase(from, to, stage string) error {
	file := "meetingroom.db"
	// VACUUM INTO includes committed rows in the WAL. Do not copy a live
	// sqlite file by itself or carry over stale -wal/-shm files.
	uri := func(name string) string {
		return "file:" + strings.NewReplacer("%", "%25", "?", "%3F", "#", "%23").Replace(filepath.ToSlash(name))
	}
	src, err := sql.Open("sqlite", uri(filepath.Join(from, file))+"?mode=ro")
	if err != nil {
		return err
	}
	defer src.Close()
	name := filepath.Join(stage, file)
	if _, err = src.Exec("VACUUM INTO ?", name); err != nil {
		return err
	}
	db, err := sql.Open("sqlite", uri(name)+"?mode=rw")
	if err != nil {
		return err
	}
	defer db.Close()
	sep := string(os.PathSeparator)
	for _, table := range []string{"meetings", "speaker_clips"} {
		_, err = db.Exec("UPDATE "+table+" SET audio_path = ?2 || substr(audio_path, length(?1)+1) WHERE substr(audio_path,1,length(?1)) = ?1 COLLATE NOCASE", from+sep, to+sep)
		if err != nil {
			return err
		}
	}
	var check string
	if err := db.QueryRow("PRAGMA quick_check").Scan(&check); err != nil {
		return err
	}
	if check != "ok" {
		return fmt.Errorf("database check: %s", check)
	}
	return nil
}
