// Package asr 管理随仓库自带的本地 asr-service 进程，实现按需启停与闲置自动释放内存。
package asr

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Status 表示本地 ASR 转录引擎的实时运行状态。
type Status struct {
	Managed     bool   `json:"managed"`
	Running     bool   `json:"running"`
	Starting    bool   `json:"starting"`
	PID         int    `json:"pid,omitempty"`
	RSSMB       int    `json:"rssMB,omitempty"`
	IdleMinutes int    `json:"idleMinutes"`
	LastError   string `json:"lastError,omitempty"`
}

// Manager 负责控制本地 asr-service 的生命周期。
type Manager struct {
	dir         string
	port        int
	idleTimeout time.Duration
	onChange    func(Status)

	mu           sync.Mutex
	opMu         sync.Mutex // 串行化启停操作，避免并发拉起或启停竞态
	starting     bool
	lastActivity time.Time
	lastError    string

	httpClient *http.Client
	engine     *cpuProcess
}

// NewManager 创建本地 ASR 管理器；dir 指向 asr-service 目录。
func NewManager(dir string, port int, idleTimeout time.Duration) *Manager {
	if port <= 0 {
		port = 8100
	}
	return &Manager{
		dir:         dir,
		port:        port,
		idleTimeout: idleTimeout,
		httpClient:  &http.Client{Timeout: 2 * time.Second},
	}
}

// SetOnChange 注册状态变化回调（通常用于 WebSocket 广播）。
func (m *Manager) SetOnChange(fn func(Status)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.onChange = fn
}

// Managed 判断当前机器是否具备可托管的本地 asr-service。
func (m *Manager) Managed() bool {
	if strings.TrimSpace(m.dir) == "" {
		return false
	}
	files := []string{"start.sh", "stop.sh", ".venv/bin/python"}
	if WindowsDesktop() {
		if !WindowsRuntimeReady() {
			return false
		}
		files = []string{"cpu_asr.py"}
	}
	for _, rel := range files {
		if fi, err := os.Stat(filepath.Join(m.dir, rel)); err != nil || fi.IsDir() {
			return false
		}
	}
	return true
}

// IsLocalURL 判断配置的转录服务地址是否指向本机托管端口。
func (m *Manager) IsLocalURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if host != "127.0.0.1" && host != "localhost" {
		return false
	}
	port := u.Port()
	return port == strconv.Itoa(m.port)
}

// Touch 刷新最近一次活跃时间，延后闲置自动回收。
func (m *Manager) Touch() {
	m.mu.Lock()
	m.lastActivity = time.Now()
	m.mu.Unlock()
}

// Status 查询当前进程、内存占用与 HTTP 就绪状态。
func (m *Manager) Status(ctx context.Context) Status {
	managed := m.Managed()
	m.mu.Lock()
	starting := m.starting
	lastErr := m.lastError
	m.mu.Unlock()

	st := Status{
		Managed:     managed,
		Starting:    starting,
		IdleMinutes: int(m.idleTimeout / time.Minute),
		LastError:   lastErr,
	}
	if !managed {
		return st
	}
	pid, rssMB := m.processInfo(ctx)
	st.PID = pid
	st.RSSMB = rssMB
	if pid > 0 && m.httpReady(ctx) {
		st.Running = true
		st.Starting = false
	}
	return st
}

// Start 启动本地 asr-service 并等待 HTTP 就绪。
func (m *Manager) Start(ctx context.Context) (Status, error) {
	if !m.Managed() {
		return m.Status(ctx), fmt.Errorf("未检测到本地 asr-service(.venv 未安装)")
	}
	m.opMu.Lock()
	defer m.opMu.Unlock()

	if m.httpReady(ctx) {
		m.Touch()
		st := m.Status(ctx)
		m.notify(st)
		return st, nil
	}

	m.mu.Lock()
	m.starting = true
	m.lastError = ""
	m.mu.Unlock()
	m.notify(m.Status(ctx))

	timeout := 45 * time.Second
	if os.Getenv("MEETING_ROOM_DESKTOP") != "" {
		timeout = 3 * time.Minute
	}
	startCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var out []byte
	var err error
	if WindowsDesktop() {
		err = m.startCPU(startCtx)
	} else {
		cmd := exec.CommandContext(startCtx, "bash", "./start.sh")
		cmd.Dir = m.dir
		cmd.Env = append(os.Environ(), fmt.Sprintf("PORT=%d", m.port))
		out, err = cmd.CombinedOutput()
	}
	m.mu.Lock()
	m.starting = false
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if msg == "" {
			msg = err.Error()
		}
		if len(msg) > 300 {
			msg = msg[:300]
		}
		m.lastError = msg
		m.mu.Unlock()
		st := m.Status(ctx)
		m.notify(st)
		return st, fmt.Errorf("启动本地转录引擎失败: %s", msg)
	}
	m.lastActivity = time.Now()
	m.lastError = ""
	m.mu.Unlock()

	st := m.Status(ctx)
	m.notify(st)
	log.Printf("asr: local engine started (pid=%d, rss=%dMB)", st.PID, st.RSSMB)
	return st, nil
}

