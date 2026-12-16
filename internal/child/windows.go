//go:build windows

package child

import (
	"os/exec"
	"syscall"
)

// Background helpers should not flash a console over the recording UI.
func Hidden(cmd *exec.Cmd) *exec.Cmd {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000} // CREATE_NO_WINDOW
	return cmd
}
