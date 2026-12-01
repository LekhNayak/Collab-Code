//go:build linux

package sandbox

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	stackBytes = 256 << 20 // deep recursion works, as on most judges
	cgroupRoot = "/sys/fs/cgroup"
)

// How the program is started in isolated mode:
//
//	runner (agent) ── clone(new namespaces, job user, its own cgroup) ──> helper, PID 1 of the namespace
//	    helper ── fork/exec ──> "runner __sandbox_child": apply the resource limits, exec the program
//
// The program isn't PID 1 itself because PID 1 ignores signals it has no handler for: SIGXCPU at the CPU
// limit, or abort(), would do nothing. The helper reaps everything, and tells the agent through a pipe how the
// program ended; when it exits, the kernel kills whatever the program left running.

func (s *Sandbox) command(spec Spec) *exec.Cmd {
	l := spec.Limits
	cpuSeconds := l.CPUms/1000 + 1 // whole seconds, rounded up past the limit: the caller compares exact CPU time
	var data int64
	// With a cgroup, memory is limited by what the program really uses; without one, by its data segment,
	// which some runtimes can't start under (they reserve large areas up front): those rely on their own flags.
	if l.MemoryMB > 0 && s.cgroups == nil && !l.NoDataLimit {
		data = int64(l.MemoryMB) << 20
	}
	nproc := 0
	if s.Mode == Isolated && s.cgroups == nil {
		nproc = l.Processes // with a cgroup, pids.max does this
	}
	uid := -1 // plain mode: stay who we are
	if s.Mode == Isolated {
		uid = spec.UID
	}
	args := []string{HelperArg, strconv.Itoa(uid), strconv.Itoa(cpuSeconds), strconv.FormatInt(data, 10), strconv.FormatInt(l.FileBytes, 10), strconv.Itoa(nproc), "--"}
	cmd := exec.Command(s.self, append(args, spec.Args...)...)
	attr := &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	if s.Mode == Isolated {
		// A mount namespace too, so the helper can mount a /proc of the new PID namespace: the program sees
		// only its own processes, not the machine's. The helper starts as root for that, then becomes the
		// job's user before it starts the program.
		attr.Cloneflags = syscall.CLONE_NEWNET | syscall.CLONE_NEWPID | syscall.CLONE_NEWIPC | syscall.CLONE_NEWUTS | syscall.CLONE_NEWNS
	} else {
		attr.Setpgid = true
	}
	cmd.SysProcAttr = attr
	return cmd
}

// prepare sets up what isolated mode adds around one run: the status pipe and the cgroup
func (s *Sandbox) prepare(cmd *exec.Cmd, spec Spec) (finish func(*Result), err error) {
	if s.Mode != Isolated {
		return func(*Result) {}, nil
	}
	statusR, statusW, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	cmd.ExtraFiles = []*os.File{statusW} // fd 3 in the helper
	var cg *runCgroup
	if s.cgroups != nil {
		memory := int64(0)
		if spec.Limits.MemoryMB > 0 {
			memory = int64(spec.Limits.MemoryMB) << 20
		}
		cg, err = s.cgroups.create(memory, spec.Limits.Processes)
		if err != nil {
			statusR.Close()
			statusW.Close()
			return nil, err
		}
		cmd.SysProcAttr.UseCgroupFD = true
		cmd.SysProcAttr.CgroupFD = cg.fd
	}
	return func(r *Result) {
		statusW.Close()
		// The helper wrote how the program ended, unless it was killed first (time limit, cancel)
		if line, err := bufio.NewReader(io.LimitReader(statusR, 64)).ReadString('\n'); err == nil {
			var code, sig int
			if _, err := fmt.Sscanf(line, "%d %d", &code, &sig); err == nil {
				r.ExitCode, r.Signal = code, sig
			}
		}
		statusR.Close()
		if cg != nil {
			peak, oom := cg.finish()
			if peak > 0 {
				r.RSSkb = peak
			}
			r.OOMKilled = oom
		}
	}, nil
}

