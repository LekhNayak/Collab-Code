// Package lang describes the languages the runner can compile and run, and finds which are installed.
package lang

import (
	"context"
	"fmt"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// Language is how one language is compiled (if it is) and run inside a job's folder.
type Language struct {
	Name    string
	Aliases []string
	// The program's file name. Java names it after the public class (SourceFor).
	Source  string
	Compile []string // nil: interpreted
	Run     []string
	// Memory a runtime needs on top of the program's own limit (the JVM's metaspace and code cache, Go's runtime)
	MemoryOverheadMB int
	// The runtime reserves large areas at start (the JVM, V8), so a data-segment limit stops it from starting;
	// its own heap flag (Steps) holds it to the limit instead
	NoDataLimit bool
	// Environment for this language's steps, on top of the runner's base environment
	Env []string
	// Prints the version; the language is offered only when this succeeds
	Version []string
	// Takes the version from the output, when it isn't the first line
	versionPattern *regexp.Regexp
}

var all = []*Language{
	{
		Name: "python", Aliases: []string{"py"}, Source: "main.py",
		Run: []string{"python3", "main.py"}, Version: []string{"python3", "--version"},
	},
	{
		Name: "javascript", Aliases: []string{"js", "node"}, Source: "main.js",
		Run: []string{"node", "main.js"}, Version: []string{"node", "--version"},
		MemoryOverheadMB: 64, NoDataLimit: true,
	},
	{
		// Node 23.6+ runs TypeScript directly by removing the types
		Name: "typescript", Aliases: []string{"ts"}, Source: "main.ts",
		Run:              []string{"node", "--no-warnings", "main.ts"},
		MemoryOverheadMB: 64, NoDataLimit: true,
		Version: []string{"node", "-e", "if (!process.features.typescript) process.exit(1); console.log(process.version)"},
	},
	{
		Name: "c", Source: "main.c",
		Compile: []string{"gcc", "-O2", "-std=gnu17", "-pipe", "-o", "main", "main.c", "-lm"},
		Run:     []string{"./main"}, Version: []string{"gcc", "-dumpfullversion"},
	},
	{
		Name: "cpp", Aliases: []string{"c++"}, Source: "main.cpp",
		Compile: []string{"g++", "-O2", "-std=gnu++20", "-pipe", "-o", "main", "main.cpp"},
		Run:     []string{"./main"}, Version: []string{"g++", "-dumpfullversion"},
	},
	{
		Name: "java", Source: "Main.java",
		Compile:          []string{"javac", "-encoding", "UTF-8", "-J-Xss64m", "Main.java"},
		Run:              []string{"java", "-Xss64m", "-XX:+UseSerialGC", "-XX:TieredStopAtLevel=1", "-cp", ".", "Main"},
		MemoryOverheadMB: 384,
		NoDataLimit:      true,
		Version:          []string{"java", "-version"},
		versionPattern:   regexp.MustCompile(`version "([^"]+)"`),
	},
	{
		Name: "go", Source: "main.go",
		Compile:          []string{"go", "build", "-o", "main", "main.go"},
		Run:              []string{"./main"},
		MemoryOverheadMB: 64,
		Env:              []string{"CGO_ENABLED=0", "GOTOOLCHAIN=local"},
		Version:          []string{"go", "env", "GOVERSION"},
	},
	{
		Name: "rust", Source: "main.rs",
		Compile: []string{"rustc", "-O", "--edition", "2021", "-o", "main", "main.rs"},
		Run:     []string{"./main"}, Version: []string{"rustc", "--version"},
	},
	{
		Name: "bash", Aliases: []string{"shell", "sh"}, Source: "main.sh",
		Run: []string{"bash", "main.sh"}, Version: []string{"bash", "-c", "echo $BASH_VERSION"},
	},
}

// Installed is a language found on this machine, with its version.
type Installed struct {
	*Language
	Version string
}

// Detect runs each language's version command and returns the ones that work.
func Detect(ctx context.Context, env []string) []Installed {
	var found []Installed
	for _, l := range all {
		cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		cmd := exec.CommandContext(cctx, l.Version[0], l.Version[1:]...)
		cmd.Env = append(append([]string{}, env...), l.Env...)
		out, err := cmd.CombinedOutput()
		cancel()
		if err != nil {
			continue
		}
		found = append(found, Installed{Language: l, Version: parseVersion(l, string(out))})
	}
	return found
}

var versionNumber = regexp.MustCompile(`\d+(\.\d+)+`)

func parseVersion(l *Language, out string) string {
	if l.versionPattern != nil {
		if m := l.versionPattern.FindStringSubmatch(out); m != nil {
			return m[1]
		}
	}
	line := strings.TrimSpace(strings.SplitN(strings.TrimSpace(out), "\n", 2)[0])
	// "Python 3.12.3", "rustc 1.80.0 (...)", "v24.1.0", "go1.26.2"
	if m := versionNumber.FindString(line); m != "" {
		return m
	}
	return line
}

// Find returns the language with this name or alias.
func Find(installed []Installed, name string) (Installed, bool) {
	name = strings.ToLower(name)
	for _, l := range installed {
		if l.Name == name {
			return l, true
		}
		for _, a := range l.Aliases {
			if a == name {
				return l, true
			}
		}
	}
	return Installed{}, false
}

var javaPublicClass = regexp.MustCompile(`(?m)^\s*public\s+(?:final\s+|abstract\s+)*class\s+([A-Za-z_$][A-Za-z0-9_$]*)`)

// Steps are the program's file name and the commands for it. Java's file and class are named after the public
// class, since javac insists on it, and its heap is capped at the memory limit.
func (l *Language) Steps(code string, memoryMB int) (source string, compile, run []string) {
	source, compile, run = l.Source, l.Compile, l.Run
	if (l.Name == "javascript" || l.Name == "typescript") && memoryMB > 0 {
		run = append([]string{run[0], fmt.Sprintf("--max-old-space-size=%d", memoryMB)}, run[1:]...)
	}
	if l.Name != "java" {
		return
	}
	class := "Main"
	if m := javaPublicClass.FindStringSubmatch(code); m != nil {
		class = m[1]
	}
	source = class + ".java"
	compile = replaceLast(l.Compile, "Main.java", source)
	run = replaceLast(l.Run, "Main", class)
	if memoryMB > 0 {
		run = append([]string{run[0], fmt.Sprintf("-Xmx%dm", memoryMB)}, run[1:]...)
	}
	return
}

func replaceLast(args []string, old, new string) []string {
	out := append([]string{}, args...)
	for i := len(out) - 1; i >= 0; i-- {
		if out[i] == old {
			out[i] = new
			break
		}
	}
	return out
}
