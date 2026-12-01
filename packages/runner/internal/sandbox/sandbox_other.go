//go:build !linux

package sandbox

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
)

// Outside Linux there is no isolation and no resource limit but wall time: only for trying the runner out.

func (s *Sandbox) command(spec Spec) *exec.Cmd {
	return exec.Command(spec.Args[0], spec.Args[1:]...)
}

type cgroups struct{}

func (s *Sandbox) prepare(*exec.Cmd, Spec) (func(*Result), error) { return func(*Result) {}, nil }

func (s *Sandbox) afterStart(*exec.Cmd) {}

func (s *Sandbox) kill(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

func maxRSS(*os.ProcessState) int64 { return 0 }

func exitInfo(ps *os.ProcessState) (int, int) { return ps.ExitCode(), 0 }

func (s *Sandbox) probe() error {
	return errors.New("isolated mode needs Linux (run the runner's Docker image); RUNNER_SANDBOX=none runs without isolation")
}

func (s *Sandbox) Own(string, int) error { return nil }

func Child(args []string) { Helper(args) }

func Helper([]string) {
	fmt.Fprintln(os.Stderr, "runner: the sandbox helper only runs on Linux")
	os.Exit(127)
}
