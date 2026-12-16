package asr

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"
)

func TestRuntimeLock(t *testing.T) {
	var files []runtimeFile
	if err := json.Unmarshal(windowsLock, &files); err != nil {
		t.Fatal(err)
	}
	if len(files) < 2 {
		t.Fatal("missing runtime dependencies")
	}
	for i, f := range files {
		u, err := url.Parse(f.URL)
		host := "files.pythonhosted.org"
		if i == 0 {
			host = "www.python.org"
		}
		if err != nil || u.Scheme != "https" || u.Host != host || f.Size <= 0 {
			t.Fatal(f.URL)
		}
		if b, err := hex.DecodeString(f.SHA256); err != nil || len(b) != sha256.Size {
			t.Fatal("invalid digest", f.URL)
		}
	}
}

func TestRuntimeDownloadAndRetry(t *testing.T) {
	good := "verified data"
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/short":
			fmt.Fprint(w, good[:4])
		case "/corrupt":
			fmt.Fprint(w, "VERIFIED DATA")
		case "/oversize":
			fmt.Fprint(w, good+"!")
		case "/ok":
			fmt.Fprint(w, good)
		default:
			http.Error(w, "offline", 503)
		}
	}))
	defer s.Close()
	dest := filepath.Join(t.TempDir(), "cached")
	var progress int64
	fetch := func(route string) error {
		f := runtimeFile{URL: s.URL + route, Size: int64(len(good)), SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(good)))}
		return fetchRuntimeFile(s.Client(), f, dest, func(n int64) { progress = n })
	}
	for _, route := range []string{"/short", "/corrupt", "/oversize", "/offline"} {
		if fetch(route) == nil {
			t.Fatal("accepted", route)
		}
		if _, err := os.Stat(dest); !os.IsNotExist(err) {
			t.Fatal("published failed archive")
		}
	}
	if err := os.WriteFile(dest, []byte("invalid"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := fetch("/ok"); err != nil || progress != int64(len(good)) {
		t.Fatal(progress, err)
	}
	if err := fetch("/offline"); err != nil {
		t.Fatal("could not reuse verified cache", err)
	}
}

func TestRuntimeExtraction(t *testing.T) {
	root := t.TempDir()
	for i, name := range []string{"module/__init__.py", "../escape", "/abs", "C:/escape", "a\\..\\escape"} {
		file := filepath.Join(root, "test.zip")
		out, err := os.Create(file)
		if err != nil {
			t.Fatal(err)
		}
		z := zip.NewWriter(out)
		entry, err := z.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = entry.Write([]byte("demo")); err != nil {
			t.Fatal(err)
		}
		if err = z.Close(); err != nil {
			t.Fatal(err)
		}
		out.Close()
		err = unpackRuntimeFile(file, filepath.Join(root, "packages"))
		if (err == nil) != (i == 0) {
			t.Fatal(name, err)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "escape")); !os.IsNotExist(err) {
		t.Fatal("escaped runtime directory")
	}
}
