package transcribe

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

type voiceprintTransport func(*http.Request) (*http.Response, error)

func (f voiceprintTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestLocalSpeakerDebugAndContinuity(t *testing.T) {
	for _, tc := range []struct {
		name     string
		local    bool
		previous string
		want     string
	}{
		{"local", true, "Sam", "Sam"},
		{"absent", true, "Absent", ""},
		{"letter", true, "A", ""},
		{"remote", false, "Sam", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := New("http://example.test", "test-diarize", "")
			c.Local = tc.local
			c.Speakers = []SpeakerRef{{Name: "Sam", DataURL: "PRIVATE_AUDIO"}, {Name: "A", DataURL: "ANOTHER_SAMPLE"}}
			c.Window = WindowContext{OffsetMs: 7800, PreviousSpeaker: tc.previous, PreviousEndMs: 7500}
			c.http.Transport = voiceprintTransport(func(r *http.Request) (*http.Response, error) {
				if err := r.ParseMultipartForm(1024 * 1024); err != nil {
					t.Fatal(err)
				}
				if r.FormValue("previous_speaker") != tc.want || (r.FormValue("previous_speaker_gap_ms") == "300") != (tc.want != "") {
					t.Fatal("unexpected continuity hint")
				}
				if (r.FormValue("speaker_debug") == "true") != tc.local {
					t.Fatal("unexpected debug request")
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"segments":[{"start":0.1,"end":1,"speaker":"Sam","text":"ok"}],"speakerDebug":{"threshold":0.5,"margin":0.05,"maxGapMs":2000,"clusters":[{"start":0.1,"speaker":"Sam","label":"A","reason":"matched","scores":{"Sam":0.81},"embedding":"PRIVATE_VECTOR"}]}}`))}, nil
			})
			var debug map[string]any
			c.Debug = func(info map[string]any) { debug = info }
			segs, err := c.TranscribeWAV(context.Background(), nil, 1, "")
			if err != nil || len(segs) != 1 || segs[0].Speaker != "Sam" {
				t.Fatalf("got %+v, %v", segs, err)
			}
			if (debug["speakerDebug"] != nil) != tc.local {
				t.Fatal("unexpected debug response")
			}
			raw, _ := json.Marshal(debug)
			if strings.Contains(string(raw), "PRIVATE") || strings.Contains(string(raw), "ANOTHER_SAMPLE") {
				t.Fatal("sensitive data in debug record")
			}
			if tc.local && (!strings.Contains(string(raw), `"Sam":0.81`) || debug["offsetMs"] != int64(7800)) {
				t.Fatalf("missing matching details: %s", raw)
			}
		})
	}
}

func TestBatchVoiceprintHistoryIsScoped(t *testing.T) {
	c := New("http://example.test", "local-diarize", "")
	c.Local = true
	c.Speakers = []SpeakerRef{{Name: "Sam", DataURL: "ref"}}
	c.Window.PreviousSpeaker = "Sam"
	calls := 0
	c.http.Transport = voiceprintTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		want := ""
		if calls == 2 {
			want = "Sam"
		}
		if r.FormValue("previous_speaker") != want {
			t.Fatalf("call %d: got %q, want %q", calls, r.FormValue("previous_speaker"), want)
		}
		response := `{"segments":[{"text":"hello","speaker":"Sam","start":0,"end":1}]}`
		if calls == 2 {
			response = `{"segments":[]}`
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(response))}, nil
	})
	for _, secs := range []int{4, 1} {
		if _, err := TranscribeAll(context.Background(), c, make([]byte, secs*SampleRate*BytesPerSample), "", 2, nil); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 4 {
		t.Fatalf("expected 3 chunks and another job, got %d calls", calls)
	}
}

func TestEmbeddingTransport(t *testing.T) {
	for _, tc := range []struct {
		name, url         string
		local, wantVector bool
	}{
		{"embedded", "http://127.0.0.1:8135", true, true},
		{"remote", "https://example.test", false, false},
		{"user_loopback", "http://127.0.0.1:8135", false, false},
		{"non_loopback", "https://example.test", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := New(tc.url, "test-diarize", "")
			c.Local = tc.local
			vector := make([]float64, VoiceDimensions)
			vector[0] = .123456789
			c.Speakers = []SpeakerRef{{Name: "Alex", DataURL: "PRIVATE_AUDIO", Vector: vector, SampleCount: 4}}
			c.VoiceprintNotes = []VoiceprintNote{{Name: "Filtered Member", Action: "skipped", Reason: "silence"}}
			c.http.Transport = voiceprintTransport(func(r *http.Request) (*http.Response, error) {
				if err := r.ParseMultipartForm(1024 * 1024); err != nil {
					t.Fatal(err)
				}
				form, _ := json.Marshal(r.MultipartForm.Value)
				if strings.Contains(string(form), "Filtered Member") || strings.Contains(string(form), "voiceprintNotes") {
					t.Fatal("debug notes must stay local")
				}
				if refs := r.MultipartForm.Value["known_speaker_references[]"]; len(refs) != 1 || refs[0] != "PRIVATE_AUDIO" {
					t.Fatal("incorrect references")
				}
				raw := r.FormValue("speaker_embeddings")
				if (raw != "") != tc.wantVector {
					t.Fatal("wrong embedding destination")
				}
				if tc.wantVector {
					var vectors [][]float64
					if json.Unmarshal([]byte(raw), &vectors) != nil || len(vectors) != 1 || len(vectors[0]) != VoiceDimensions || vectors[0][0] != vector[0] {
						t.Fatal("corrupt embedding")
					}
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"segments":[]}`))}, nil
			})
			var record string
			c.Debug = func(info map[string]any) { b, _ := json.Marshal(info); record = string(b) }
			if _, err := c.TranscribeWAV(context.Background(), nil, 1, ""); err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(record, "Filtered Member") || !strings.Contains(record, "silence") {
				t.Fatal("missing filter explanation")
			}
			if strings.Contains(record, "123456789") || strings.Contains(record, "PRIVATE_AUDIO") || strings.Contains(record, "voiceprint_sample_counts") != tc.wantVector {
				t.Fatal("incorrect debug record")
			}
		})
	}
}
