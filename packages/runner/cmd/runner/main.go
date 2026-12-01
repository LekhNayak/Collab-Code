// The Colab Code runner: connects out to the API server and runs code for it. See docs/runner.md.
//
//	runner          connect (settings in RUNNER_* environment variables)
//	runner token    make a new token, and the hash to give the server
package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"

	"colabcode/runner/internal/agent"
	"colabcode/runner/internal/lang"
	"colabcode/runner/internal/sandbox"
)

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case sandbox.HelperArg:
			sandbox.Helper(os.Args[2:])
			return
		case sandbox.ChildArg:
			sandbox.Child(os.Args[2:])
			return
		case "token":
			newToken()
			return
		}
	}
	logger := log.New(os.Stderr, "[runner] ", log.LstdFlags)
	cfg, err := configFromEnv(logger)
	if err != nil {
		logger.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := agent.New(cfg).Run(ctx); err != nil {
		logger.Fatal(err)
	}
}

func newToken() {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		log.Fatal(err)
	}
	token := "rt_" + hex.EncodeToString(b)
	sum := sha256.Sum256([]byte(token))
	fmt.Printf("Token (RUNNER_TOKEN on the runner):\n  %s\n\nHash (add to RUNNER_TOKENS on the API server):\n  sha256:%s\n", token, hex.EncodeToString(sum[:]))
}

func env(name, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		return v
	}
	return fallback
}

// serverURL accepts the API's address in any usual form: https://api.example.com becomes
// wss://api.example.com/_/runners
func serverURL(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return "", fmt.Errorf("RUNNER_SERVER %q isn't a URL like https://api.example.com", raw)
	}
	switch u.Scheme {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	case "ws", "wss":
	default:
		return "", fmt.Errorf("RUNNER_SERVER must start with https://, http://, wss:// or ws://")
	}
	if u.Path == "" || u.Path == "/" {
		u.Path = "/_/runners"
	}
	return u.String(), nil
}

func configFromEnv(logger *log.Logger) (agent.Config, error) {
	var cfg agent.Config
	server, err := serverURL(env("RUNNER_SERVER", ""))
	if err != nil {
		return cfg, err
	}
	token := env("RUNNER_TOKEN", "")
	if token == "" {
		return cfg, fmt.Errorf("set RUNNER_TOKEN (make one with: runner token)")
	}
	host, _ := os.Hostname()
	capacity, _ := strconv.Atoi(env("RUNNER_CAPACITY", ""))
	if capacity <= 0 {
		capacity = max(1, min(runtime.NumCPU(), 8))
	}

	mode := sandbox.Mode(env("RUNNER_SANDBOX", string(sandbox.Isolated)))
	sb, err := sandbox.New(mode)
	if err != nil {
		return cfg, err
	}
	for _, note := range sb.Notes {
		logger.Print(note)
	}
	if mode == sandbox.Plain {
		logger.Printf("WARNING: RUNNER_SANDBOX=none: programs run without isolation, as this user, with network access. Use it only for your own code.")
	}

	defaultWork := filepath.Join(os.TempDir(), "colab-runner")
	if runtime.GOOS == "linux" && os.Geteuid() == 0 {
		defaultWork = "/var/runner"
	}
	root := env("RUNNER_WORKDIR", defaultWork)
	work := filepath.Join(root, "jobs")
	goCache := filepath.Join(root, "cache", "go")
	for _, dir := range []string{work, goCache} {
		if err := os.MkdirAll(dir, 0o711); err != nil {
			return cfg, err
		}
	}
	// Job folders are private to their job's user; this one only has to be passable
	if err := os.Chmod(work, 0o711); err != nil {
		return cfg, err
	}
	if err := sb.Own(goCache, sandbox.CompileUID); err != nil {
		return cfg, err
	}

	baseEnv := []string{"PATH=" + env("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"), "LANG=C.UTF-8", "LC_ALL=C.UTF-8"}
	if runtime.GOOS == "windows" {
		// Windows programs need these to start at all
		for _, name := range []string{"SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "LOCALAPPDATA", "APPDATA", "USERPROFILE"} {
			if v := os.Getenv(name); v != "" {
				baseEnv = append(baseEnv, name+"="+v)
			}
		}
	}
	languages := lang.Detect(context.Background(), append(append([]string{}, baseEnv...), "HOME="+root, "GOCACHE="+goCache))
	if len(languages) == 0 {
		return cfg, fmt.Errorf("no language is installed (python3, node, gcc, ...)")
	}
	names := make([]string, len(languages))
	for i, l := range languages {
		names[i] = l.Name + " " + l.Version
	}
	logger.Printf("languages: %s", strings.Join(names, ", "))

	return agent.Config{
		Server: server, Token: token, Name: env("RUNNER_NAME", host), Capacity: capacity,
		WorkDir: work, GoCache: goCache, BaseEnv: baseEnv, Sandbox: sb, Languages: languages, Log: logger,
	}, nil
}
