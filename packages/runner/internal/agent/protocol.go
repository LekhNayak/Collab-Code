package agent

// The runner and the API server talk in JSON text messages over one WebSocket that the runner opens
// (wss://<api>/_/runners, "Authorization: Bearer <token>"). See docs/runner.md.
//
// Server to runner:
//   {"t":"job", "job", "kind":"run"|"batch", "language", "code", "files", "stdin", "inputs", "limits",
//    "stopAfterTle", "stream", "interactive"}
//   {"t":"stdin", "job", "data"}   {"t":"eof", "job"}   {"t":"cancel", "job"}
// Runner to server:
//   {"t":"hello", ...}                            once, after connecting
//   {"t":"compiled", "job", "ok", "output"}       compiled languages, before anything runs
//   {"t":"out", "job", "stream", "data"}          streamed runs, as output arrives
//   {"t":"test", "job", "record"}                 batches, one per test
//   {"t":"done", "job", "exit"?, "error"?, "busy"?}  last message of every job

// ProtocolVersion changes only when old servers and runners can't understand each other.
const ProtocolVersion = 1

type File struct {
	File string `json:"file"`
	Code string `json:"code"`
}

type JobLimits struct {
	CPUms       int `json:"cpuMs"`
	WallMs      int `json:"wallMs"`
	MemoryMB    int `json:"memoryMb"`
	OutputBytes int `json:"outputBytes"`
}

// Incoming is any message from the server.
type Incoming struct {
	T            string     `json:"t"`
	Job          string     `json:"job"`
	Kind         string     `json:"kind"`
	Language     string     `json:"language"`
	Code         string     `json:"code"`
	Files        []File     `json:"files"`
	Stdin        string     `json:"stdin"`
	Inputs       []string   `json:"inputs"`
	Limits       *JobLimits `json:"limits"`
	StopAfterTLE bool       `json:"stopAfterTle"`
	Stream       bool       `json:"stream"`
	Interactive  bool       `json:"interactive"`
	Data         string     `json:"data"`
}

type LanguageInfo struct {
	Language string   `json:"language"`
	Version  string   `json:"version"`
	Aliases  []string `json:"aliases"`
}

type Hello struct {
	T         string         `json:"t"`
	Protocol  int            `json:"protocol"`
	Name      string         `json:"name"`
	Capacity  int            `json:"capacity"`
	Sandbox   string         `json:"sandbox"`
	Languages []LanguageInfo `json:"languages"`
}

// Record is one run of the program: the same shape the server reads from its Wandbox batch harness.
type Record struct {
	I               int    `json:"i"`
	Code            *int   `json:"code"` // exit code, if it exited
	Sig             *int   `json:"sig"`  // signal that ended it
	CPU             int64  `json:"cpu"`  // ms
	RSS             int64  `json:"rss"`  // KB
	WallKilled      bool   `json:"wallKilled"`
	Stdout          string `json:"stdout"`
	StdoutTruncated bool   `json:"stdoutTruncated"` // always false here: past the limit is OLE
	Stderr          string `json:"stderr"`
	OLE             bool   `json:"ole"` // printed more than the output limit
	OOM             bool   `json:"oom"` // stopped at the memory limit
}

type Compiled struct {
	T      string `json:"t"`
	Job    string `json:"job"`
	OK     bool   `json:"ok"`
	Output string `json:"output"`
}

type Out struct {
	T      string `json:"t"`
	Job    string `json:"job"`
	Stream string `json:"stream"`
	Data   string `json:"data"`
}

type Test struct {
	T      string `json:"t"`
	Job    string `json:"job"`
	Record Record `json:"record"`
}

type Done struct {
	T     string  `json:"t"`
	Job   string  `json:"job"`
	Exit  *Record `json:"exit,omitempty"`
	Error string  `json:"error,omitempty"`
	Busy  bool    `json:"busy,omitempty"`
}
