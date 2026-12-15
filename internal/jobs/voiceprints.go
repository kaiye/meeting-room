package jobs

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"log"
	"os"
	"slices"
	"strings"

	"github.com/kaiye/meeting-room/internal/audio"
	"github.com/kaiye/meeting-room/internal/store"
	"github.com/kaiye/meeting-room/internal/transcribe"
)

// InspectSample is shared by enrollment and legacy clips. Cache by the PCM,
// not by RIFF headers (live and archived exports may differ).
func InspectSample(c *store.SpeakerClip, pcm []byte) string {
	hash := sha256.Sum256(pcm)
	digest := hex.EncodeToString(hash[:])
	// Older releases cached only a zero for all failures, including
	// suspected overlap. Re-check those even if the audio hasn't changed.
	if c.Digest != digest {
		c.Model, c.Embedding = "", nil
	}
	if c.Digest != digest || (c.Quality <= 0 && c.Reason == "") {
		c.Quality, c.Reason = audio.VoiceQuality(pcm)
		c.Digest = digest
	}
	if c.Quality <= 0 {
		return c.Reason
	}
	return ""
}

// ReviewSpeaker applies the same checks as transcription to the library,
// including older clips without metadata and missing or damaged files.
func ReviewSpeaker(ctx context.Context, st *store.Store, sp *store.Speaker) ([]store.SpeakerClip, error) {
	clips, err := st.ListSpeakerClips(ctx, sp.ID)
	if err != nil {
		return nil, err
	}
	sp.ClipCount, sp.UsableCount, sp.SampleSeconds, sp.OverlapCount = len(clips), 0, 0, 0
	sp.FilteredReasons = nil
	for i := range clips {
		c := &clips[i]
		pcm, err := readSample(ctx, st, c)
		if err != nil {
			return nil, err
		}
		if len(pcm) == 0 {
			if !slices.Contains(sp.FilteredReasons, c.Reason) {
				sp.FilteredReasons = append(sp.FilteredReasons, c.Reason)
			}
			continue
		}
		sp.UsableCount++
		sp.SampleSeconds += c.Seconds
		if c.Reason == "overlap" {
			sp.OverlapCount++
		}
	}
	return clips, nil
}

// Unreadable files and rejected legacy audio remain available for manual
// management, but do not become voiceprint references.
func readSample(ctx context.Context, st *store.Store, c *store.SpeakerClip) ([]byte, error) {
	data, err := os.ReadFile(c.AudioPath)
	if err != nil {
		c.Quality, c.Reason = 0, "unreadable"
		if os.IsNotExist(err) {
			c.Reason = "missing"
		}
		return nil, nil
	}
	pcm, err := transcribe.PCMFromWAV(data)
	if err != nil {
		c.Quality, c.Reason = 0, "unreadable"
		return nil, nil
	}
	pcm = pcm[:min(len(pcm), 10*transcribe.SampleRate*transcribe.BytesPerSample)]
	digest, quality, previousReason := c.Digest, c.Quality, c.Reason
	reason := InspectSample(c, pcm)
	if digest != c.Digest || previousReason != c.Reason || quality != c.Quality {
		err = st.CacheSpeakerFeatures(ctx, *c)
	}
	if reason != "" {
		return nil, err
	}
	return pcm, err
}

func EmbedSample(ctx context.Context, client *transcribe.Client, c *store.SpeakerClip, wav []byte) []float64 {
	vec, err := client.EmbedVoice(ctx, wav)
	if err != nil {
		return nil
	}
	c.Embedding, _ = json.Marshal(vec)
	c.Model = transcribe.VoiceModel
	return vec
}

type referenceSample struct {
	wav     []byte
	current bool
	overlap bool
	quality float64
	vector  []float64
}

// Rank clear clips first, then prefer this meeting and better audio.
// Newest wins on ties because clips arrive in reverse chronological order.
func (s referenceSample) betterThan(other referenceSample) bool {
	if s.overlap != other.overlap {
		return !s.overlap
	}
	if s.current != other.current {
		return s.current
	}
	return s.quality > other.quality
}

// Normalize the two groups separately so four historical samples cannot
// outvote a new local annotation. A single group keeps its full weight.
func combineVoices(a, b []float64, weight float64) []float64 {
	a, b = transcribe.UnitVoice(a), transcribe.UnitVoice(b)
	if a == nil {
		return b
	}
	if b == nil {
		return a
	}
	for i := range a {
		a[i] = weight*a[i] + b[i]
	}
	return transcribe.UnitVoice(a)
}

type voiceGroup struct {
	current, history [transcribe.VoiceDimensions]float64
}

func (g *voiceGroup) add(s referenceSample) {
	center := g.history[:]
	if s.current {
		center = g.current[:]
	}
	for i, x := range s.vector {
		center[i] += s.quality * x
	}
}

func (g *voiceGroup) vector() []float64 {
	return combineVoices(g.current[:], g.history[:], 2)
}

