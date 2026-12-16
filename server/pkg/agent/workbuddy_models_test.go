package agent

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func readWorkBuddyModels(r io.Reader) ([]Model, error) {
	data, err := readWorkBuddyResponse(workBuddyScanner(r), "1", nil)
	if err != nil {
		return nil, err
	}
	return workBuddyModels(data)
}

func TestReadWorkBuddyModels(t *testing.T) {
	frames := `starting
{"type":"control_response","response":{"request_id":"2","subtype":"success","response":{"currentModelId":"other"}}}
{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":{"email":"private"},"currentModelId":"fast-model","models":[{"value":"fast-model","name":"Fast"},{"id":"fast-model"},{"id":"deep-model","name":"Deep"},{"id":" "}]}}}`
	models, err := readWorkBuddyModels(strings.NewReader(frames))
	if err != nil || len(models) != 2 || models[0].ID != "fast-model" || !models[0].Default ||
		models[0].Label != "Fast" || models[0].Provider != "workbuddy" || models[1].ID != "deep-model" || models[1].Default {
		t.Fatalf("unexpected models: %+v, %v", models, err)
	}
	for _, frame := range []string{
		`{"type":"control_response","response":{"request_id":"1","subtype":"error","error":"private"}}`,
		`{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"models":[]}}}`,
		`{"type":"assistant","message":"private"}`,
		strings.Repeat("private", 320000),
	} {
		if models, err := readWorkBuddyModels(strings.NewReader(frame)); err == nil || models != nil || strings.Contains(err.Error(), "private") {
			t.Fatalf("expected sanitized failure, got %v, %v", models, err)
		}
	}
}

func TestWorkBuddyModelDiscovery(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell-script fixture is POSIX-only")
	}
	t.Setenv("CODEBUDDY_AUTH_TOKEN", "not-for-workbuddy")
	path := filepath.Join(t.TempDir(), "workbuddy")
	writeTestExecutable(t, path, []byte(`#!/bin/sh
test -z "$CODEBUDDY_AUTH_TOKEN" || exit 1
test "$CODEBUDDY_FORCE_LITE_WB_BUNDLE" = 1 || exit 2
IFS= read -r line
test "$line" = '{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}' || exit 3
echo '{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"currentModelId":"balanced-model"}}}'
`))
	catalog, err := ListModels(context.Background(), "workbuddy", Command{Path: path})
	if err != nil || catalog.Fallback || len(catalog.Models) != 1 || !catalog.Models[0].Default || catalog.Models[0].ID != "balanced-model" {
		t.Fatalf("unexpected catalog: %+v, %v", catalog, err)
	}
	hung := filepath.Join(t.TempDir(), "workbuddy")
	writeTestExecutable(t, hung, []byte("#!/bin/sh\nIFS= read -r line\nsleep 30\n"))
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if _, err := discoverWorkBuddyModels(ctx, Command{Path: hung}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected discovery timeout, got %v", err)
	}
}

func TestWorkBuddyCLIStatus(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixtures")
	}
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CODEBUDDY_AUTH_TOKEN", "do-not-inherit")
	for _, tc := range []struct{ name, account, want string }{
		{"catalog only", "null", "cli_login"},
		{"empty", `{"token":"  "}`, "cli_login"},
		{"bad type", `{"token":true,"uid":false}`, "cli_login"},
		{"restored account without credential", `{"uid":"private","token":null}`, "cli_unsaved"},
		{"alternate account ID", `{"userId":"private"}`, "cli_unsaved"},
		{"credential", `{"uid":"private","token":"private"}`, "cli_detected"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "workbuddy")
			writeTestExecutable(t, path, []byte(`#!/bin/sh
test -z "$CODEBUDDY_AUTH_TOKEN" || exit 1
test "$CODEBUDDY_CONFIG_DIR" = "$HOME/.workbuddy-cli" || exit 2
IFS= read -r line
test "$line" = '{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}' || exit 3
echo '{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"models":[{"id":"hy4"}],"account":`+tc.account+`}}}'
`))
			if got, count := WorkBuddyCLIStatus(t.Context(), Command{Path: path}, false); got != tc.want || (count == 1) != (got == "cli_detected") {
				t.Fatalf("status %q", got)
			}
		})
	}
}

