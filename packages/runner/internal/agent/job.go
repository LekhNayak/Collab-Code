package agent

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"colabcode/runner/internal/lang"
	"colabcode/runner/internal/sandbox"
)

const (
	compileOutputBytes = 64 << 10
	stderrBytes        = 64 << 10
	fileBytes          = 16 << 20
	processes          = 128
	maxCPUms           = 60_000
	maxWallMs          = 30 * 60_000 // an interactive run waiting for typing
	maxMemoryMB        = 2048
	maxOutputBytes     = 16 << 20
	streamFlushBytes   = 16 << 10
	streamFlushEvery   = 30 * time.Millisecond
)

var compileLimits = sandbox.Limits{CPUms: 30_000, WallMs: 60_000, MemoryMB: 2048, FileBytes: 512 << 20, Processes: processes}

var safeName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$`)

func clamp(v, lo, hi, def int) int {
	if v <= 0 {
		return def
	}
	return max(lo, min(v, hi))
}

// runJob runs one job, sending its progress, and returns its last message (sent once the slot is free again,
// so the server may send the next job the moment it reads it)
func (a *Agent) runJob(ctx context.Context, m Incoming, slot int, stdin chan []byte, send func(any)) Done {
	fail := func(format string, args ...any) Done {
		return Done{T: "done", Job: m.Job, Error: fmt.Sprintf(format, args...)}
	}
	l, ok := lang.Find(a.cfg.Languages, m.Language)
	if !ok {
		return fail("%s isn't installed on runner %q", m.Language, a.cfg.Name)
	}
	var given JobLimits
	if m.Limits != nil {
		given = *m.Limits
	}
	limits := JobLimits{
		CPUms:       clamp(given.CPUms, 100, maxCPUms, 10_000),
		WallMs:      clamp(given.WallMs, 500, maxWallMs, 30_000),
		MemoryMB:    clamp(given.MemoryMB, 16, maxMemoryMB, 512),
		OutputBytes: clamp(given.OutputBytes, 1024, maxOutputBytes, 1<<20),
	}

	dir := filepath.Join(a.cfg.WorkDir, "job-"+fmt.Sprint(slot)+"-"+safeID(m.Job))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fail("can't create the job folder: %v", err)
	}
	defer os.RemoveAll(dir)

	source, compile, run := l.Steps(m.Code, limits.MemoryMB)
	if err := os.WriteFile(filepath.Join(dir, source), []byte(m.Code), 0o644); err != nil {
		return fail("can't write the program: %v", err)
	}
	for _, f := range m.Files {
		// Files next to the program, flat: never a path, and never in place of the program or what it compiles to
		if !safeName.MatchString(f.File) || f.File == source || f.File == "main" {
			continue
		}
		_ = os.WriteFile(filepath.Join(dir, f.File), []byte(f.Code), 0o644)
	}
	env := append(append([]string{}, a.cfg.BaseEnv...), "HOME="+dir, "TMPDIR="+dir)
	env = append(env, l.Env...)

	if compile != nil {
		if err := a.cfg.Sandbox.Own(dir, sandbox.CompileUID); err != nil {
			return fail("can't prepare the job folder: %v", err)
		}
		out := &sandbox.LimitedWriter{Max: compileOutputBytes}
		compileEnv := env
		if l.Name == "go" {
			compileEnv = append(append([]string{}, env...), "GOCACHE="+a.cfg.GoCache)
		}
		r := a.cfg.Sandbox.Run(ctx, sandbox.Spec{
			Args: compile, Dir: dir, Env: compileEnv, Stdin: strings.NewReader(""),
			Stdout: out, Stderr: out, Limits: compileLimits, UID: sandbox.CompileUID,
		})
		if ctx.Err() != nil {
			return fail("cancelled")
		}
		ok := r.Err == nil && r.ExitCode == 0
		output := out.String()
		switch {
		case r.Err != nil:
			output = fmt.Sprintf("the compiler could not start: %v", r.Err)
		case r.WallKilled || r.Signal != 0:
			output += "\nCompilation took too long or used too much memory."
		}
		send(Compiled{T: "compiled", Job: m.Job, OK: ok, Output: output})
		if !ok {
			return Done{T: "done", Job: m.Job}
		}
	}
	if err := a.cfg.Sandbox.Own(dir, sandbox.RunUID(slot)); err != nil {
		return fail("can't prepare the job folder: %v", err)
	}

	step := runStep{a: a, dir: dir, env: env, args: run, uid: sandbox.RunUID(slot), limits: limits, memoryMB: limits.MemoryMB + l.MemoryOverheadMB, noDataLimit: l.NoDataLimit}
	switch m.Kind {
	case "batch":
		for i, input := range m.Inputs {
			if ctx.Err() != nil {
				return fail("cancelled")
			}
			rec := step.run(ctx, strings.NewReader(input), nil)
			rec.I = i
			send(Test{T: "test", Job: m.Job, Record: rec})
			tle := rec.WallKilled || (rec.Sig != nil && *rec.Sig == sigXCPU) || rec.CPU > int64(limits.CPUms)
			if tle && m.StopAfterTLE {
				break
			}
		}
		return Done{T: "done", Job: m.Job}
	default: // "run"
		var in io.Reader = strings.NewReader(m.Stdin)
		if stdin != nil {
			// A real pipe, handed to the program as is: with an io.Reader, exec would wait for typing that never
			// comes before reporting the exit
			pr, pw, err := os.Pipe()
			if err != nil {
				return fail("can't create the input pipe: %v", err)
			}
			in = pr
			defer pr.Close() // once the program is gone, a write blocked on a full pipe fails
			if m.Stdin != "" {
				stdin <- []byte(m.Stdin)
			}
			go func() {
				for data := range stdin {
					if _, err := pw.Write(data); err != nil {
						break
					}
				}
				pw.Close()
				for range stdin { // drain until the job's end closes it
				}
			}()
		}
		var forward func(stream string) func([]byte)
		var streams []*streamer
		if m.Stream {
			forward = func(stream string) func([]byte) {
				s := &streamer{send: func(data string) { send(Out{T: "out", Job: m.Job, Stream: stream, Data: data}) }}
				streams = append(streams, s)
				return s.add
			}
		}
		rec := step.run(ctx, in, forward)
		for _, s := range streams {
			s.flush(true)
		}
		if ctx.Err() != nil {
			return fail("cancelled")
		}
		if m.Stream {
			rec.Stdout, rec.Stderr = "", ""
		}
		return Done{T: "done", Job: m.Job, Exit: &rec}
	}
}

const sigXCPU = 24

type runStep struct {
	a           *Agent
	dir         string
	env         []string
	args        []string
	uid         int
	limits      JobLimits
	memoryMB    int
	noDataLimit bool
}

func (s runStep) run(ctx context.Context, stdin io.Reader, forward func(stream string) func([]byte)) Record {
	rctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stdout := &sandbox.LimitedWriter{Max: s.limits.OutputBytes, OnExceed: cancel}
	stderr := &sandbox.LimitedWriter{Max: stderrBytes}
	if forward != nil {
		stdout.Forward = forward("stdout")
		stderr.Forward = forward("stderr")
	}
	r := s.a.cfg.Sandbox.Run(rctx, sandbox.Spec{
		Args: s.args, Dir: s.dir, Env: s.env, Stdin: stdin, Stdout: stdout, Stderr: stderr, UID: s.uid,
		Limits: sandbox.Limits{CPUms: s.limits.CPUms, WallMs: s.limits.WallMs, MemoryMB: s.memoryMB, NoDataLimit: s.noDataLimit, FileBytes: fileBytes, Processes: processes},
	})
	rec := Record{CPU: r.CPUms, RSS: r.RSSkb, WallKilled: r.WallKilled, Stdout: stdout.String(), Stderr: stderr.String(), OLE: stdout.Exceeded(), OOM: r.OOMKilled}
	switch {
	case r.Err != nil:
		code := 127
		rec.Code = &code
		rec.Stderr = fmt.Sprintf("the program could not start: %v", r.Err)
	case r.Signal != 0:
		sig := r.Signal
		rec.Sig = &sig
	default:
		code := r.ExitCode
		rec.Code = &code
	}
	return rec
}

// streamer batches output into messages, never splitting a UTF-8 character between two of them
type streamer struct {
	mu    sync.Mutex
	buf   []byte
	timer *time.Timer
	send  func(string)
}

func (s *streamer) add(p []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.buf = append(s.buf, p...)
	if len(s.buf) >= streamFlushBytes {
		s.flushLocked(false)
	} else if s.timer == nil {
		s.timer = time.AfterFunc(streamFlushEvery, func() { s.flush(false) })
	}
}

func (s *streamer) flush(final bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.flushLocked(final)
}

func (s *streamer) flushLocked(final bool) {
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
	}
	n := len(s.buf)
	if !final {
		n = completeUTF8(s.buf)
	}
	if n == 0 {
		return
	}
	s.send(string(s.buf[:n]))
	s.buf = append(s.buf[:0], s.buf[n:]...)
}

// completeUTF8 is how much of b ends on a character boundary (an unfinished character at the end waits)
func completeUTF8(b []byte) int {
	for i := len(b) - 1; i >= 0 && i >= len(b)-utf8.UTFMax; i-- {
		if utf8.RuneStart(b[i]) {
			if utf8.FullRune(b[i:]) {
				return len(b)
			}
			return i
		}
	}
	return len(b)
}

var unsafeID = regexp.MustCompile(`[^A-Za-z0-9_-]`)

func safeID(id string) string {
	id = unsafeID.ReplaceAllString(id, "")
	if len(id) > 40 {
		id = id[:40]
	}
	return id
}
