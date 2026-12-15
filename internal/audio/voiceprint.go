package audio

import (
	"encoding/binary"
	"math"
	"slices"
)

// VoiceQuality scores clean, usable speech in mono 16 kHz s16le. It is a
// sample-selection heuristic, never a probability or an identity score.
// Zero means unusable. A positive score with "overlap" is a warning only.
func VoiceQuality(pcm []byte) (float64, string) {
	const frame = 640 // 40 ms
	n := len(pcm) / 2
	if n < 32000 {
		return 0, "short"
	}
	levels := make([]float64, 0, n/frame)
	clipped := 0
	for i := 0; i+frame <= n; i += frame {
		var power, mean float64
		for j := i; j < i+frame; j++ {
			v := float64(int16(binary.LittleEndian.Uint16(pcm[2*j:])))
			if math.Abs(v) > 32500 {
				clipped++
			}
			mean += v
			power += v * v
		}
		mean /= frame
		levels = append(levels, math.Sqrt(max(0, power/frame-mean*mean)))
	}
	if clipped*100 > n*2 {
		return 0, "noise"
	}
	sorted := slices.Clone(levels)
	slices.Sort(sorted)
	// Relative gating accommodates quiet meeting-room mics. Ignore near
	// silence and require at least 0.8 s of signal and 30% active frames.
	high := sorted[len(sorted)*9/10]
	gate := max(20., high*.06)
	active, voiced := 0, 0
	for i, level := range levels {
		if level < gate {
			continue
		}
		active++
		if periodic(pcm[i*frame*2:][:frame*2]) {
			voiced++
		}
	}
	if active < 20 || active*10 < len(levels)*3 {
		return 0, "silence"
	}
	if voiced < 6 || voiced*5 < active {
		return 0, "noise"
	}
	// Diarization often returns non-overlapping turns even for cross-talk.
	// Only flag sustained evidence across several distinct frames.
	dual := 0
	for i := 0; i+1 < len(levels); i++ {
		if max(levels[i], levels[i+1]) >= gate && twoPitches(pcm[2*i*frame:][:4*frame]) {
			dual++
		}
	}
	issue := ""
	if dual >= 6 && dual*100 >= 12*active {
		issue = "overlap"
	}
	// Saturate the duration benefit after four seconds of usable signal.
	coverage := float64(active) / float64(len(levels))
	harmonicity := float64(voiced) / float64(active)
	duration := min(1., float64(active)/100)
	return .35*coverage + .35*harmonicity + .30*duration, issue
}

// Normalized autocorrelation at speech pitch lags, downsampled to 4 kHz.
// Long stretches of unvoiced broadband noise have very low periodicity.
func periodic(frame []byte) bool {
	var x [160]float64
	var mean float64
	for i := range x {
		for j := 0; j < 4; j++ {
			x[i] += float64(int16(binary.LittleEndian.Uint16(frame[8*i+j*2:])))
		}
		mean += x[i]
	}
	mean /= float64(len(x))
	for i := range x {
		x[i] -= mean
	}
	for lag := 10; lag <= 57; lag++ {
		var xy, xx, yy float64
		for i := lag; i < len(x); i++ {
			a, b := x[i], x[i-lag]
			xy += a * b
			xx += a * a
			yy += b * b
		}
		if xy > 0 && xy*xy > .40*.40*xx*yy {
			return true
		}
	}
	return false
}

// twoPitches looks for two independently voiced harmonic series. One loud
// speaker can have several strong overtones, so never count shared harmonics
// or peaks alone as a second voice. Similar pitches can remain undetected.
func twoPitches(pcm []byte) bool {
	// Downsample to 4 kHz and apply a Hann window over 80 ms (12.5 Hz/bin).
	var x [320]float64
	for i := range x {
		for j := 0; j < 4; j++ {
			x[i] += float64(int16(binary.LittleEndian.Uint16(pcm[8*i+j*2:])))
		}
		x[i] *= .5 - .5*math.Cos(2*math.Pi*float64(i)/319)
	}
	// Goertzel analysis of the band containing the fundamental and low harmonics.
	var mag [111]float64
	var peak float64
	for k := 4; k < len(mag); k++ {
		c := 2 * math.Cos(2*math.Pi*float64(k)/float64(len(x)))
		var a, b float64
		for _, v := range x {
			a, b = v+c*a-b, a
		}
		mag[k] = math.Sqrt(max(0, a*a+b*b-c*a*b))
		peak = max(peak, mag[k])
	}
	var peaks, pitches []float64
	for k := 5; k < len(mag)-1; k++ {
		l, m, r := mag[k-1], mag[k], mag[k+1]
		if m <= max(l, r, .08*peak) {
			continue
		}
		bin := float64(k) + .5*(l-r)/(l+r-2*m)
		peaks = append(peaks, bin)
		if bin >= 5.6 && bin <= 28 && m > .18*peak {
			pitches = append(pitches, bin)
		}
	}
	harmonic := func(f, p float64) bool {
		n := math.Round(f / p)
		return n >= 1 && n <= 6 && math.Abs(f-n*p) < .55+.05*n
	}
	for i, p := range pitches {
		for _, q := range pitches[i+1:] {
			if q-p < 2.8 || math.Abs(q-p*math.Round(q/p)) <= 1.7 {
				continue
			}
			a, b := 0, 0
			for _, f := range peaks {
				u, v := harmonic(f, p), harmonic(f, q)
				if u && !v {
					a++
				}
				if v && !u {
					b++
				}
			}
			if a >= 3 && b >= 3 {
				return true
			}
		}
	}
	return false
}
