package main

import (
	"context"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/kaiye/meeting-room/internal/api"
	"github.com/kaiye/meeting-room/internal/asr"
	"github.com/kaiye/meeting-room/internal/config"
	"github.com/kaiye/meeting-room/internal/jobs"
	"github.com/kaiye/meeting-room/internal/store"
	"github.com/kaiye/meeting-room/internal/summarize"
	"github.com/kaiye/meeting-room/internal/ws"
)

func main() {
	if len(os.Args) == 4 && os.Args[1] == "--copy-library" && asr.WindowsDesktop() {
		if err := store.CopyLibrary(os.Args[2], os.Args[3]); err != nil {
			log.Fatal(err)
		}
		return
	}
	cfg := config.FromEnv()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := os.MkdirAll(cfg.DataDir, 0o755); err != nil {
		log.Fatalf("create data dir: %v", err)
	}

	st, err := store.Connect(ctx, cfg.DatabasePath)
	if err != nil {
		log.Fatalf("connect database: %v", err)
	}
	defer st.Close()
	if err := st.Migrate(ctx); err != nil {
		log.Fatalf("migrate: %v", err)
	}
	if err := st.SeedTemplates(ctx, summarize.SeedTemplates()); err != nil {
		log.Fatalf("seed templates: %v", err)
	}

	hub := ws.NewHub()
	asrMgr := asr.NewManager(cfg.ASRDir, asr.LocalPort(), time.Duration(cfg.ASRIdleMinutes)*time.Minute)
	asrMgr.SetOnChange(func(status asr.Status) {
		hub.Broadcast(map[string]any{"type": "asr-status", "asr": status})
	})

	worker := jobs.NewWorker(cfg, st, hub, asrMgr)
	go worker.Run(ctx)

	apiSrv := api.NewServer(cfg, st, hub, asrMgr)
	go asrMgr.RunIdleReaper(ctx, func(checkCtx context.Context) bool {
		if apiSrv.HasActiveLive() {
			return true
		}
		busy, err := st.HasActiveTranscribeJobs(checkCtx)
		return err == nil && busy
	})

	var handler http.Handler = apiSrv.Router()
	if instance := os.Getenv("MEETING_ROOM_DESKTOP"); instance != "" {
		go func() { _, _ = io.Copy(io.Discard, os.Stdin); stop() }()
		next := handler
		handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if asr.WindowsDesktop() {
				if cookie, err := r.Cookie("meetingRoom"); err != nil || cookie.Value != instance {
					http.Error(w, "forbidden", http.StatusForbidden)
					return
				}
			}
			origin := r.Header.Get("Origin")
			if r.Host != cfg.Addr || r.Header.Get("Sec-Fetch-Site") == "cross-site" || (origin != "" && origin != "http://"+cfg.Addr) {
				http.Error(w, "forbidden origin", http.StatusForbidden)
				return
			}
			if r.URL.Path == "/healthz" {
				w.Header().Set("X-Meeting-Room-Instance", instance)
				if r.URL.Query().Get("update") == "1" && apiSrv.ReadyForUpdate(r.Context()) {
					w.Header().Set("X-Meeting-Room-Idle", "1")
				}
			}
			next.ServeHTTP(w, r)
		})
	}
	srv := &http.Server{
		Addr:    cfg.Addr,
		Handler: handler,
		// Uploads and long polls are fine; WriteTimeout stays generous.
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		srv.Shutdown(shutdownCtx)
	}()

	if cfg.APIToken == "" {
		log.Printf("WARNING: MEETING_ROOM_API_TOKEN is empty — API is unauthenticated (dev only)")
	}

	log.Printf("Meeting Room listening on %s", cfg.Addr)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("server: %v", err)
	}
	if os.Getenv("MEETING_ROOM_DESKTOP") != "" && ctx.Err() != nil {
		_, _ = asrMgr.Stop(context.Background())
	}

}
