package api

import (
	"encoding/json"
	"github.com/gorilla/mux"
	"github.com/kaiye/meeting-room/internal/asr"
	"github.com/kaiye/meeting-room/internal/child"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func runtimeReady() bool {
	if asr.WindowsDesktop() {
		return asr.WindowsRuntimeReady()
	}
	if os.Getenv("MEETING_ROOM_DESKTOP") == "" {
		return true
	}
	dir := os.Getenv("MEETING_ROOM_ASR_DIR")
	lock, err := os.ReadFile(filepath.Join(dir, "runtime.lock"))
	fields := strings.Fields(string(lock))
	link, _ := os.Readlink(filepath.Join(dir, ".venv"))
	return err == nil && len(fields) == 2 && link == "runtime-"+fields[0]
}

type downloadStatus struct {
	RuntimeBytes, RuntimeTotal int64  `json:"-"`
	Stage                      string `json:"-"`
	State                      string `json:"state"`
	Error                      string `json:"error,omitempty"`
}

type installProgress struct {
	downloadStatus
	Stage   string `json:"stage,omitempty"`
	Bytes   int64  `json:"bytes,omitempty"`
	Total   int64  `json:"total,omitempty"`
	Updated int64  `json:"updated,omitempty"`
	Stalled bool   `json:"stalled,omitempty"`
	Step    int    `json:"step,omitempty"`
	Steps   int    `json:"steps,omitempty"`
}

func modelProgress(m asr.LocalModel, fallback downloadStatus) installProgress {
	p := installProgress{downloadStatus: fallback, Stage: fallback.Stage}
	if fallback.State == "downloading" && fallback.Stage == "runtime" {
		if asr.WindowsDesktop() {
			p.Bytes, p.Total = fallback.RuntimeBytes, fallback.RuntimeTotal
			return p
		}
		dir := os.Getenv("MEETING_ROOM_ASR_DIR")
		lock, _ := os.ReadFile(filepath.Join(dir, "runtime.lock"))
		if fields := strings.Fields(string(lock)); len(fields) == 2 {
			p.Total, _ = strconv.ParseInt(fields[1], 10, 64)
		}
		files, _ := filepath.Glob(filepath.Join(dir, "install.*", "runtime.tar.gz"))
		for _, file := range files {
			if info, err := os.Stat(file); err == nil && info.Size() > p.Bytes {
				p.Bytes = info.Size()
			}
		}
		return p
	}
	if asr.Installed(m) && runtimeReady() {
		return installProgress{downloadStatus: downloadStatus{State: "installed"}}
	}
	file := strings.TrimSuffix(asr.Manifest(m.ID), ".path") + ".progress"
	data, err := os.ReadFile(file)
	if err == nil {
		var saved installProgress
		if json.Unmarshal(data, &saved) == nil {
			if saved.State == "downloading" && time.Now().Unix()-saved.Updated > 30 {
				saved.State = "failed"
				saved.Error = "Installer stopped reporting progress."
			}
			if saved.State == "installed" {
				return p
			}
			return saved
		}
	}
	return p
}

func (s *Server) localModels(w http.ResponseWriter, r *http.Request) {
	s.modelMu.Lock()
	defer s.modelMu.Unlock()
	type row struct {
		asr.LocalModel
		installProgress
		Available bool `json:"available"`
	}
	rows := []row{}
	for _, m := range asr.Catalog {
		rows = append(rows, row{m, modelProgress(m, s.downloads[m.ID]), m.Available(s.cfg.ASRDir)})
	}
	writeJSON(w, 200, rows)
}
func (s *Server) installModel(w http.ResponseWriter, r *http.Request) {
	for _, m := range asr.Catalog {
		if m.ID != mux.Vars(r)["model"] {
			continue
		}
		if !m.Available(s.cfg.ASRDir) {
			writeError(w, 400, "此模型的本机运行环境未安装或不兼容")
			return
		}
		s.modelMu.Lock()
		if state := modelProgress(m, s.downloads[m.ID]).State; state != "installed" && state != "downloading" {
			_ = os.Remove(strings.TrimSuffix(asr.Manifest(m.ID), ".path") + ".progress")
			s.downloads[m.ID] = downloadStatus{State: "downloading"}
			if !runtimeReady() {
				s.downloads[m.ID] = downloadStatus{State: "downloading", Stage: "runtime"}
			}
			go func(m asr.LocalModel) {
				s.runtimeMu.Lock()
				if !runtimeReady() {
					var out []byte
					var err error
					if asr.WindowsDesktop() {
						err = asr.InstallWindowsRuntime(s.cfg.ASRDir, func(done, total int64) {
							s.modelMu.Lock()
							s.downloads[m.ID] = downloadStatus{State: "downloading", Stage: "runtime", RuntimeBytes: done, RuntimeTotal: total}
							s.modelMu.Unlock()
						})
					} else {
						out, err = exec.Command("/bin/bash", filepath.Join(s.cfg.ASRDir, "install-runtime.sh")).CombinedOutput()
					}
					if err != nil {
						s.modelMu.Lock()
						s.downloads[m.ID] = downloadStatus{State: "failed", Error: strings.TrimSpace(string(out) + " " + err.Error())}
						s.modelMu.Unlock()
						s.runtimeMu.Unlock()
						return
					}
				}
				s.runtimeMu.Unlock()
				s.modelMu.Lock()
				if asr.WindowsDesktop() && asr.Installed(m) {
					s.downloads[m.ID] = downloadStatus{State: "installed"}
					s.modelMu.Unlock()
					return
				}
				s.downloads[m.ID] = downloadStatus{State: "downloading"}
				s.modelMu.Unlock()
				cmd := exec.Command(asr.Python(s.cfg.ASRDir), filepath.Join(s.cfg.ASRDir, "install_model.py"), m.Hub, m.Repository, asr.Manifest(m.ID))
				out, err := child.Hidden(cmd).Output()
				result := downloadStatus{State: "installed"}
				if err != nil {
					detail := strings.TrimSpace(string(out))
					if detail == "" {
						detail = err.Error()
					}
					result = downloadStatus{State: "failed", Error: detail}
				}
				s.modelMu.Lock()
				s.downloads[m.ID] = result
				s.modelMu.Unlock()
			}(m)
		}
		s.modelMu.Unlock()
		writeJSON(w, 202, map[string]bool{"ok": true})
		return
	}
	writeError(w, 404, "未知模型")
}

func (s *Server) removeLocalModel(w http.ResponseWriter, r *http.Request) {
	for _, m := range asr.Catalog {
		if m.ID != mux.Vars(r)["model"] {
			continue
		}
		s.modelMu.Lock()
		defer s.modelMu.Unlock()
		ts, err := s.st.GetTranscribeSettings(r.Context())
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
		ts = s.effectiveTranscribe(ts)
		busy, err := s.st.HasActiveTranscribeJobs(r.Context())
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
		if modelProgress(m, s.downloads[m.ID]).State == "downloading" || (ts.Mode == "local" && ts.Model == m.ID) || busy || s.HasActiveLive() {
			writeError(w, 409, "请在转录与下载结束后，切换并保存其他模型，再移除此模型")
			return
		}
		manifest := asr.Manifest(m.ID)
		if err := os.Remove(manifest); err != nil && !os.IsNotExist(err) {
			writeError(w, 500, err.Error())
			return
		}
		delete(s.downloads, m.ID)
		_ = os.Remove(strings.TrimSuffix(manifest, ".path") + ".progress")
		if err := os.RemoveAll(strings.TrimSuffix(manifest, ".path") + ".cache"); err != nil {
			writeError(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
		return
	}
	writeError(w, 404, "未知模型")
}
