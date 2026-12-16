package transcribe

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"runtime"
	"time"
)

// Bump if either the CAM++ checkpoint or its input pipeline changes.
var VoiceModel = "campplus-zh-16k-v1"

func init() {
	if runtime.GOOS == "windows" {
		VoiceModel = "campplus-zh-16k-onnx-v1"
	}
}

const VoiceDimensions = 192

func UnitVoice(v []float64) []float64 {
	if len(v) != VoiceDimensions {
		return nil
	}
	var sq float64
	for _, x := range v {
		sq += x * x
	}
	if sq < 1e-12 || math.IsNaN(sq) || math.IsInf(sq, 0) {
		return nil
	}
	norm := math.Sqrt(sq)
	for i := range v {
		v[i] /= norm
	}
	return v
}

func (c *Client) LocalVoiceprints() bool {
	u, err := url.Parse(c.BaseURL)
	return c.Local && err == nil && net.ParseIP(u.Hostname()).IsLoopback()
}

// EmbedVoice only talks to the local CAM++ service. Never follow redirects
// or send this request to an OpenAI-compatible remote endpoint.
func (c *Client) EmbedVoice(ctx context.Context, wav []byte) ([]float64, error) {
	if !c.LocalVoiceprints() {
		return nil, fmt.Errorf("local voice service required")
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+"/voiceprints/embedding", bytes.NewReader(wav))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "audio/wav")
	resp, err := c.sendAudio(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var result struct {
		Model     string
		Embedding []float64
	}
	if resp.StatusCode != 200 || json.NewDecoder(io.LimitReader(resp.Body, 16384)).Decode(&result) != nil || result.Model != VoiceModel || UnitVoice(result.Embedding) == nil {
		return nil, fmt.Errorf("unavailable or incompatible local voice service")
	}
	return result.Embedding, nil
}
