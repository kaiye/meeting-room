package asr

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/kaiye/meeting-room/internal/child"
)

// The parent's pipe is the lifetime of a single engine, including on a crash.
// Never stop another process based on a port number or executable name.
type cpuProcess struct {
	id    string
	pid   int
	input io.WriteCloser
	done  chan struct{}
}

func (m *Manager) stopCPU(ctx context.Context) error {
	m.mu.Lock()
	p := m.engine
	m.mu.Unlock()
	if p == nil {
		return nil
	}
	_ = p.input.Close()
	select {
	case <-p.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (m *Manager) startCPU(ctx context.Context) error {
	if !Installed(Catalog[0]) {
		return fmt.Errorf("Download SenseVoice in Settings first")
	}
	if err := m.stopCPU(ctx); err != nil {
		return err
	}
	cmd := child.Hidden(exec.Command(Python(m.dir), "-X", "utf8", "-B", "cpu_asr.py", strconv.Itoa(m.port)))
	cmd.Dir = m.dir
	id := uuid.NewString()
	cmd.Env = append(os.Environ(), "MEETING_ROOM_ENGINE_ID="+id, "OPENBLAS_NUM_THREADS=1", "OMP_NUM_THREADS=1")
	cmd.Stderr = os.Stderr
	cmd.Stdout = os.Stderr
	pipe, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	if err = cmd.Start(); err != nil {
		pipe.Close()
		return err
	}
	p := &cpuProcess{id: id, pid: cmd.Process.Pid, input: pipe, done: make(chan struct{})}
	m.mu.Lock()
	m.engine = p
	m.mu.Unlock()
	go func() {
		_ = cmd.Wait()
		m.mu.Lock()
		if m.engine == p {
			m.engine = nil
		}
		m.mu.Unlock()
		close(p.done)
	}()
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-p.done:
			return fmt.Errorf("SenseVoice exited during startup. See the Meeting Room log")
		case <-ctx.Done():
			_ = pipe.Close()
			return ctx.Err()
		case <-ticker.C:
			if m.httpReady(ctx) {
				return nil
			}
		}
	}
}