// afterStart: the agent's copy of the pipe's write end must close, or reading it would wait forever
func (s *Sandbox) afterStart(cmd *exec.Cmd) {
	for _, f := range cmd.ExtraFiles {
		f.Close()
	}
}

func (s *Sandbox) kill(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	if s.Mode == Isolated {
		// The helper is PID 1 of the namespace: killing it kills everything in it
		_ = cmd.Process.Kill()
		return
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
}

func maxRSS(ps *os.ProcessState) int64 {
	if ru, ok := ps.SysUsage().(*syscall.Rusage); ok {
		return ru.Maxrss // KB on Linux
	}
	return 0
}

func exitInfo(ps *os.ProcessState) (int, int) {
	if ws, ok := ps.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		return -1, int(ws.Signal())
	}
	return ps.ExitCode(), 0
}

// probe checks that namespaces and user switching work here (root, and in Docker --privileged), and sets up
// cgroups when it can
func (s *Sandbox) probe() error {
	if os.Geteuid() != 0 {
		return fmt.Errorf("isolated mode needs root (in Docker: --privileged); RUNNER_SANDBOX=none runs without isolation")
	}
	if os.Getenv("RUNNER_CGROUPS") != "off" {
		if cg, err := setupCgroups(); err == nil {
			s.cgroups = cg
		} else {
			s.Notes = append(s.Notes, fmt.Sprintf("no cgroups (%v): memory is limited per process, less precisely", err))
		}
	}
	r := s.Run(context.Background(), Spec{Args: []string{"true"}, Dir: "/", UID: RunUID(0), Env: []string{"PATH=/usr/bin:/bin"},
		Limits: Limits{CPUms: 1000, WallMs: 10_000, MemoryMB: 64, Processes: 16}})
	if r.Err != nil || r.ExitCode != 0 {
		return fmt.Errorf("can't create an isolated process (in Docker, run the runner with --privileged): %v (exit %d, signal %d)", r.Err, r.ExitCode, r.Signal)
	}
	return nil
}

// Own gives a job's folder to a user (isolated mode), so only that user's programs can read or change it.
func (s *Sandbox) Own(dir string, uid int) error {
	if s.Mode != Isolated {
		return nil
	}
	return filepath.Walk(dir, func(path string, _ os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		return os.Lchown(path, uid, uid)
	})
}

// ── cgroups v2 ──

type cgroups struct {
	dir  string
	next atomic.Int64
}

type runCgroup struct {
	dir string
	fd  int
}

// setupCgroups makes /sys/fs/cgroup/runner-jobs, where each run gets its own cgroup. cgroup v2 lets a cgroup
// give controllers to its children only when it has no processes itself, so the runner first moves out of the
// container's root cgroup into a leaf of its own.
func setupCgroups() (*cgroups, error) {
	// The runner's own cgroup: the container's root in Docker, a service's cgroup elsewhere (which must be
	// delegated to it, or this fails and memory is limited per process instead)
	self, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return nil, err
	}
	line := strings.TrimSpace(string(self))
	if !strings.HasPrefix(line, "0::") || strings.Contains(line, "\n") {
		return nil, errors.New("not cgroup v2")
	}
	base := filepath.Join(cgroupRoot, strings.TrimPrefix(line, "0::"))
	if filepath.Base(base) == "runner-agent" {
		base = filepath.Dir(base) // set up already, by an earlier sandbox in this process
	}
	return setupCgroupsIn(base)
}

