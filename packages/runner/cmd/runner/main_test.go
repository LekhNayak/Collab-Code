package main

import "testing"

func TestServerURL(t *testing.T) {
	cases := map[string]string{
		"https://api.example.com":           "wss://api.example.com/_/runners",
		"https://api.example.com/":          "wss://api.example.com/_/runners",
		"http://localhost:3001":             "ws://localhost:3001/_/runners",
		"wss://x.ngrok-free.app/_/runners":  "wss://x.ngrok-free.app/_/runners",
		"http://host.docker.internal:3001/": "ws://host.docker.internal:3001/_/runners",
	}
	for in, want := range cases {
		if got, err := serverURL(in); err != nil || got != want {
			t.Errorf("serverURL(%q) = %q, %v", in, got, err)
		}
	}
	for _, bad := range []string{"", "api.example.com", "ftp://x"} {
		if _, err := serverURL(bad); err == nil {
			t.Errorf("serverURL(%q) accepted", bad)
		}
	}
}
