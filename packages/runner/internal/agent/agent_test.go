package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"

	"colabcode/runner/internal/lang"
	"colabcode/runner/internal/sandbox"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// The sandbox runs this binary as its helper (sandbox.HelperArg), as it does the runner binary
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == sandbox.HelperArg {
		sandbox.Helper(os.Args[2:])
		return
	}
	if len(os.Args) > 1 && os.Args[1] == sandbox.ChildArg {
		sandbox.Child(os.Args[2:])
		return
	}
	os.Exit(m.Run())
}

// fakeServer is the API server's side of the runner socket, driven by the test
type fakeServer struct {
	t     *testing.T
	conn  chan *websocket.Conn
	hello Hello
	c     *websocket.Conn
	auth  chan string
}

func newFakeServer(t *testing.T) (*fakeServer, string) {
	f := &fakeServer{t: t, conn: make(chan *websocket.Conn, 1), auth: make(chan string, 4)}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.auth <- r.Header.Get("Authorization")
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		c.SetReadLimit(64 << 20)
		f.conn <- c
		<-r.Context().Done()
	}))
	t.Cleanup(srv.Close)
	return f, "ws" + strings.TrimPrefix(srv.URL, "http") + "/_/runners"
}

func (f *fakeServer) accept() {
	f.t.Helper()
	select {
	case f.c = <-f.conn:
	case <-time.After(10 * time.Second):
		f.t.Fatal("the runner didn't connect")
	}
	if err := wsjson.Read(context.Background(), f.c, &f.hello); err != nil || f.hello.T != "hello" {
		f.t.Fatalf("no hello: %v %+v", err, f.hello)
	}
}

func (f *fakeServer) send(v any) {
	f.t.Helper()
	if err := wsjson.Write(context.Background(), f.c, v); err != nil {
		f.t.Fatal(err)
	}
}

type reply struct {
	T      string  `json:"t"`
	Job    string  `json:"job"`
	OK     bool    `json:"ok"`
	Output string  `json:"output"`
	Stream string  `json:"stream"`
	Data   string  `json:"data"`
	Record Record  `json:"record"`
	Exit   *Record `json:"exit"`
	Error  string  `json:"error"`
	Busy   bool    `json:"busy"`
}

// until reads the job's messages up to and including its "done"
func (f *fakeServer) until(job string) []reply {
	f.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	var got []reply
	for {
		var r reply
		if err := wsjson.Read(ctx, f.c, &r); err != nil {
			f.t.Fatalf("reading job %s: %v (so far %+v)", job, err, got)
		}
		if r.Job != job {
			continue
		}
		got = append(got, r)
		if r.T == "done" {
			return got
		}
	}
}

func of(replies []reply, t string) []reply {
	var out []reply
	for _, r := range replies {
		if r.T == t {
			out = append(out, r)
		}
	}
	return out
}

func testMode() sandbox.Mode {
	if runtime.GOOS == "linux" && os.Geteuid() == 0 && os.Getenv("RUNNER_TEST_SANDBOX") != "none" {
		return sandbox.Isolated
	}
	return sandbox.Plain
}

func startAgent(t *testing.T, capacity int) (*fakeServer, []lang.Installed) {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("runs programs: Linux only (go test in the golang Docker image)")
	}
	sb, err := sandbox.New(testMode())
	if err != nil {
		t.Fatal(err)
	}
	// Not t.TempDir(): its parent folder is private, and job users must be able to pass through
	root, err := os.MkdirTemp("", "runner-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	if err := os.Chmod(root, 0o711); err != nil {
		t.Fatal(err)
	}
	goCache := root + "/gocache"
	_ = os.MkdirAll(goCache, 0o755)
	_ = sb.Own(goCache, sandbox.CompileUID)
	base := []string{"PATH=" + os.Getenv("PATH"), "LANG=C.UTF-8"}
	languages := lang.Detect(context.Background(), append(base, "HOME="+root, "GOCACHE="+goCache))
	f, url := newFakeServer(t)
	a := New(Config{
		Server: url, Token: "secret", Name: "test", Capacity: capacity, WorkDir: root, GoCache: goCache,
		BaseEnv: base, Sandbox: sb, Languages: languages, Log: log.New(io.Discard, "", 0),
	})
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go a.Run(ctx)
	f.accept()
	if got := <-f.auth; got != "Bearer secret" {
		t.Fatalf("auth header %q", got)
	}
	return f, languages
}

func need(t *testing.T, languages []lang.Installed, name string) {
	t.Helper()
	if _, ok := lang.Find(languages, name); !ok {
		t.Skipf("%s isn't installed", name)
	}
}

