//go:build !windows

package child

import "os/exec"

func Hidden(cmd *exec.Cmd) *exec.Cmd { return cmd }
