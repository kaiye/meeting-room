package api

import (
	"context"
	"net/http"

	"github.com/kaiye/meeting-room/internal/asr"
)

func (s *Server) getASRStatus(w http.ResponseWriter, r *http.Request) {
	if s.asr == nil {
		writeJSON(w, http.StatusOK, asr.Status{Managed: false})
		return
	}
	writeJSON(w, http.StatusOK, s.asr.Status(r.Context()))
}

func (s *Server) startASR(w http.ResponseWriter, r *http.Request) {
	if s.asr == nil {
		writeError(w, http.StatusBadRequest, "本地转录引擎未托管")
		return
	}
	st, err := s.asr.Start(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) stopASR(w http.ResponseWriter, r *http.Request) {
	if s.asr == nil {
		writeError(w, http.StatusBadRequest, "本地转录引擎未托管")
		return
	}
	if s.HasStreamingLive() {
		writeError(w, http.StatusConflict, "当前有正在进行的实时录音，请先停止录音后再关闭转录引擎")
		return
	}
	if s.HasActiveLive() {
		writeError(w, http.StatusConflict, "刚结束的录音正在补录尾段，请稍候几秒待收尾完成后再关闭引擎")
		return
	}
	st, err := s.asr.Stop(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, st)
}

// HasActiveLive 返回当前进程是否仍有进行中的实时录音或尾段收尾。
func (s *Server) HasActiveLive() bool {
	s.liveMu.Lock()
	defer s.liveMu.Unlock()
	return len(s.liveActive) > 0
}

// HasStreamingLive 返回当前进程是否仍有正在采音的 live WebSocket 会话。
func (s *Server) HasStreamingLive() bool {
	s.liveMu.Lock()
	defer s.liveMu.Unlock()
	return len(s.liveStreaming) > 0
}

func (s *Server) ensureLocalASR(ctx context.Context, baseURL string) error {
	if s.asr == nil {
		return nil
	}
	return s.asr.EnsureRunning(ctx, baseURL)
}
