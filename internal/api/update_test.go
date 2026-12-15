package api

import (
	"context"
	"testing"
)

func TestReadyForUpdate(t *testing.T) {
	s, id := recoveryServer(t)
	ctx := context.Background()
	if !s.ReadyForUpdate(ctx) {
		t.Fatal("an interrupted recording must not block an update")
	}
	s.liveActive[id] = true
	if s.ReadyForUpdate(ctx) {
		t.Fatal("live recording or finalization")
	}
	delete(s.liveActive, id)
	s.applyingRevisions.Store(id, true)
	if s.ReadyForUpdate(ctx) {
		t.Fatal("revision in progress")
	}
	s.applyingRevisions.Delete(id)
	s.downloads = map[string]downloadStatus{"test": {State: "downloading"}}
	if s.ReadyForUpdate(ctx) {
		t.Fatal("downloading model")
	}
	delete(s.downloads, "test")
	for _, kind := range []string{"transcribe", "summarize"} {
		job, err := s.st.CreateJob(ctx, id, kind)
		if err != nil {
			t.Fatal(err)
		}
		if s.ReadyForUpdate(ctx) {
			t.Fatalf("queued %s", kind)
		}
		if _, err = s.st.ClaimNextJob(ctx); err != nil {
			t.Fatal(err)
		}
		if s.ReadyForUpdate(ctx) {
			t.Fatalf("running %s", kind)
		}
		if err = s.st.FinishJob(ctx, job.ID, "completed", nil); err != nil {
			t.Fatal(err)
		}
		if !s.ReadyForUpdate(ctx) {
			t.Fatalf("finished %s", kind)
		}
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if s.ReadyForUpdate(canceled) {
		t.Fatal("failed status query must not imply idle")
	}
}
