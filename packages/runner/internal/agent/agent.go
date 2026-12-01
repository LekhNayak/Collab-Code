// Package agent connects the runner to the API server and runs the jobs it sends.
package agent

import (
	"context"
	"errors"
	"log"
	"net/http"
	"sync"
	"time"

	"colabcode/runner/internal/lang"
	"colabcode/runner/internal/sandbox"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

type Config struct {
	Server    string // wss://api.example.com/_/runners
	Token     string
	Name      string
	Capacity  int // jobs at once
	WorkDir   string
	GoCache   string // Go's build cache, shared by compiles
	BaseEnv   []string
	Sandbox   *sandbox.Sandbox
	Languages []lang.Installed
	Log       *log.Logger
}

type Agent struct {
	cfg   Config
	slots chan int
	mu    sync.Mutex
	jobs  map[string]*running
}

type running struct {
	cancel context.CancelFunc
	stdin  chan []byte // interactive runs: what the person types
	closed bool
}

func New(cfg Config) *Agent {
	a := &Agent{cfg: cfg, slots: make(chan int, cfg.Capacity), jobs: map[string]*running{}}
	for i := 0; i < cfg.Capacity; i++ {
		a.slots <- i
	}
	return a
}

// ErrRefused means the server turned the runner away (a wrong token): retrying won't help soon.
var ErrRefused = errors.New("the server refused this runner: check RUNNER_TOKEN")

// Run stays connected until ctx ends, reconnecting with backoff after a dropped connection.
func (a *Agent) Run(ctx context.Context) error {
	backoff := time.Second
	for {
		start := time.Now()
		err := a.session(ctx)
		if ctx.Err() != nil {
			return nil
		}
		if time.Since(start) > time.Minute {
			backoff = time.Second // it was up for a while: this is a fresh problem
		}
		wait := backoff
		if errors.Is(err, ErrRefused) {
			wait = time.Minute
		}
		a.cfg.Log.Printf("disconnected (%v); reconnecting in %s", err, wait)
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(wait):
		}
		backoff = min(backoff*2, 30*time.Second)
	}
}

func (a *Agent) hello() Hello {
	h := Hello{T: "hello", Protocol: ProtocolVersion, Name: a.cfg.Name, Capacity: a.cfg.Capacity, Sandbox: string(a.cfg.Sandbox.Mode)}
	for _, l := range a.cfg.Languages {
		h.Languages = append(h.Languages, LanguageInfo{Language: l.Name, Version: l.Version, Aliases: l.Aliases})
	}
	return h
}

func (a *Agent) session(ctx context.Context) error {
	dialCtx, cancelDial := context.WithTimeout(ctx, 20*time.Second)
	c, resp, err := websocket.Dial(dialCtx, a.cfg.Server, &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Authorization":              {"Bearer " + a.cfg.Token},
			"ngrok-skip-browser-warning": {"1"},
		},
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	cancelDial()
	if err != nil {
		if resp != nil && (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) {
			return ErrRefused
		}
		return err
	}
	defer c.CloseNow()
	c.SetReadLimit(64 << 20)

	// Jobs of this connection stop when it drops: the server has already given up on them
	sctx, cancel := context.WithCancel(ctx)
	defer cancel()
	send := func(v any) {
		wctx, cancelWrite := context.WithTimeout(sctx, 30*time.Second)
		defer cancelWrite()
		if err := wsjson.Write(wctx, c, v); err != nil && sctx.Err() == nil {
			a.cfg.Log.Printf("send failed: %v", err)
			c.CloseNow()
		}
	}
	send(a.hello())
	a.cfg.Log.Printf("connected to %s as %q (%d at a time, %d languages)", a.cfg.Server, a.cfg.Name, a.cfg.Capacity, len(a.cfg.Languages))

	for {
		var m Incoming
		if err := wsjson.Read(sctx, c, &m); err != nil {
			var ce websocket.CloseError
			if errors.As(err, &ce) && (ce.Code == 4401 || ce.Code == 4403) {
				return ErrRefused
			}
			return err
		}
		a.handle(sctx, m, send)
	}
}

func (a *Agent) handle(ctx context.Context, m Incoming, send func(any)) {
	switch m.T {
	case "job":
		select {
		case slot := <-a.slots:
			jctx, cancel := context.WithCancel(ctx)
			r := &running{cancel: cancel}
			if m.Interactive {
				r.stdin = make(chan []byte, 256)
			}
			a.mu.Lock()
			a.jobs[m.Job] = r
			a.mu.Unlock()
			go func() {
				done := a.runJob(jctx, m, slot, r.stdin, send)
				cancel()
				a.mu.Lock()
				delete(a.jobs, m.Job)
				if r.stdin != nil && !r.closed {
					r.closed = true
					close(r.stdin)
				}
				a.mu.Unlock()
				a.slots <- slot
				send(done)
			}()
		default:
			send(Done{T: "done", Job: m.Job, Busy: true, Error: "this runner is busy"})
		}
	case "stdin", "eof", "cancel":
		a.mu.Lock()
		defer a.mu.Unlock()
		r := a.jobs[m.Job]
		if r == nil {
			return
		}
		switch {
		case m.T == "cancel":
			r.cancel()
		case r.stdin == nil || r.closed:
		case m.T == "eof":
			r.closed = true
			close(r.stdin)
		default:
			select {
			case r.stdin <- []byte(m.Data):
			default: // the program isn't reading: drop rather than hold up every other job's messages
			}
		}
	}
}
