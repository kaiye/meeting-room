package asr

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/kaiye/meeting-room/internal/child"
)

// The desktop binary pins every archive, including transitive wheels. No pip,
// system Python, or separate release asset is needed on the user's machine.
//
//go:embed windows-runtime.json
var windowsLock []byte

type runtimeFile struct {
	URL    string
	SHA256 string
	Size   int64
}

func runtimeDir() string {
	return filepath.Join(os.Getenv("MEETING_ROOM_MODEL_DIR"), fmt.Sprintf("python-%x", sha256.Sum256(windowsLock))[:23])
}

func WindowsRuntimeReady() bool {
	for _, name := range []string{"python.exe", "python312.dll", "python312._pth", ".ready"} {
		if info, err := os.Stat(filepath.Join(runtimeDir(), name)); err != nil || !info.Mode().IsRegular() {
			return false
		}
	}
	return true
}

func fetchRuntimeFile(client *http.Client, f runtimeFile, dest string, progress func(int64)) error {
	if r, err := os.Open(dest); err == nil {
		h := sha256.New()
		n, err := io.Copy(h, io.LimitReader(r, f.Size+1))
		r.Close()
		if err == nil && n == f.Size && fmt.Sprintf("%x", h.Sum(nil)) == f.SHA256 {
			progress(n)
			return nil
		}
		if err := os.Remove(dest); err != nil {
			return err
		}
	}
	resp, err := client.Get(f.URL)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download %s: %s", path.Base(f.URL), resp.Status)
	}
	tmp, err := os.CreateTemp(filepath.Dir(dest), ".download-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	h := sha256.New()
	tracker := &byteCounter{report: progress}
	n, err := io.Copy(io.MultiWriter(tmp, h, tracker), io.LimitReader(resp.Body, f.Size+1))
	closeErr := tmp.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if n != f.Size || fmt.Sprintf("%x", h.Sum(nil)) != f.SHA256 {
		return fmt.Errorf("size or checksum mismatch for %s", path.Base(f.URL))
	}
	return os.Rename(tmp.Name(), dest)
}

type byteCounter struct {
	n      int64
	report func(int64)
}

func (c *byteCounter) Write(b []byte) (int, error) {
	c.n += int64(len(b))
	c.report(c.n)
	return len(b), nil
}

func unpackRuntimeFile(archive, dest string) error {
	z, err := zip.OpenReader(archive)
	if err != nil {
		return err
	}
	defer z.Close()
	for _, f := range z.File {
		if f.FileInfo().IsDir() {
			continue
		}
		if !f.Mode().IsRegular() || strings.ContainsAny(f.Name, "\\:") || !filepath.IsLocal(filepath.FromSlash(f.Name)) {
			return fmt.Errorf("invalid runtime entry %q", f.Name)
		}
		name := filepath.Join(dest, filepath.FromSlash(f.Name))
		if err := os.MkdirAll(filepath.Dir(name), 0700); err != nil {
			return err
		}
		src, err := f.Open()
		if err != nil {
			return err
		}
		err = writeRuntimeFile(name, src)
		src.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

func writeRuntimeFile(name string, src io.Reader) error {
	out, err := os.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, src)
	closeErr := out.Close()
	if err != nil {
		return err
	}
	return closeErr
}

// Called under the installer lock. Keep verified archives after a network
// failure, but expose the new environment only after an actual import test.
func InstallWindowsRuntime(dir string, progress func(int64, int64)) error {
	var files []runtimeFile
	if err := json.Unmarshal(windowsLock, &files); err != nil {
		return err
	}
	target := runtimeDir()
	cache := target + ".downloads"
	if err := os.MkdirAll(cache, 0700); err != nil {
		return err
	}
	stage, err := os.MkdirTemp(filepath.Dir(target), ".python-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	var done, total int64
	for _, f := range files {
		total += f.Size
	}
	progress(0, total)
	client := &http.Client{Timeout: 5 * time.Minute}
	for i, f := range files {
		dest := filepath.Join(cache, f.SHA256)
		for attempt := 0; attempt < 3; attempt++ {
			if attempt > 0 {
				time.Sleep(time.Duration(attempt) * time.Second)
			}
			err = fetchRuntimeFile(client, f, dest, func(n int64) { progress(done+n, total) })
			if err == nil {
				break
			}
		}
		if err != nil {
			return err
		}
		done += f.Size
		out := stage
		if i > 0 {
			out = filepath.Join(stage, "packages")
		}
		if err := unpackRuntimeFile(dest, out); err != nil {
			return err
		}
	}
	if err := os.WriteFile(filepath.Join(stage, "python312._pth"), []byte("python312.zip\n.\npackages\nimport site\n"), 0600); err != nil {
		return err
	}
	// Include the app-local MSVC runtime for PCs without Visual Studio.
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if strings.ToLower(filepath.Ext(entry.Name())) != ".dll" {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(stage, entry.Name()), data, 0600); err != nil {
			return err
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	cmd := child.Hidden(exec.CommandContext(ctx, filepath.Join(stage, "python.exe"), "-B", "-X", "utf8", "-c",
		"import sys,sqlite3,multipart; sys.path.insert(0,sys.argv[1]); import cpu_asr", dir))
	cmd.Dir = stage
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("local inference setup: %w %s", err, out)
	}
	if err := os.WriteFile(filepath.Join(stage, ".ready"), []byte("ok"), 0600); err != nil {
		return err
	}
	if _, err := os.Stat(target); err == nil {
		// Only a broken runtime with this lock can be present here.
		if WindowsRuntimeReady() {
			return nil
		}
		if err := os.Rename(target, stage+".old"); err != nil {
			return err
		}
		defer os.RemoveAll(stage + ".old")
	}
	if err := os.Rename(stage, target); err != nil {
		return err
	}
	_ = os.RemoveAll(cache)
	return nil
}
