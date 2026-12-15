package api

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/gorilla/mux"
	"github.com/kaiye/meeting-room/internal/asr"
	"github.com/kaiye/meeting-room/internal/jobs"
	"github.com/kaiye/meeting-room/internal/store"
	"github.com/kaiye/meeting-room/internal/transcribe"
)

func voicedPCM(seconds int) []byte {
	pcm := make([]byte, seconds*32000)
	for i := 0; i < len(pcm)/2; i++ {
		v := int16(9600 * math.Sin(2*math.Pi*173*float64(i)/16000))
		binary.LittleEndian.PutUint16(pcm[2*i:], uint16(v))
	}
	return pcm
}

func TestEnrollAddsVoiceprintForNextWindow(t *testing.T) {
	ctx := context.Background()
	s, id := recoveryServer(t)
	dir := filepath.Join(s.cfg.DataDir, "meetings", id)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "live.pcm"), voicedPCM(18), 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.st.SetMeetingParticipants(ctx, id, []string{"Other"}); err != nil {
		t.Fatal(err)
	}
	member, _, err := s.st.EnsureMember(ctx, "Sam Taylor", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.st.UpdateSpeaker(ctx, member.ID, member.Name, []string{"Sam"}, ""); err != nil {
		t.Fatal(err)
	}
	a := "A"
	segments := []store.TranscriptSegment{
		{StartMs: 0, EndMs: 3000, WindowIdx: 0, Speaker: &a, Text: "first"},
		{StartMs: 3000, EndMs: 6000, WindowIdx: 1, Speaker: &a, Text: "second"},
	}
	if err := s.st.AppendSegments(ctx, id, segments); err != nil {
		t.Fatal(err)
	}
	enroll := func(name string) {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"meetingId": id, "segmentId": segments[1].ID, "name": name, "applyAll": true})
		rec := httptest.NewRecorder()
		s.enrollSpeaker(rec, httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(body)))
		if rec.Code != http.StatusOK {
			t.Fatalf("enroll: %s", rec.Body.String())
		}
	}
	for i, name := range []string{"Sam", "Sam Taylor", "sam"} {
		if i == 2 {
			if err := s.st.SetMeetingParticipants(ctx, id, []string{"Other", "Sam", "Sam Taylor"}); err != nil {
				t.Fatal(err)
			}
		}
		enroll(name)
		m, err := s.st.GetMeeting(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(m.Participants, []string{"Other", "Sam Taylor"}) {
			t.Fatalf("roster: %v", m.Participants)
		}
		rt, err := jobs.RuntimeForSettings(ctx, s.cfg, s.st, store.TranscribeSettings{Mode: "remote", Model: "test-diarize"})
		if err != nil {
			t.Fatal(err)
		}
		jobs.PrepareSpeakers(ctx, s.st, rt.Client, m)
		if len(rt.Client.Speakers) != 1 || rt.Client.Speakers[0].Name != "Sam" {
			t.Fatal("next window did not receive the enrolled voiceprint")
		}
		clips, err := s.st.ListSpeakerClips(ctx, member.ID)
		if err != nil || len(clips) != 1 {
			t.Fatalf("clips=%d, err=%v", len(clips), err)
		}
		files, err := os.ReadDir(filepath.Join(s.cfg.DataDir, "speakers"))
		if err != nil || len(files) != 1 {
			t.Fatalf("files=%d, err=%v", len(files), err)
		}
	}
	for i, want := range []string{"A", "Sam", ""} {
		got, _, err := s.st.LastWindowSpeaker(ctx, id, i)
		if err != nil || got != want {
			t.Fatalf("window %d got %q, err=%v", i, got, err)
		}
	}
	testLiveVoiceprintRequests(t, s, id, filepath.Join(dir, "live.pcm"))
	if _, err := s.st.SaveMeetingVoiceprint(ctx, "missing", member, &store.SpeakerClip{AudioPath: "invalid.wav", Seconds: 3}); err == nil {
		t.Fatal("expected invalid meeting to fail")
	}
	clips, err := s.st.ListSpeakerClips(ctx, member.ID)
	if err != nil || len(clips) != 1 || clips[0].AudioPath == "invalid.wav" {
		t.Fatal("failed enrollment lost original sample")
	}
}