func setupCgroupsIn(cgroupRoot string) (*cgroups, error) {
	controllers, err := os.ReadFile(filepath.Join(cgroupRoot, "cgroup.controllers"))
	if err != nil {
		return nil, err
	}
	for _, want := range []string{"memory", "pids"} {
		if !strings.Contains(" "+string(controllers)+" ", " "+want+" ") {
			return nil, fmt.Errorf("the %s controller isn't available", want)
		}
	}
	agent := filepath.Join(cgroupRoot, "runner-agent")
	if err := os.Mkdir(agent, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	procs, err := os.ReadFile(filepath.Join(cgroupRoot, "cgroup.procs"))
	if err != nil {
		return nil, err
	}
	for _, pid := range strings.Fields(string(procs)) {
		_ = os.WriteFile(filepath.Join(agent, "cgroup.procs"), []byte(pid), 0o644) // a process may be gone already
	}
	if err := os.WriteFile(filepath.Join(cgroupRoot, "cgroup.subtree_control"), []byte("+memory +pids"), 0o644); err != nil {
		return nil, err
	}
	jobs := filepath.Join(cgroupRoot, "runner-jobs")
	if err := os.Mkdir(jobs, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(jobs, "cgroup.subtree_control"), []byte("+memory +pids"), 0o644); err != nil {
		return nil, err
	}
	return &cgroups{dir: jobs}, nil
}

func (c *cgroups) create(memoryBytes int64, processes int) (*runCgroup, error) {
	dir := filepath.Join(c.dir, fmt.Sprintf("run-%d-%d", os.Getpid(), c.next.Add(1)))
	if err := os.Mkdir(dir, 0o755); err != nil {
		return nil, err
	}
	write := func(file, value string) error { return os.WriteFile(filepath.Join(dir, file), []byte(value), 0o644) }
	fail := func(err error) (*runCgroup, error) {
		_ = os.Remove(dir)
		return nil, err
	}
	if memoryBytes > 0 {
		if err := write("memory.max", strconv.FormatInt(memoryBytes, 10)); err != nil {
			return fail(err)
		}
		_ = write("memory.swap.max", "0") // no swap controller: nothing to limit
	}
	if processes > 0 {
		if err := write("pids.max", strconv.Itoa(processes)); err != nil {
			return fail(err)
		}
	}
	fd, err := unix.Open(dir, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return fail(err)
	}
	return &runCgroup{dir: dir, fd: fd}, nil
}

// finish reads the run's peak memory (KB) and whether the kernel killed it for memory, then removes the cgroup
func (cg *runCgroup) finish() (peakKB int64, oom bool) {
	if b, err := os.ReadFile(filepath.Join(cg.dir, "memory.peak")); err == nil {
		if n, err := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64); err == nil {
			peakKB = n / 1024
		}
	}
	if b, err := os.ReadFile(filepath.Join(cg.dir, "memory.events")); err == nil {
		for _, line := range strings.Split(string(b), "\n") {
			if f := strings.Fields(line); len(f) == 2 && f[0] == "oom_kill" && f[1] != "0" {
				oom = true
			}
		}
	}
	_ = os.WriteFile(filepath.Join(cg.dir, "cgroup.kill"), []byte("1"), 0o644)
	unix.Close(cg.fd)
	for i := 0; i < 100; i++ { // empty once the kernel has finished tearing the processes down
		if err := os.Remove(cg.dir); err == nil || errors.Is(err, os.ErrNotExist) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	return
}

// ── Inside the sandbox ──

// Helper runs inside the sandbox. Arguments: uid (-1: plain mode) cpuSeconds dataBytes fileBytes processes -- program...
// As PID 1 (isolated mode) it starts the program as its child; otherwise it becomes the program.
func Helper(args []string) {
	if len(args) < 1 {
		fmt.Fprintln(os.Stderr, "runner: bad helper arguments")
		os.Exit(127)
	}
	uid, err := strconv.Atoi(args[0])
	if err != nil {
		fmt.Fprintf(os.Stderr, "runner: bad user %q\n", args[0])
		os.Exit(127)
	}
	args = args[1:]
	if os.Getpid() != 1 {
		child(args)
		return
	}
	syscall.CloseOnExec(3) // the status pipe stays with the helper
	status := os.NewFile(3, "status")
	fail := func(what string, err error) {
		fmt.Fprintf(os.Stderr, "runner: %s: %v\n", what, err)
		fmt.Fprintf(status, "127 0\n")
		os.Exit(127)
	}
	if uid >= 0 {
		// Still root, in fresh namespaces: a /proc that shows only this PID namespace (mounts stay inside
		// this mount namespace), then become the job's user for good
		if err := unix.Mount("", "/", "", unix.MS_REC|unix.MS_PRIVATE, ""); err != nil {
			fail("make mounts private", err)
		}
		if err := unix.Mount("proc", "/proc", "proc", unix.MS_NOSUID|unix.MS_NODEV|unix.MS_NOEXEC, ""); err != nil {
			fail("mount /proc", err)
		}
		if err := syscall.Setgroups([]int{}); err != nil {
			fail("drop groups", err)
		}
		if err := syscall.Setgid(uid); err != nil {
			fail("setgid", err)
		}
		if err := syscall.Setuid(uid); err != nil {
			fail("setuid", err)
		}
		// Changing user cleared the parent-death signal: the sandbox still ends if the runner dies
		_ = unix.Prctl(unix.PR_SET_PDEATHSIG, uintptr(syscall.SIGKILL), 0, 0, 0)
	}
	pid, err := syscall.ForkExec("/proc/self/exe", append([]string{"runner", ChildArg}, args...), &syscall.ProcAttr{
		Env:   os.Environ(),
		Files: []uintptr{0, 1, 2},
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "runner: can't start the program: %v\n", err)
		fmt.Fprintf(status, "127 0\n")
		os.Exit(127)
	}
	for {
		var ws syscall.WaitStatus
		got, err := syscall.Wait4(-1, &ws, 0, nil)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			os.Exit(1)
		}
		if got != pid {
			continue // something the program started and left behind
		}
		code, sig := ws.ExitStatus(), 0
		if ws.Signaled() {
			code, sig = -1, int(ws.Signal())
		}
		fmt.Fprintf(status, "%d %d\n", code, sig)
		os.Exit(0)
	}
}