// Stop 停止本地 asr-service 并释放模型内存。
func (m *Manager) Stop(ctx context.Context) (Status, error) {
	if !m.Managed() {
		return m.Status(ctx), nil
	}
	m.opMu.Lock()
	defer m.opMu.Unlock()

	stopCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	if WindowsDesktop() {
		if err := m.stopCPU(stopCtx); err != nil {
			return m.Status(ctx), err
		}
	} else {
		cmd := exec.CommandContext(stopCtx, "bash", "./stop.sh")
		cmd.Dir = m.dir
		cmd.Env = append(os.Environ(), fmt.Sprintf("PORT=%d", m.port))
		out, err := cmd.CombinedOutput()
		if err != nil {
			msg := strings.TrimSpace(string(out))
			if msg == "" {
				msg = err.Error()
			}
			m.mu.Lock()
			m.lastError = msg
			m.mu.Unlock()
			st := m.Status(ctx)
			m.notify(st)
			return st, fmt.Errorf("停止本地转录引擎失败: %s", msg)
		}

		// 等待进程彻底退出后再广播状态，避免前端读到旧 PID。
		waitExit := func(timeout time.Duration) int {
			deadline := time.Now().Add(timeout)
			for time.Now().Before(deadline) {
				pid, _ := m.processInfo(ctx)
				if pid == 0 {
					return 0
				}
				time.Sleep(150 * time.Millisecond)
			}
			pid, _ := m.processInfo(ctx)
			return pid
		}

		if pid := waitExit(3 * time.Second); pid != 0 {
			// 常规 SIGTERM 未能在 3 秒内退出（例如模型正在推理阻塞信号），强制 SIGKILL 兜底。
			log.Printf("asr: pid=%d still alive after stop.sh, forcing SIGKILL", pid)
			killCtx, killCancel := context.WithTimeout(ctx, 3*time.Second)
			_ = exec.CommandContext(killCtx, "kill", "-9", strconv.Itoa(pid)).Run()
			killCancel()
			if remain := waitExit(2 * time.Second); remain != 0 {
				msg := fmt.Sprintf("转录进程 (pid=%d) 无法终止", remain)
				m.mu.Lock()
				m.lastError = msg
				m.mu.Unlock()
				st := m.Status(ctx)
				m.notify(st)
				return st, fmt.Errorf("停止本地转录引擎失败: %s", msg)
			}
		}

	}
	m.mu.Lock()
	m.starting = false
	m.lastError = ""
	m.lastActivity = time.Time{}
	m.mu.Unlock()

	st := m.Status(ctx)
	m.notify(st)
	log.Printf("asr: local engine stopped")
	return st, nil
}

// EnsureRunning 当目标地址为本机托管端口时按需自动拉起服务并刷新活跃时间。
func (m *Manager) EnsureRunning(ctx context.Context, baseURL string) error {
	if !m.Managed() || !m.IsLocalURL(baseURL) {
		return nil
	}
	m.Touch()
	if m.httpReady(ctx) {
		return nil
	}
	_, err := m.Start(ctx)
	return err
}

// RunIdleReaper 定期检查并在长时间闲置时自动停止本地 ASR 进程以回收内存。
func (m *Manager) RunIdleReaper(ctx context.Context, isBusy func(context.Context) bool) {
	if (!m.Managed() && os.Getenv("MEETING_ROOM_DESKTOP") == "") || m.idleTimeout <= 0 {
		return
	}
	ticker := time.NewTicker(1 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.reapOnce(ctx, isBusy)
		}
	}
}

func (m *Manager) reapOnce(ctx context.Context, isBusy func(context.Context) bool) {
	pid, _ := m.processInfo(ctx)
	if pid == 0 {
		return
	}
	if isBusy != nil && isBusy(ctx) {
		m.Touch()
		return
	}
	m.mu.Lock()
	if m.starting {
		m.mu.Unlock()
		return
	}
	if m.lastActivity.IsZero() {
		// 接管外部已启动进程时，从首次观测开始计闲置时长。
		m.lastActivity = time.Now()
		m.mu.Unlock()
		return
	}
	idle := time.Since(m.lastActivity)
	m.mu.Unlock()

	if idle >= m.idleTimeout {
		log.Printf("asr: idle for %s (>= %s), stopping local engine to free memory", idle.Round(time.Second), m.idleTimeout)
		if _, err := m.Stop(ctx); err != nil {
			log.Printf("asr: idle stop failed: %v", err)
		}
	}
}

func (m *Manager) notify(st Status) {
	m.mu.Lock()
	fn := m.onChange
	m.mu.Unlock()
	if fn != nil {
		fn(st)
	}
}

func (m *Manager) httpReady(ctx context.Context) bool {
	reqCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/v1/models", m.port), nil)
	if err != nil {
		return false
	}
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return false
	}
	resp.Body.Close()
	if WindowsDesktop() {
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.engine == nil || resp.Header.Get("X-Meeting-Room-Engine") != m.engine.id {
			return false
		}
	}
	return resp.StatusCode == http.StatusOK
}

func (m *Manager) processInfo(ctx context.Context) (int, int) {
	if WindowsDesktop() {
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.engine == nil {
			return 0, 0
		}
		return m.engine.pid, 0
	}
	pctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(pctx, "pgrep", "-f", fmt.Sprintf("funasr_openai_server[.]py[[:space:]].*--port %d([[:space:]]|$)", m.port)).Output()
	if err != nil {
		return 0, 0
	}
	fields := strings.Fields(string(out))
	if len(fields) == 0 {
		return 0, 0
	}
	pid, err := strconv.Atoi(fields[0])
	if err != nil || pid <= 0 {
		return 0, 0
	}
	rssOut, err := exec.CommandContext(pctx, "ps", "-o", "rss=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return pid, 0
	}
	kb, err := strconv.Atoi(strings.TrimSpace(string(rssOut)))
	if err != nil || kb <= 0 {
		return pid, 0
	}
	return pid, (kb + 512) / 1024
}