// Use the real live request builder with a synthetic local service. A manual
// correction is eligible in the next window, but not across a recording restart.
func testLiveVoiceprintRequests(t *testing.T, s *Server, id, pcmPath string) {
	t.Helper()
	t.Setenv("MEETING_ROOM_DESKTOP", "")
	t.Setenv("MEETING_ROOM_MODEL_DIR", t.TempDir())
	s.cfg.ASRDir = t.TempDir()
	bin := filepath.Join(s.cfg.ASRDir, ".venv", "bin")
	if err := os.MkdirAll(bin, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(bin, "python"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	model := "fun-asr-nano-diarize"
	if err := os.WriteFile(asr.Manifest(model), []byte(s.cfg.ASRDir), 0600); err != nil {
		t.Fatal(err)
	}

	type request struct {
		name, previous string
		hasSample      bool
	}
	requests := make(chan request, 4)
	service := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/voiceprints/embedding" {
			http.NotFound(w, r)
			return
		}
		if r.FormValue("speaker_debug") != "true" {
			t.Error("missing diagnostic request")
		}
		req := request{r.FormValue("known_speaker_names[]"), r.FormValue("previous_speaker"), r.FormValue("known_speaker_references[]") != ""}
		requests <- req
		if req.name == "" {
			io.WriteString(w, `{"segments":[{"text":"unidentified","speaker":"A","start":0,"end":2.8}]}`)
			return
		}
		io.WriteString(w, `{"segments":[{"text":"speech","speaker":"Sam","start":0,"end":2.8}],
            "speakerDebug":{"threshold":0.5,"margin":0.05,"maxGapMs":2000,"clusters":[
            {"label":"A","speaker":"Sam","reason":"matched","start":0,"scores":{"Sam":0.76}}]}}`)
	}))
	defer service.Close()
	session := &liveTranscription{settings: store.TranscribeSettings{Mode: "local", Model: model, BaseURL: service.URL}}
	s.rollingTranscribe(id, pcmPath, 6*32000, 9*32000, "en", 2, session)
	session.firstWindow = 3
	s.rollingTranscribe(id, pcmPath, 9*32000, 12*32000, "en", 3, session)
	if len(requests) != 2 || <-requests != (request{"Sam", "Sam", true}) || <-requests != (request{"Sam", "", true}) {
		t.Fatal("invalid live speaker history or missing sample")
	}
	logs, err := s.st.ListTranscribeDebug(context.Background(), id)
	if err != nil || len(logs) != 2 || !strings.Contains(logs[1].Info, `"scores":{"Sam":0.76}`) || strings.Contains(logs[1].Info, "base64") {
		t.Fatal("expected local speaker scores without audio in the log")
	}

	// Exercise the same endpoint as the live header between real rolling
	// windows. A removed speaker must also be absent from continuity hints.
	for i, tc := range []struct {
		names []string
		want  request
	}{
		{[]string{}, request{}},
		{[]string{"Other", "Sam Taylor"}, request{"Sam", "", true}},
	} {
		body, _ := json.Marshal(map[string]any{"participants": tc.names})
		w := httptest.NewRecorder()
		r := mux.SetURLVars(httptest.NewRequest(http.MethodPut, "/", bytes.NewReader(body)), map[string]string{"id": id})
		s.setParticipants(w, r)
		if w.Code != http.StatusOK {
			t.Fatalf("update participants: %s", w.Body.String())
		}
		from := int64((4 + i) * 3 * 32000)
		s.rollingTranscribe(id, pcmPath, from, from+3*32000, "en", 4+i, session)
		if len(requests) != 1 || <-requests != tc.want {
			t.Fatalf("window %d did not use updated participants %v", 4+i, tc.names)
		}
	}
}

