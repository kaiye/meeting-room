package asr

import (
	"os"
	"path/filepath"
	"runtime"
	"strconv"
)

func LocalPort() int {
	if os.Getenv("MEETING_ROOM_DESKTOP") != "" {
		return 18350
	}
	return 8100
}
func LocalURL() string { return "http://127.0.0.1:" + strconv.Itoa(LocalPort()) + "/v1" }

const Qwen = "qwen3-asr-diarize"

type LocalModel struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Repository string `json:"repository"`
	Hub        string `json:"hub"`
	Source     string `json:"source"`
}

const SenseVoice = "sensevoice-int8-diarize"

func WindowsDesktop() bool {
	return runtime.GOOS == "windows" && runtime.GOARCH == "amd64" && os.Getenv("MEETING_ROOM_DESKTOP") != ""
}

func Python(dir string) string {
	if WindowsDesktop() {
		return filepath.Join(runtimeDir(), "python.exe")
	}
	return filepath.Join(dir, ".venv", "bin", "python")
}

func init() {
	if WindowsDesktop() {
		Catalog = []LocalModel{{SenseVoice, "SenseVoice Small · INT8 (CPU)", "k2-fsa/sherpa-onnx", "github", "https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models"}}
	}
}

var Catalog = []LocalModel{
	{Qwen, "Qwen3-ASR-1.7B", "mlx-community/Qwen3-ASR-1.7B-8bit", "huggingface", "https://huggingface.co/mlx-community/Qwen3-ASR-1.7B-8bit"},
	{"fun-asr-nano-diarize", "Fun-ASR-Nano", "FunAudioLLM/Fun-ASR-Nano-2512", "modelscope", "https://modelscope.cn/models/FunAudioLLM/Fun-ASR-Nano-2512"},
	{"funasr-paraformer-diarize", "Paraformer 中文", "iic/speech_seaco_paraformer_large_asr_nat-zh-cn-16k-common-vocab8404-pytorch", "modelscope", "https://modelscope.cn/models/iic/speech_seaco_paraformer_large_asr_nat-zh-cn-16k-common-vocab8404-pytorch"},
}

func (m LocalModel) Available(dir string) bool {
	if os.Getenv("MEETING_ROOM_DESKTOP") != "" {
		if WindowsDesktop() {
			fi, err := os.Stat(filepath.Join(dir, "install_model.py"))
			return m.ID == SenseVoice && err == nil && !fi.IsDir()
		}
		return runtime.GOOS == "darwin" && runtime.GOARCH == "arm64"
	}
	python := filepath.Join(dir, ".venv", "bin", "python")
	if _, err := os.Stat(python); err != nil {
		return false
	}
	if m.ID != Qwen {
		return true
	}
	modules, _ := filepath.Glob(filepath.Join(dir, ".venv", "lib", "python*", "site-packages", "mlx_audio"))
	return runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" && len(modules) > 0
}

func Manifest(id string) string {
	if dir := os.Getenv("MEETING_ROOM_MODEL_DIR"); dir != "" {
		return filepath.Join(dir, id+".path")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".cache", "meeting-room", "models", id+".path")
}
func Installed(m LocalModel) bool {
	path, err := os.ReadFile(Manifest(m.ID))
	if err != nil {
		return false
	}
	if m.ID == SenseVoice {
		if WindowsDesktop() && !WindowsRuntimeReady() {
			return false
		}
		for _, file := range []string{"model.int8.onnx", "tokens.txt", "campplus.onnx", "vad.onnx"} {
			if info, err := os.Stat(filepath.Join(string(path), file)); err != nil || info.Size() == 0 {
				return false
			}
		}
	}
	stat, err := os.Stat(string(path))
	return err == nil && stat.IsDir()
}