func TestHelloListsLanguages(t *testing.T) {
	f, languages := startAgent(t, 2)
	if f.hello.Capacity != 2 || f.hello.Protocol != ProtocolVersion || len(f.hello.Languages) != len(languages) || len(languages) == 0 {
		t.Fatalf("hello %+v", f.hello)
	}
}

func TestBatchRunsEachTestWithItsInput(t *testing.T) {
	f, languages := startAgent(t, 2)
	need(t, languages, "bash")
	f.send(map[string]any{"t": "job", "job": "b1", "kind": "batch", "language": "bash",
		"code": "read a b; echo $((a+b)); echo note >&2", "inputs": []string{"1 2", "30 4", ""},
		"limits": map[string]int{"cpuMs": 2000, "wallMs": 5000, "memoryMb": 128, "outputBytes": 1024}})
	tests := of(f.until("b1"), "test")
	if len(tests) != 3 {
		t.Fatalf("got %d tests", len(tests))
	}
	for i, want := range []string{"3\n", "34\n", "0\n"} {
		r := tests[i].Record
		if r.I != i || r.Stdout != want || r.Stderr != "note\n" || r.Code == nil || *r.Code != 0 || r.WallKilled {
			t.Errorf("test %d: %+v", i, r)
		}
	}
}

func TestCompileOnceThenRun(t *testing.T) {
	f, languages := startAgent(t, 1)
	need(t, languages, "c")
	f.send(map[string]any{"t": "job", "job": "c1", "kind": "batch", "language": "c",
		"code":   "#include <stdio.h>\nint main(){int n; if(scanf(\"%d\",&n)!=1) return 3; printf(\"%d\\n\", n*n); return 0;}",
		"inputs": []string{"7", "x"}, "limits": map[string]int{"cpuMs": 1000, "wallMs": 3000}})
	got := f.until("c1")
	compiled := of(got, "compiled")
	tests := of(got, "test")
	if len(compiled) != 1 || !compiled[0].OK || len(tests) != 2 {
		t.Fatalf("%+v", got)
	}
	if tests[0].Record.Stdout != "49\n" || *tests[1].Record.Code != 3 {
		t.Fatalf("%+v %+v", tests[0].Record, tests[1].Record)
	}
}

func TestGoCompilesWithTheSharedCache(t *testing.T) {
	f, languages := startAgent(t, 1)
	need(t, languages, "go")
	code := "package main\nimport \"fmt\"\nfunc main() { var n int; fmt.Scan(&n); fmt.Println(n + 1) }"
	for _, job := range []string{"go1", "go2"} { // the second compile reuses the first one's cache
		f.send(map[string]any{"t": "job", "job": job, "kind": "batch", "language": "go", "code": code, "inputs": []string{"41"}})
		got := f.until(job)
		if c := of(got, "compiled"); len(c) != 1 || !c[0].OK {
			t.Fatalf("%+v", got)
		}
		if tests := of(got, "test"); len(tests) != 1 || tests[0].Record.Stdout != "42\n" {
			t.Fatalf("%+v", got)
		}
	}
}

func TestCompileErrorStopsTheJob(t *testing.T) {
	f, languages := startAgent(t, 1)
	need(t, languages, "c")
	f.send(map[string]any{"t": "job", "job": "ce", "kind": "batch", "language": "c", "code": "int main( {", "inputs": []string{""}})
	got := f.until("ce")
	compiled := of(got, "compiled")
	if len(compiled) != 1 || compiled[0].OK || !strings.Contains(compiled[0].Output, "error") || len(of(got, "test")) != 0 {
		t.Fatalf("%+v", got)
	}
}

func TestTimeLimitAndStopAfterTLE(t *testing.T) {
	f, languages := startAgent(t, 1)
	need(t, languages, "bash")
	f.send(map[string]any{"t": "job", "job": "tle", "kind": "batch", "language": "bash", "stopAfterTle": true,
		"code": "while :; do :; done", "inputs": []string{"", ""}, "limits": map[string]int{"cpuMs": 300, "wallMs": 1500}})
	tests := of(f.until("tle"), "test")
	if len(tests) != 1 {
		t.Fatalf("expected to stop after the first TLE, got %d tests", len(tests))
	}
	r := tests[0].Record
	xcpu := r.Sig != nil && (*r.Sig == sigXCPU || *r.Sig == 9)
	if !(r.WallKilled || xcpu) || r.CPU < 300 {
		t.Fatalf("not a TLE: %+v", r)
	}
}

func TestOutputLimitKillsTheProgram(t *testing.T) {
	f, languages := startAgent(t, 1)
	need(t, languages, "bash")
	start := time.Now()
	f.send(map[string]any{"t": "job", "job": "ole", "kind": "batch", "language": "bash", "code": "yes",
		"inputs": []string{""}, "limits": map[string]int{"cpuMs": 5000, "wallMs": 10000, "outputBytes": 4096}})
	tests := of(f.until("ole"), "test")
	if len(tests) != 1 || !tests[0].Record.OLE || len(tests[0].Record.Stdout) != 4096 || tests[0].Record.WallKilled {
		t.Fatalf("%+v", tests)
	}
	if time.Since(start) > 5*time.Second {
		t.Fatal("not stopped promptly")
	}
}