func TestWorkBuddyCLILogin(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixtures")
	}
	for _, tc := range []struct{ mode, want string }{
		{"persist", "cli_detected"}, {"unsaved", "cli_unsaved"}, {"failed", "cli_failed"}, {"unsupported", "cli_unsupported"}, {"foreign", "cli_unsupported"}, {"timeout", "cli_timeout"},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			t.Setenv("FAKE_MODE", tc.mode)
			path := filepath.Join(t.TempDir(), "workbuddy")
			writeTestExecutable(t, path, []byte(`#!/bin/sh
set -eu
IFS= read -r line
test "$line" = '{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}'
if test -f "$HOME/saved"; then
 echo '{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":{"token":"saved-private"}}}}'
 exit
fi
echo '{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":{"uid":"private"}}}}'
IFS= read -r line
test "$line" = '{"type":"control_request","request_id":"2","request":{"subtype":"get_auth_methods"}}'
if test "$FAKE_MODE" = foreign; then
 echo '{"type":"control_response","response":{"request_id":"2","subtype":"success","response":{"authMethods":[{"id":"other"}]}}}'
 exit
fi
if test "$FAKE_MODE" = unsupported; then
 echo '{"type":"control_response","response":{"request_id":"2","subtype":"success","response":{"authMethods":[]}}}'
 exit
fi
echo '{"type":"control_response","response":{"request_id":"2","subtype":"success","response":{"authMethods":[{"id":"workbuddy-desktop-ai"}]}}}'
IFS= read -r line
case "$line" in
 *methodId*) echo '{"type":"control_response","response":{"request_id":"3","subtype":"error","error":"invalid_method"}}'; exit;;
esac
test "$line" = '{"type":"control_request","request_id":"3","request":{"subtype":"authenticate"}}'
test "$BROWSER" = /usr/bin/false
case "$FAKE_MODE" in
 timeout) sleep 30;;
 failed) echo '{"type":"control_response","response":{"request_id":"3","subtype":"error","error":"private"}}'; exit;;
esac
echo '{"type":"control_request","request":{"subtype":"auth_result_callback","success":true,"userinfo":{"token":"private"}}}'
echo '{"type":"control_response","response":{"request_id":"3","subtype":"success","response":{"success":true,"userinfo":{"token":"private"}}}}'
if test "$FAKE_MODE" = persist; then
 # Save only after stdin reaches EOF, just before the CLI exits.
 if IFS= read -r line; then exit 1; fi
 touch "$HOME/saved"
fi
`))
			ctx := t.Context()
			if tc.mode == "timeout" {
				var cancel context.CancelFunc
				ctx, cancel = context.WithTimeout(ctx, 200*time.Millisecond)
				defer cancel()
			}
			if got, _ := WorkBuddyCLIStatus(ctx, Command{Path: path}, true); got != tc.want {
				t.Fatalf("status %q", got)
			}
		})
	}
}

func TestWorkBuddyBrowserCallback(t *testing.T) {
	for _, tc := range []struct {
		link    string
		allowed bool
	}{
		{"https://www.workbuddy.ai/login", true},
		{"https://www.workbuddy.ai.example.com/login", false},
		{"https://other@www.workbuddy.ai/login", false},
		{"http://www.workbuddy.ai/login", false},
		{"https://copilot.tencent.com/login", false},
	} {
		line := `{"type":"control_request","request":{"subtype":"auth_url_callback","authState":{"authUrl":"` + tc.link + `"}}}` + "\n"
		success := `{"type":"control_response","response":{"request_id":"3","subtype":"success","response":{"success":true}}}`
		calls := 0
		open := func(url string) error {
			calls++
			if url != tc.link {
				t.Fatal("bad link")
			}
			return nil
		}
		_, err := readWorkBuddyResponse(workBuddyScanner(strings.NewReader(line+success)), "3", open)
		if tc.allowed != (err == nil) || tc.allowed != (calls == 1) {
			t.Fatalf("callback %s: %v", tc.link, err)
		}
		if tc.allowed {
			calls = 0
			if _, err := readWorkBuddyResponse(workBuddyScanner(strings.NewReader(line+line+success)), "3", open); err == nil || calls != 1 {
				t.Fatal("duplicate page")
			}
		}
	}
}

func TestWorkBuddyManagedHome(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("macOS profile")
	}
	t.Setenv("MULTICA_WORKBUDDY_APP_ID", "Canary")
	t.Setenv("SSH_AUTH_SOCK", "inherited")
	t.Setenv("HOME", t.TempDir())
	profile := filepath.Join(t.TempDir(), "desktop-test")
	if err := os.Mkdir(profile, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(profile, ".desktop-user-id"), []byte("one"), 0600); err != nil {
		t.Fatal(err)
	}
	env, err := buildWorkBuddyEnv(profile, nil)
	if err != nil {
		t.Fatal(err)
	}
	get := func(env []string, key string) string {
		var values []string
		for _, entry := range env {
			if value, ok := strings.CutPrefix(entry, key+"="); ok {
				values = append(values, value)
			}
		}
		if len(values) != 1 {
			t.Fatalf("expected exactly one %s", key)
		}
		return values[0]
	}
	home := get(env, "HOME")
	if get(env, "SSH_AUTH_SOCK") != "inherited" {
		t.Fatal("lost inherited SSH agent")
	}
	other, err := buildWorkBuddyEnv(profile, map[string]string{"HOME": "wrong", "CODEBUDDY_CONFIG_DIR": "wrong", "CODEBUDDY_API_KEY": "wrong", "SSH_AUTH_SOCK": "test", "MULTICA_TASK_ID": "id"})
	if err != nil || home == os.Getenv("HOME") || get(other, "HOME") != home || get(other, "CODEBUDDY_CONFIG_DIR") != filepath.Join(home, ".workbuddy-cli") || get(other, "SSH_AUTH_SOCK") != "test" || get(other, "MULTICA_TASK_ID") != "id" || strings.Contains(strings.Join(other, "\n"), "CODEBUDDY_API_KEY=wrong") {
		t.Fatal("unexpected task environment")
	}
	if get(buildCodebuddyEnv(nil), "HOME") != os.Getenv("HOME") {
		t.Fatal("other runtime home changed")
	}
	models, err := readWorkBuddyModels(strings.NewReader(`{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":{"token":"fake"},"models":[{"value":"hy4","name":"Hy4"}]}}}`))
	if err != nil || len(models) != 1 || models[0].Provider != "workbuddy-cli" || models[0].ID != "hy4" {
		t.Fatal("missing authorized catalog")
	}
}
