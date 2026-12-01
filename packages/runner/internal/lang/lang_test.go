package lang

import (
	"reflect"
	"testing"
)

func TestJavaIsNamedAfterItsPublicClass(t *testing.T) {
	java, _ := Find([]Installed{{Language: all[5]}}, "java")
	source, compile, run := java.Steps("import java.util.*;\npublic final class Solution {\n public static void main(String[] a) {}\n}", 256)
	if source != "Solution.java" || compile[len(compile)-1] != "Solution.java" || run[len(run)-1] != "Solution" || run[1] != "-Xmx256m" {
		t.Fatalf("%s %v %v", source, compile, run)
	}
	source, _, run = java.Steps("class Main { public static void main(String[] a) {} }", 0)
	if source != "Main.java" || run[len(run)-1] != "Main" {
		t.Fatalf("%s %v", source, run)
	}
	// The table itself is unchanged
	if all[5].Run[len(all[5].Run)-1] != "Main" {
		t.Fatal("Steps changed the shared table")
	}
}

func TestOtherLanguagesUseTheirTable(t *testing.T) {
	py := all[0]
	source, compile, run := py.Steps("print(1)", 256)
	if source != "main.py" || compile != nil || !reflect.DeepEqual(run, py.Run) {
		t.Fatal(source, compile, run)
	}
}

func TestFindByAlias(t *testing.T) {
	installed := []Installed{{Language: all[0]}, {Language: all[4]}}
	for name, want := range map[string]string{"py": "python", "C++": "cpp", "cpp": "cpp"} {
		if l, ok := Find(installed, name); !ok || l.Name != want {
			t.Errorf("Find(%q) = %v %v", name, l.Language, ok)
		}
	}
	if _, ok := Find(installed, "rust"); ok {
		t.Error("found a language that isn't installed")
	}
}

func TestParseVersion(t *testing.T) {
	cases := map[string]string{"Python 3.12.3\n": "3.12.3", "v24.1.0": "24.1.0", "go1.26.2": "1.26.2", "rustc 1.80.0 (abc 2024)": "1.80.0"}
	for out, want := range cases {
		if got := parseVersion(all[0], out); got != want {
			t.Errorf("parseVersion(%q) = %q", out, got)
		}
	}
	if got := parseVersion(all[5], `openjdk version "17.0.9" 2023-10-17`); got != "17.0.9" {
		t.Errorf("java: %q", got)
	}
}