func TestStreamedInteractiveRun(t *testing.T) {
	f, languages := startAgent(t, 1)
	need(t, languages, "bash")
	f.send(map[string]any{"t": "job", "job": "i1", "kind": "run", "language": "bash", "stream": true, "interactive": true,
		"code": "echo ready; read name; echo \"hello $name\"; read rest; echo \"rest=$rest\"", "limits": map[string]int{"cpuMs": 2000, "wallMs": 20000}})

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	var out strings.Builder
	sentName, sentEOF := false, false
	for {
		var r reply
		if err := wsjson.Read(ctx, f.c, &r); err != nil {
			t.Fatalf("%v (output so far %q)", err, out.String())
		}
		if r.T == "out" && r.Stream == "stdout" {
			out.WriteString(r.Data)
		}
		if strings.Contains(out.String(), "ready\n") && !sentName {
			sentName = true
			f.send(map[string]any{"t": "stdin", "job": "i1", "data": "Ada\n"})
		}
		if strings.Contains(out.String(), "hello Ada\n") && !sentEOF {
			sentEOF = true
			f.send(map[string]any{"t": "eof", "job": "i1"})
		}
		if r.T == "done" {
			if r.Exit == nil || *r.Exit.Code != 0 || r.Exit.Stdout != "" {
				t.Fatalf("done %+v", r)
			}
			break
		}
	}
	if out.String() != "ready\nhello Ada\nrest=\n" {
		t.Fatalf("output %q", out.String())
	}
}

func TestCancelStopsARun(t *testing.T) {
	f, languages := startAgent(t, 1)
	need(t, languages, "bash")
	f.send(map[string]any{"t": "job", "job": "k", "kind": "run", "language": "bash", "interactive": true,
		"code": "read x", "limits": map[string]int{"wallMs": 60000}})
	time.Sleep(300 * time.Millisecond)
	start := time.Now()
	f.send(map[string]any{"t": "cancel", "job": "k"})
	got := f.until("k")
	if got[len(got)-1].Error != "cancelled" || time.Since(start) > 3*time.Second {
		t.Fatalf("%+v", got)
	}
}

func TestBusyWhenFull(t *testing.T) {
	f, languages := startAgent(t, 1)
	need(t, languages, "bash")
	f.send(map[string]any{"t": "job", "job": "long", "kind": "run", "language": "bash", "code": "sleep 2", "limits": map[string]int{"wallMs": 5000}})
	f.send(map[string]any{"t": "job", "job": "second", "kind": "run", "language": "bash", "code": "true"})
	got := f.until("second")
	if !got[0].Busy {
		t.Fatalf("%+v", got)
	}
	f.until("long")
}

// The server sends the next job the moment it reads "done": the slot must already be free by then
func TestNextJobRightAfterDone(t *testing.T) {
	f, languages := startAgent(t, 1)
	need(t, languages, "bash")
	for i := 0; i < 20; i++ {
		job := fmt.Sprint("seq", i)
		f.send(map[string]any{"t": "job", "job": job, "kind": "run", "language": "bash", "code": "echo hi"})
		got := f.until(job)
		if last := got[len(got)-1]; last.Busy || last.Exit == nil || last.Exit.Stdout != "hi\n" {
			t.Fatalf("job %d: %+v", i, got)
		}
	}
}

// The program isn't PID 1 of its namespace (which ignores signals it has no handler for): abort() and the CPU
// limit end it the usual way
func TestSignalsBehaveNormally(t *testing.T) {
	f, languages := startAgent(t, 1)
	need(t, languages, "c")
	f.send(map[string]any{"t": "job", "job": "sig", "kind": "batch", "language": "c",
		"code":   "#include <stdlib.h>\n#include <stdio.h>\nint main(){int n; scanf(\"%d\",&n); if(n==1) abort(); if(n==2) for(;;); return 0;}",
		"inputs": []string{"1", "2", "0"}, "limits": map[string]int{"cpuMs": 1000, "wallMs": 5000}})
	tests := of(f.until("sig"), "test")
	if len(tests) != 3 {
		t.Fatalf("%+v", tests)
	}
	if r := tests[0].Record; r.Sig == nil || *r.Sig != 6 {
		t.Errorf("abort(): %+v", r)
	}
	if r := tests[1].Record; r.Sig == nil || *r.Sig != sigXCPU || r.WallKilled || r.CPU < 1000 {
		t.Errorf("endless loop: %+v", r)
	}
	if r := tests[2].Record; r.Code == nil || *r.Code != 0 || r.Sig != nil {
		t.Errorf("normal exit: %+v", r)
	}
}