func buildReference(name string, samples []referenceSample) transcribe.SpeakerRef {
	best := samples[0]
	var clean, overlap voiceGroup
	count := 0
	for _, s := range samples {
		if s.betterThan(best) {
			best = s
		}
		if len(s.vector) == 0 {
			continue
		}
		count++
		if s.overlap {
			overlap.add(s)
		} else {
			clean.add(s)
		}
	}
	ref := transcribe.SpeakerRef{Name: name, DataURL: "data:audio/wav;base64," + base64.StdEncoding.EncodeToString(best.wav), SampleCount: 1}
	if len(best.vector) > 0 {
		// When both exist, keep suspected overlap at 1/4 the weight of
		// clean speech even when the suspect clip is from this meeting.
		ref.Vector = combineVoices(clean.vector(), overlap.vector(), 4)
		ref.SampleCount = count
	}
	return ref
}

// PrepareSpeakers runs once per batch and once per live window. The SQLite
// cache survives restarts. A remote provider never receives extra samples,
// feature vectors or local-only fields, even on a loopback base URL.
func PrepareSpeakers(ctx context.Context, st *store.Store, client *transcribe.Client, meeting *store.Meeting) {
	client.Speakers = nil
	client.VoiceprintNotes = nil
	note := func(name, action, reason string) {
		client.VoiceprintNotes = append(client.VoiceprintNotes, transcribe.VoiceprintNote{Name: name, Action: action, Reason: reason})
	}
	if len(meeting.Participants) == 0 || !strings.Contains(strings.ToLower(client.Model), "diarize") {
		return
	}
	speakers, err := st.ListSpeakers(ctx)
	if err != nil {
		log.Printf("voiceprint: list members: %v", err)
		return
	}
	type candidate struct {
		name    string
		current bool
		clips   []store.SpeakerClip
	}
	var candidates []candidate
	for _, name := range meeting.Participants {
		if !slices.ContainsFunc(speakers, func(s store.Speaker) bool { return s.Matches(name) }) {
			note(name, "skipped", "none")
		}
	}
	for _, sp := range speakers {
		if !slices.ContainsFunc(meeting.Participants, sp.Matches) {
			continue
		}
		if sp.ClipCount == 0 {
			note(sp.DisplayName(), "skipped", "none")
			continue
		}
		clips, err := st.ListSpeakerClips(ctx, sp.ID)
		if err != nil {
			note(sp.DisplayName(), "skipped", "unreadable")
			continue
		}
		person := candidate{name: sp.DisplayName(), clips: clips}
		for _, c := range clips {
			if c.SourceMeetingID != nil && *c.SourceMeetingID == meeting.ID {
				person.current = true
				break
			}
		}
		candidates = append(candidates, person)
	}
	slices.SortStableFunc(candidates, func(a, b candidate) int {
		if a.current == b.current {
			return 0
		}
		if a.current {
			return -1
		}
		return 1
	})
	limit := 16
	if client.Official() {
		limit = 4
	}
	local := client.LocalVoiceprints()
	canEmbed := local
	for _, p := range candidates {
		if ctx.Err() != nil {
			break
		}
		if len(client.Speakers) >= limit {
			note(p.name, "skipped", "limit")
			continue
		}
		var samples []referenceSample
		var filtered []string
		overlapCount := 0
		seen := map[string]bool{}
		for _, c := range p.clips {
			if len(samples) >= store.MaxSpeakerClips {
				break
			}
			pcm, err := readSample(ctx, st, &c)
			if err != nil {
				log.Printf("voiceprint: quality cache: %v", err)
			}
			if len(pcm) == 0 {
				if !slices.Contains(filtered, c.Reason) {
					filtered = append(filtered, c.Reason)
				}
				continue
			}
			if seen[c.Digest] {
				continue
			}
			seen[c.Digest] = true
			if c.Reason == "overlap" {
				overlapCount++
			}
			sample := referenceSample{wav: transcribe.EncodeWAV(pcm, transcribe.SampleRate), quality: c.Quality, overlap: c.Reason == "overlap",
				current: c.SourceMeetingID != nil && *c.SourceMeetingID == meeting.ID}
			if local && c.Model == transcribe.VoiceModel {
				var v []float64
				if json.Unmarshal(c.Embedding, &v) == nil {
					sample.vector = transcribe.UnitVoice(v)
				}
			}
			if canEmbed && len(sample.vector) == 0 {
				sample.vector = EmbedSample(ctx, client, &c, sample.wav)
				if sample.vector == nil {
					// A previous runtime may only accept standard references.
					canEmbed = false
				} else if err := st.CacheSpeakerFeatures(ctx, c); err != nil {
					log.Printf("voiceprint: cache write: %v", err)
				}
			}
			samples = append(samples, sample)
		}
		for _, reason := range filtered {
			action := "filtered"
			if len(samples) == 0 {
				action = "skipped"
			}
			note(p.name, action, reason)
		}
		if len(samples) == 0 {
			continue
		}
		ref := buildReference(p.name, samples)
		if overlapCount > 0 {
			action := "preferred_clean"
			if overlapCount == len(samples) {
				action = "fallback"
			} else if len(ref.Vector) > 0 && slices.ContainsFunc(samples, func(s referenceSample) bool { return s.overlap && len(s.vector) > 0 }) {
				action = "reduced"
			}
			note(p.name, action, "overlap")
		}
		client.Speakers = append(client.Speakers, ref)
	}
}
