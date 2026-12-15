package audio

import (
	"encoding/binary"
	"math"
	"math/rand/v2"
	"testing"
)

func TestVoiceQuality(t *testing.T) {
	rng := rand.New(rand.NewPCG(1, 2))
	tone := func(hz, t float64) float64 {
		f := 2 * math.Pi * t * hz
		return 5100*math.Sin(f) + 3400*math.Sin(2*f) + 2300*math.Sin(3*f) + 1500*math.Sin(4*f)
	}
	for _, tc := range []struct {
		name, want string
		seconds    int
		sound      func(float64) float64
	}{
		{"short", "short", 1, func(t float64) float64 { return tone(165, t) }},
		{"silent", "silence", 3, func(t float64) float64 { return 30 }}, // DC
		{"pause", "silence", 4, func(t float64) float64 {
			if t < .6 {
				return tone(180, t)
			}
			return 0
		}},
		{"clipped", "noise", 3, func(t float64) float64 { return math.Copysign(32767, math.Sin(750*t)) }},
		{"noise", "noise", 3, func(t float64) float64 { return 8000 * (rng.Float64() - .5) }},
		{"clear", "", 3, func(t float64) float64 { return tone(175, t) }},
		{"quiet", "", 3, func(t float64) float64 { return .05 * tone(180+10*t, t) }},
		{"two pitches", "overlap", 3, func(t float64) float64 { return tone(123, t) + tone(209, t) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pcm := make([]byte, tc.seconds*32000)
			for i := 0; i < len(pcm)/2; i++ {
				binary.LittleEndian.PutUint16(pcm[2*i:], uint16(int16(tc.sound(float64(i)/16000))))
			}
			score, reason := VoiceQuality(pcm)
			if reason != tc.want || (score > 0) != (tc.want == "" || tc.want == "overlap") || score > 1 {
				t.Fatalf("score=%.3f reason=%q want=%q", score, reason, tc.want)
			}
		})
	}
}