func TestRejectedSampleCanStillLabel(t *testing.T) {
	ctx := context.Background()
	s, id := recoveryServer(t)
	dir := filepath.Join(s.cfg.DataDir, "meetings", id)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	pcm := append(voicedPCM(6), make([]byte, 3*32000)...)
	pcm[3*32000]++ // distinct second sample
	if err := os.WriteFile(filepath.Join(dir, "live.pcm"), pcm, 0600); err != nil {
		t.Fatal(err)
	}
	a, b := "A", "B"
	segs := []store.TranscriptSegment{
		{Speaker: &a, StartMs: 0, EndMs: 3000, Text: "good"},
		{Speaker: &a, StartMs: 3000, EndMs: 6000, Text: "overlap"},
		{Speaker: &b, StartMs: 4000, EndMs: 4500, Text: "short"},
		{Speaker: &a, StartMs: 6000, EndMs: 9000, Text: "silence"},
	}
	if err := s.st.AppendSegments(ctx, id, segs); err != nil {
		t.Fatal(err)
	}
	submit := func(i int, labelOnly bool, want int, reason string) {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"meetingId": id, "segmentId": segs[i].ID, "name": "Alex", "labelOnly": labelOnly})
		rec := httptest.NewRecorder()
		s.enrollSpeaker(rec, httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(body)))
		if rec.Code != want || !strings.Contains(rec.Body.String(), reason) {
			t.Fatalf("segment %d: %d %s", i, rec.Code, rec.Body.String())
		}
	}
	submit(0, false, 200, "")
	submit(1, false, 200, "")
	submit(2, false, 422, "voiceprint:short")
	submit(3, false, 422, "voiceprint:silence")
	submit(3, true, 200, "")
	seg, err := s.st.GetSegment(ctx, id, segs[3].ID)
	if err != nil || seg.Speaker == nil || *seg.Speaker != "Alex" {
		t.Fatal("missing label", err)
	}
	people, err := s.st.ListSpeakers(ctx)
	if err != nil || len(people) != 1 || people[0].ClipCount != 2 {
		t.Fatal("bad sample count", err)
	}
	clips, err := s.st.ListSpeakerClips(ctx, people[0].ID)
	if err != nil || len(clips) != 2 || *clips[1].StartMs != 0 || clips[0].Reason != "overlap" || clips[0].Quality <= 0 {
		t.Fatal("original clip was lost", err)
	}
}

func TestVoiceprintAvailabilityAndDebugAgree(t *testing.T) {
	ctx := context.Background()
	s, id := recoveryServer(t)
	sp, _, err := s.st.EnsureMember(ctx, "Taylor", "")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	add := func(name string, pcm []byte) store.SpeakerClip {
		t.Helper()
		c := store.SpeakerClip{AudioPath: filepath.Join(dir, name), Seconds: 3}
		if pcm != nil {
			if err := os.WriteFile(c.AudioPath, transcribe.EncodeWAV(pcm, 16000), 0600); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := s.st.SaveMeetingVoiceprint(ctx, id, sp, &c); err != nil {
			t.Fatal(err)
		}
		return c
	}
	good := add("clear.wav", voicedPCM(3))
	add("silence.wav", make([]byte, 3*32000))
	add("missing.wav", nil)
	for _, usable := range []int{1, 0} {
		if usable == 0 {
			if _, err = s.st.DeleteSpeakerClip(ctx, good.ID); err != nil {
				t.Fatal(err)
			}
		}
		rec := httptest.NewRecorder()
		s.listSpeakers(rec, httptest.NewRequest(http.MethodGet, "/", nil))
		var members []store.Speaker
		if err = json.Unmarshal(rec.Body.Bytes(), &members); err != nil || len(members) != 1 || members[0].ClipCount != usable+2 || members[0].UsableCount != usable || members[0].SampleSeconds != float64(3*usable) || !slices.Contains(members[0].FilteredReasons, "silence") || !slices.Contains(members[0].FilteredReasons, "missing") {
			t.Fatal("bad roster", rec.Body.String())
		}
		req := mux.SetURLVars(httptest.NewRequest(http.MethodGet, "/", nil), map[string]string{"id": sp.ID})
		rec = httptest.NewRecorder()
		s.listSpeakerClips(rec, req)
		if !strings.Contains(rec.Body.String(), `"reason":"silence"`) || !strings.Contains(rec.Body.String(), `"reason":"missing"`) || strings.Contains(rec.Body.String(), dir) {
			t.Fatal("bad clip metadata", rec.Body.String())
		}
		rec = httptest.NewRecorder()
		s.serveSpeakerSample(rec, req)
		if usable == 0 && rec.Code != 404 || usable == 1 && !bytes.Equal(rec.Body.Bytes(), transcribe.EncodeWAV(voicedPCM(3), 16000)) {
			t.Fatal("preview must skip rejected clips")
		}
		m, err := s.st.GetMeeting(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		client := transcribe.New("http://example.test", "test-diarize", "")
		jobs.PrepareSpeakers(ctx, s.st, client, m)
		if len(client.Speakers) != usable || len(client.VoiceprintNotes) != 2 {
			t.Fatal("debug mismatch", client.VoiceprintNotes)
		}
		for _, note := range client.VoiceprintNotes {
			if note.Name != "Taylor" || usable == 0 && note.Action != "skipped" || usable == 1 && note.Action != "filtered" {
				t.Fatal(note)
			}
		}
	}
}