func TestUnknownLanguage(t *testing.T) {
	f, _ := startAgent(t, 1)
	f.send(map[string]any{"t": "job", "job": "u", "kind": "run", "language": "cobol", "code": ""})
	got := f.until("u")
	if !strings.Contains(got[0].Error, "isn't installed") {
		t.Fatalf("%+v", got)
	}
}

func TestCompanionFilesAreFlatAndSafe(t *testing.T) {
	f, languages := startAgent(t, 1)
	need(t, languages, "bash")
	f.send(map[string]any{"t": "job", "job": "files", "kind": "run", "language": "bash",
		"code": "cat data.txt; ls", "files": []map[string]string{{"file": "data.txt", "code": "rows"}, {"file": "../escape", "code": "x"}, {"file": "main.sh", "code": "x"}}})
	got := f.until("files")
	exit := got[len(got)-1].Exit
	if exit == nil || !strings.HasPrefix(exit.Stdout, "rows") || strings.Contains(exit.Stdout, "escape") {
		t.Fatalf("%+v", got)
	}
}

// What only isolated mode promises (root on Linux: the Docker image, or go test as root)
func TestIsolation(t *testing.T) {
	if testMode() != sandbox.Isolated {
		t.Skip("isolated mode needs root on Linux")
	}
	f, languages := startAgent(t, 1)
	need(t, languages, "bash")
	script := strings.Join([]string{
		`echo "uid=$(id -u)"`,
		`(echo > /dev/tcp/1.1.1.1/53) 2>/dev/null && echo net=yes || echo net=no`,
		`cat /etc/shadow >/dev/null 2>&1 && echo shadow=yes || echo shadow=no`,
		`echo "pid=$$"`,
		`ls /proc | grep -cE '^[0-9]+$' | sed 's/^/procs=/'`,
	}, "; ")
	f.send(map[string]any{"t": "job", "job": "iso", "kind": "run", "language": "bash", "code": script, "limits": map[string]int{"wallMs": 10000}})
	got := f.until("iso")
	out := got[len(got)-1].Exit.Stdout
	for _, want := range []string{"uid=61000", "net=no", "shadow=no"} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in %q", want, out)
		}
	}
	// Its own PID namespace: only the helper, the program and what it started are there
	var pid, procs int
	fmt.Sscanf(out[strings.Index(out, "pid="):], "pid=%d\nprocs=%d", &pid, &procs)
	if pid == 0 || pid > 20 || procs == 0 || procs > 10 {
		t.Errorf("not in its own PID namespace: %q", out)
	}
}

func TestMemoryLimit(t *testing.T) {
	f, languages := startAgent(t, 1)
	need(t, languages, "c")
	code := "#include <stdlib.h>\n#include <string.h>\n#include <stdio.h>\nint main(){char*p=malloc(400<<20); if(!p){puts(\"nomem\");return 1;} volatile char*q=p; for(long i=0;i<(400L<<20);i+=4096) q[i]=1; puts(\"ok\"); return 0;}"
	f.send(map[string]any{"t": "job", "job": "mem", "kind": "batch", "language": "c", "code": code, "inputs": []string{""}, "limits": map[string]int{"memoryMb": 64, "wallMs": 5000}})
	tests := of(f.until("mem"), "test")
	r := tests[0].Record
	// With cgroups the kernel stops it once it really uses the memory; without, the allocation itself fails
	if strings.HasPrefix(r.Stdout, "ok") || !(r.OOM || r.Stdout == "nomem\n") {
		t.Fatalf("allocated past the limit: %+v", r)
	}
	t.Logf("oom=%v rss=%dKB", r.OOM, r.RSS)
}

func TestRecordJSONMatchesTheServer(t *testing.T) {
	code := 0
	b, _ := json.Marshal(Record{I: 1, Code: &code, CPU: 5})
	for _, key := range []string{`"i":1`, `"code":0`, `"sig":null`, `"cpu":5`, `"rss":0`, `"wallKilled":false`, `"stdoutTruncated":false`, `"ole":false`} {
		if !strings.Contains(string(b), key) {
			t.Errorf("missing %s in %s", key, b)
		}
	}
}

func TestCompleteUTF8(t *testing.T) {
	euro := []byte("a€") // € is 3 bytes
	for n, want := range map[int]int{1: 1, 2: 1, 3: 1, 4: 4} {
		if got := completeUTF8(euro[:n]); got != want {
			t.Errorf("completeUTF8(%q) = %d, want %d", euro[:n], got, want)
		}
	}
}
