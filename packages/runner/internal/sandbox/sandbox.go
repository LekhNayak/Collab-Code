// Package sandbox runs one untrusted process with limits and measures it.
//
// Isolated mode (Linux, as root, which in Docker means --privileged, as Piston needs too):
//   - the process runs as its own user (one per job slot), so it can't read the runner's files, other jobs'
//     folders or the runner's token, and its process limit is its own
//   - new network, PID, IPC and UTS namespaces: no network at all (not even the host's localhost), and it
//     can't see or signal other processes; when it exits, everything it started is killed with it
//   - resource limits: CPU time, data memory, stack, file size, open files and processes
//
// Plain mode only applies the resource limits (Linux) or a wall-clock limit (elsewhere). It's for trying the
// runner out on your own code, and is refused unless asked for by name.
package sandbox

import (
	"context"
	"errors"
	"io"
	"os"
	"sync"
	"sync/atomic"
	"time"
)

type Mode string

const (
	Isolated Mode = "isolated"
	Plain    Mode = "none"
)

// HelperArg makes the runner binary act as the in-sandbox helper (PID 1 of the sandbox), and ChildArg as the
// program's own process before it becomes the program (set the limits, then exec).
const (
	HelperArg = "__sandbox_exec"
	ChildArg  = "__sandbox_child"
)

const (
	// The user compilers run as. Never the user a program runs as, so a program can't tamper with the shared
	// compiler caches (Go's build cache) that the next job's compile reads.
	CompileUID  = 60999
	firstRunUID = 61000
)

// RunUID is the user a job slot's programs run as.
func RunUID(slot int) int { return firstRunUID + slot }

type Limits struct {
	CPUms    int // CPU time; the process is killed a little after it (the caller decides what counts as over)
	WallMs   int // wall-clock time
	MemoryMB int // memory: what it uses (cgroups), else its data segment; 0 = none
	// Without cgroups, don't limit the data segment: runtimes that reserve large areas up front (the JVM, V8)
	// can't start under it, and are held to the limit by their own heap flags instead
	NoDataLimit bool
	FileBytes   int64 // largest file it may write
	Processes   int   // processes and threads of its user (isolated mode)
}

type Spec struct {
	Args   []string
	Dir    string
	Env    []string
	Stdin  io.Reader
	Stdout io.Writer
	Stderr io.Writer
	Limits Limits
	UID    int // isolated mode: the user to run as
}

type Result struct {
	ExitCode   int // -1 when a signal ended it
	Signal     int
	CPUms      int64
	RSSkb      int64
	WallKilled bool
	OOMKilled  bool  // the kernel stopped it at the memory limit (cgroups)
	Err        error // it couldn't be started
}

type Sandbox struct {
	Mode    Mode
	Notes   []string // what this machine can't provide, for the log
	self    string   // this binary, run as the helper
	cgroups *cgroups // isolated mode on Linux with cgroups v2
}

// New returns a sandbox, checking that this machine can provide the mode.
func New(mode Mode) (*Sandbox, error) {
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	s := &Sandbox{Mode: mode, self: self}
	if mode != Isolated && mode != Plain {
		return nil, errors.New(`unknown sandbox mode (use "isolated" or "none")`)
	}
	if mode == Isolated {
		if err := s.probe(); err != nil {
			return nil, err
		}
	}
	return s, nil
}

// Run starts the process and waits for it. Cancelling ctx kills it.
func (s *Sandbox) Run(ctx context.Context, spec Spec) Result {
	cmd := s.command(spec)
	cmd.Dir = spec.Dir
	cmd.Env = spec.Env
	cmd.Stdin = spec.Stdin
	cmd.Stdout = spec.Stdout
	cmd.Stderr = spec.Stderr
	// Output pipes held open by something the program left running don't keep us waiting
	cmd.WaitDelay = 500 * time.Millisecond

	finish, err := s.prepare(cmd, spec)
	if err != nil {
		return Result{ExitCode: -1, Err: err}
	}
	if err := cmd.Start(); err != nil {
		finish(&Result{})
		return Result{ExitCode: -1, Err: err}
	}
	s.afterStart(cmd)
	var wallKilled atomic.Bool
	var once sync.Once
	stop := func() { once.Do(func() { s.kill(cmd) }) }
	timer := time.AfterFunc(time.Duration(spec.Limits.WallMs)*time.Millisecond, func() {
		wallKilled.Store(true)
		stop()
	})
	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			stop()
		case <-done:
		}
	}()
	err = cmd.Wait()
	close(done)
	timer.Stop()

	r := Result{WallKilled: wallKilled.Load()}
	if cmd.ProcessState == nil {
		finish(&r)
		r.ExitCode, r.Err = -1, err
		return r
	}
	r.CPUms = (cmd.ProcessState.UserTime() + cmd.ProcessState.SystemTime()).Milliseconds()
	r.RSSkb = maxRSS(cmd.ProcessState)
	r.ExitCode, r.Signal = exitInfo(cmd.ProcessState)
	finish(&r) // isolated mode: how the program itself ended, its memory peak, whether memory ran out
	return r
}

// LimitedWriter keeps at most Max bytes and calls OnExceed once when more arrive (the caller kills the
// process: discarding output while it runs on would only waste time).
type LimitedWriter struct {
	Max      int
	OnExceed func()
	Forward  func([]byte) // optional: also hand each piece on (streamed runs)
	mu       sync.Mutex
	buf      []byte
	exceeded bool
}

func (w *LimitedWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.exceeded {
		return len(p), nil
	}
	keep := p
	if len(w.buf)+len(p) > w.Max {
		keep = p[:w.Max-len(w.buf)]
		w.exceeded = true
	}
	w.buf = append(w.buf, keep...)
	if w.Forward != nil && len(keep) > 0 {
		w.Forward(keep)
	}
	if w.exceeded && w.OnExceed != nil {
		go w.OnExceed()
	}
	return len(p), nil
}

func (w *LimitedWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return string(w.buf)
}

func (w *LimitedWriter) Exceeded() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.exceeded
}
