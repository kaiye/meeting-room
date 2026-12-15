package store

import (
	"context"
	"fmt"
	"slices"
	"testing"
)

func TestVoiceprintRetentionAndMerge(t *testing.T) {
	ctx := context.Background()
	st := testStore(t)
	m, err := st.CreateMeeting(ctx, "test", "en", "", "live")
	if err != nil {
		t.Fatal(err)
	}
	member := func(name string) *Speaker {
		sp, _, err := st.EnsureMember(ctx, name, "")
		if err != nil {
			t.Fatal(err)
		}
		return sp
	}
	a, b := member("Alex"), member("Sam")
	save := func(sp *Speaker, index int64, digest string, want ...string) {
		t.Helper()
		start := index * 3000
		clip := &SpeakerClip{AudioPath: fmt.Sprintf("%s-%d", sp.Name, index), StartMs: &start, Digest: digest, Quality: .8, Seconds: 3}
		stale, err := st.SaveMeetingVoiceprint(ctx, m.ID, sp, clip)
		if err != nil || !slices.Equal(stale, want) {
			t.Fatalf("save %d: stale %v want %v, err %v", index, stale, want, err)
		}
	}
	for i := int64(1); i <= 5; i++ {
		save(a, i, fmt.Sprint(i))
	}
	save(a, 6, "6", "Alex-1")
	save(a, 7, "6", "Alex-6") // identical audio at a different position
	save(b, 7, "6", "Alex-7") // manual correction, same position
	save(b, 8, "8")
	if stale, err := st.SaveMeetingVoiceprint(ctx, m.ID, a, nil); err != nil || len(stale) > 0 || a.ClipCount != 4 {
		t.Fatalf("label only: %+v %v %v", a, stale, err)
	}
	stale, err := st.MergeMembers(ctx, a.ID, []string{b.ID})
	if err != nil || !slices.Equal(stale, []string{"Alex-2"}) {
		t.Fatalf("merge: %v, %v", stale, err)
	}
	clips, err := st.ListSpeakerClips(ctx, a.ID)
	if err != nil || len(clips) != 5 || clips[0].AudioPath != "Sam-8" || *clips[4].StartMs != 9000 {
		t.Fatalf("bad clips: %+v, %v", clips, err)
	}
	if _, err := st.DeleteSpeakerClip(ctx, clips[0].ID); err != nil {
		t.Fatal(err)
	}
	if err := st.CacheSpeakerFeatures(ctx, clips[0]); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := st.db.Get(&n, "SELECT COUNT(*) FROM speaker_clip_features"); err != nil || n != 4 {
		t.Fatalf("stale features remain: %d %v", n, err)
	}
	people, err := st.ListSpeakers(ctx)
	if err != nil || len(people) != 1 || people[0].ClipCount != 4 || people[0].SampleSeconds != 12 {
		t.Fatalf("members: %+v %v", people, err)
	}
}

func TestLegacyVoiceprint(t *testing.T) {
	ctx := context.Background()
	st := testStore(t)
	sp, _, err := st.EnsureMember(ctx, "Taylor", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.db.Exec("INSERT INTO speaker_clips(id,speaker_id,audio_path,seconds) VALUES ('old',?,'old.wav',3)", sp.ID); err != nil {
		t.Fatal(err)
	}
	clips, err := st.ListSpeakerClips(ctx, sp.ID)
	if err != nil || len(clips) != 1 || clips[0].StartMs != nil || clips[0].Model != "" {
		t.Fatalf("legacy clip: %+v %v", clips, err)
	}
	c := clips[0]
	c.Model, c.Embedding = "mock", []byte("[]")
	if err := st.CacheSpeakerFeatures(ctx, c); err != nil {
		t.Fatal(err)
	}
	clips, err = st.ListSpeakerClips(ctx, sp.ID)
	if err != nil || len(clips) != 1 || clips[0].Model != "mock" || clips[0].AudioPath != "old.wav" {
		t.Fatalf("cache: %+v %v", clips, err)
	}
}