// Child runs as the program's own process (ChildArg): set its limits, then become the program
func Child(args []string) { child(args) }

func child(args []string) {
	fail := func(msg string, err error) {
		fmt.Fprintf(os.Stderr, "runner: %s: %v\n", msg, err)
		os.Exit(127)
	}
	if len(args) < 6 || args[4] != "--" {
		fail("bad helper arguments", fmt.Errorf("%q", args))
	}
	num := func(s string) uint64 {
		n, err := strconv.ParseUint(s, 10, 64)
		if err != nil {
			fail("bad limit", err)
		}
		return n
	}
	cpu, data, fsize, nproc := num(args[0]), num(args[1]), num(args[2]), num(args[3])
	set := func(resource int, soft, hard uint64) {
		if err := unix.Setrlimit(resource, &unix.Rlimit{Cur: soft, Max: hard}); err != nil {
			fail("setrlimit", err)
		}
	}
	set(unix.RLIMIT_CPU, cpu, cpu+1) // SIGXCPU at the soft limit, SIGKILL a second later
	if data > 0 {
		set(unix.RLIMIT_DATA, data, data)
	}
	if fsize > 0 {
		set(unix.RLIMIT_FSIZE, fsize, fsize)
	}
	if nproc > 0 {
		set(unix.RLIMIT_NPROC, nproc, nproc)
	}
	set(unix.RLIMIT_STACK, stackBytes, stackBytes)
	set(unix.RLIMIT_CORE, 0, 0)
	set(unix.RLIMIT_NOFILE, 256, 256)

	program := args[5:]
	path, err := exec.LookPath(program[0])
	if err != nil {
		fail("can't find "+program[0], err)
	}
	if err := syscall.Exec(path, program, os.Environ()); err != nil {
		fail("can't start "+program[0], err)
	}
}
