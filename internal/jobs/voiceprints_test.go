package jobs

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/kaiye/meeting-room/internal/store"
	"github.com/kaiye/meeting-room/internal/transcribe"
)

func TestPrepareSpeakers(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	open := func() *store.Store {
		st, err := store.Connect(ctx, filepath.Join(dir, "test.db"))
		if err != nil {
			t.Fatal(err)
		}
		if err = st.Migrate(ctx); err != nil {
			t.Fatal(err)
		}
		return st
	}
	st := open()
	defer func() { st.Close() }()
	sp, _, err := st.EnsureMember(ctx, "Taylor", "")
	if err != nil {
		t.Fatal(err)
	}
	save := func(name string, seconds, frequency int) (*store.Meeting, store.SpeakerClip, []byte) {
		m, err := st.CreateMeeting(ctx, name, "en", "", "live")
		if err != nil {
			t.Fatal(err)
		}
		pcm := make([]byte, seconds*32000)
		for i := 0; i < len(pcm)/2; i++ {
			binary.LittleEndian.PutUint16(pcm[2*i:], uint16(int16(5800*math.Sin(float64(i*frequency)*math.Pi/8000))))
		}
		wav := transcribe.EncodeWAV(pcm, 16000)
		clip := store.SpeakerClip{AudioPath: filepath.Join(dir, name+".wav"), Seconds: float64(seconds)}
		if reason := InspectSample(&clip, pcm); reason != "" {
			t.Fatal(reason)
		}
		if err := os.WriteFile(clip.AudioPath, wav, 0600); err != nil {
			t.Fatal(err)
		}
		if _, err = st.SaveMeetingVoiceprint(ctx, m.ID, sp, &clip); err != nil {
			t.Fatal(err)
		}
		m.Participants = []string{sp.Name}
		return m, clip, wav
	}
	_, _, history := save("past", 5, 170)
	m, c, current := save("active", 2, 230)
	var calls atomic.Int32
	service := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/v1/voiceprints/embedding" || r.Header.Get("Content-Type") != "audio/wav" {
			t.Error("invalid embedding request")
		}
		data, _ := io.ReadAll(r.Body)
		v := make([]float64, transcribe.VoiceDimensions)
		switch {
		case bytes.Equal(data, history):
			v[0] = 2
		case bytes.Equal(data, current):
			v[1] = 3
		default:
			t.Error("unexpected sample")
		}
		json.NewEncoder(w).Encode(map[string]any{"model": transcribe.VoiceModel, "embedding": v})
	}))
	defer service.Close()
	client := transcribe.New(service.URL, "test-diarize", "")
	check := func(want []byte, count int) transcribe.SpeakerRef {
		t.Helper()
		PrepareSpeakers(ctx, st, client, m)
		if len(client.Speakers) != 1 {
			t.Fatalf("got %d speakers", len(client.Speakers))
		}
		ref := client.Speakers[0]
		if ref.SampleCount != count || ref.DataURL != "data:audio/wav;base64,"+base64.StdEncoding.EncodeToString(want) {
			t.Fatalf("wrong reference or count %d", ref.SampleCount)
		}
		return ref
	}
	if len(check(current, 1).Vector) > 0 || calls.Load() != 0 {
		t.Fatal("remote requested embeddings")
	}
	client.Local = true
	for range 2 {
		ref := check(current, 2)
		if len(ref.Vector) != 192 || math.Abs(ref.Vector[1]-2/math.Sqrt(5)) > 1e-6 || math.Abs(ref.Vector[0]-1/math.Sqrt(5)) > 1e-6 {
			t.Fatal("wrong current vs historical weight")
		}
		if calls.Load() != 2 {
			t.Fatal("embedding cache miss", calls.Load())
		}
		st.Close()
		st = open()
	}
	client.Local = false
	id := m.ID
	m.ID = "later"
	if len(check(history, 1).Vector) > 0 || calls.Load() != 2 {
		t.Fatal("cached vectors sent to remote")
	}
	m.ID = id
	if _, err := st.DeleteSpeakerClip(ctx, c.ID); err != nil {
		t.Fatal(err)
	}
	client.Local = true
	if ref := check(history, 1); len(ref.Vector) != 192 || ref.Vector[0] != 1 || calls.Load() != 2 {
		t.Fatal("deleted clip used after refresh")
	}
	m.Participants = nil
	PrepareSpeakers(ctx, st, client, m)
	if len(client.Speakers) != 0 {
		t.Fatal("cleared roster kept references")
	}
}

func TestOverlapIsAnAvailableButLowerPrioritySample(t *testing.T) {
	clear := referenceSample{quality: .6, wav: []byte("clean"), vector: make([]float64, transcribe.VoiceDimensions)}
	suspect := referenceSample{quality: .95, wav: []byte("suspect"), overlap: true, current: true, vector: make([]float64, transcribe.VoiceDimensions)}
	clear.vector[0], suspect.vector[1] = 1, 1
	for _, samples := range [][]referenceSample{{suspect, clear}, {clear, suspect}} {
		ref := buildReference("Taylor", samples)
		if ref.DataURL != "data:audio/wav;base64,"+base64.StdEncoding.EncodeToString(clear.wav) || ref.SampleCount != 2 || len(ref.Vector) != 192 || math.Abs(ref.Vector[0]-4/math.Sqrt(17)) > 1e-6 || math.Abs(ref.Vector[1]-1/math.Sqrt(17)) > 1e-6 {
			t.Fatal("clean history should outweigh current overlap")
		}
	}
	ref := buildReference("Taylor", []referenceSample{suspect})
	if ref.SampleCount != 1 || len(ref.Vector) != 192 || ref.Vector[1] != 1 {
		t.Fatal("sole suspect sample discarded")
	}
}

func TestRecheckLegacyRejection(t *testing.T) {
	pcm := make([]byte, 3*32000)
	for i := 0; i < len(pcm)/2; i++ {
		tone := func(hz float64) float64 {
			f := float64(i) * hz * math.Pi / 8000
			return 5100*math.Sin(f) + 3400*math.Sin(2*f) + 2300*math.Sin(3*f) + 1500*math.Sin(4*f)
		}
		binary.LittleEndian.PutUint16(pcm[2*i:], uint16(int16(tone(123)+tone(209))))
	}
	var c store.SpeakerClip
	InspectSample(&c, pcm)
	c.Quality, c.Reason = 0, "" // legacy quality cache discarded suspected overlap
	for range 2 {
		if InspectSample(&c, pcm) != "" || c.Quality <= 0 || c.Reason != "overlap" {
			t.Fatal("did not recover the old sample")
		}
	}
	clear(pcm)
	for range 2 {
		if InspectSample(&c, pcm) != "silence" || c.Quality != 0 || c.Reason != "silence" {
			t.Fatal("missing reason for an unusable clip")
		}
	}
}
