package agent

import (
	"bytes"
	"context"
	"io"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func readCodeBuddyModels(r io.Reader) (codeBuddyControlData, error) {
	return readCodeBuddyResponse(codeBuddyScanner(r), "1", nil)
}

func TestReadCodeBuddyModels(t *testing.T) {
	frames := `starting
{"type":"control_response","response":{"request_id":"2","subtype":"success","response":{"currentModelId":"other"}}}
{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":{"token":"private"},"currentModelId":"fast-model","models":[{"value":"fast-model","name":"Fast"},{"id":"fast-model"},{"id":"deep-model","name":"Deep"},{"id":" "}]}}}`
	data, err := readCodeBuddyModels(strings.NewReader(frames))
	if err != nil || data.Current != "fast-model" || len(codeBuddyModelIDs(data)) != 2 || !bool(data.Account.Token) {
		t.Fatalf("unexpected models: %+v, %v", data, err)
	}
	if empty, err := readCodeBuddyModels(strings.NewReader(`{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"models":[]}}}`)); err != nil || len(codeBuddyModelIDs(empty)) != 0 {
		t.Fatalf("unexpected empty catalog: %+v, %v", empty, err)
	}
	for _, frame := range []string{
		`{"type":"control_response","response":{"request_id":"1","subtype":"error","error":"private"}}`,
		`{"type":"assistant","message":"private"}`,
		strings.Repeat("private", 320000),
	} {
		if data, err := readCodeBuddyModels(strings.NewReader(frame)); err == nil || data.Models != nil || strings.Contains(err.Error(), "private") {
			t.Fatalf("expected sanitized failure, got %v, %v", data, err)
		}
	}
}

func TestCodeBuddyStatusControl(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell-script fixture is POSIX-only")
	}
	t.Setenv("HOME", t.TempDir())
	path := filepath.Join(t.TempDir(), "codebuddy")
	writeTestExecutable(t, path, []byte(`#!/bin/sh
test "$CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS" = 1 || exit 4
test "$BROWSER" = /usr/bin/false || exit 5
IFS= read -r line
test "$line" = '{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}' || exit 6
echo '{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"currentModelId":"balanced-model","models":[{"id":"balanced-model"}]}}}'
`))
	ctx := t.Context()
	if got, count := CodeBuddyCLIStatus(ctx, Command{Path: path}, false); got != "cli_login" || count != 0 {
		t.Fatalf("unexpected status: %q %d", got, count)
	}
	hung := filepath.Join(t.TempDir(), "codebuddy")
	writeTestExecutable(t, hung, []byte("#!/bin/sh\ntest \"$BROWSER\" = /usr/bin/false || exit 5\nIFS= read -r line\nsleep 30\n"))
	short, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if got, _ := CodeBuddyCLIStatus(short, Command{Path: hung}, false); got != "cli_error" {
		t.Fatalf("expected cli_error on status timeout, got %q", got)
	}
}

func TestCodeBuddyCLIStatus(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixtures")
	}
	t.Setenv("HOME", t.TempDir())
	for _, tc := range []struct{ name, account, want string }{
		{"catalog only", "null", "cli_login"},
		{"empty", `{"token":"  "}`, "cli_login"},
		{"bad type", `{"token":true,"uid":false}`, "cli_login"},
		{"restored account without credential", `{"uid":"private","token":null}`, "cli_unsaved"},
		{"alternate account ID", `{"userId":"private"}`, "cli_unsaved"},
		{"credential", `{"uid":"private","token":"private"}`, "cli_detected"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "codebuddy")
			writeTestExecutable(t, path, []byte(`#!/bin/sh
test "$BROWSER" = /usr/bin/false || exit 3
IFS= read -r line
test "$line" = '{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}' || exit 4
echo '{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"models":[{"id":"hy4"}],"account":`+tc.account+`}}}'
`))
			if got, count := CodeBuddyCLIStatus(t.Context(), Command{Path: path}, false); got != tc.want || (count == 1) != (got == "cli_detected") {
				t.Fatalf("status %q count %d", got, count)
			}
		})
	}
}

func TestCodeBuddyCLILogin(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixtures")
	}
	for _, tc := range []struct{ mode, want string }{
		{"transient", "cli_unsaved"}, {"renew", "cli_detected"}, {"stale", "cli_detected"},
		{"persist", "cli_detected"}, {"unsaved", "cli_unsaved"}, {"failed", "cli_failed"}, {"unsupported", "cli_unsupported"}, {"foreign", "cli_unsupported"}, {"timeout", "cli_timeout"},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			t.Setenv("FAKE_CODEBUDDY_MODE", tc.mode)
			path := filepath.Join(t.TempDir(), "codebuddy")
			writeTestExecutable(t, path, []byte(`#!/bin/sh
set -eu
IFS= read -r line
test "$line" = '{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}'
if test -f "$HOME/saved"; then
  if test "$FAKE_CODEBUDDY_MODE" = transient; then mv "$HOME/saved" "$HOME/expired"; fi
  echo '{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":{"token":"saved-private"}}}}'
  exit
fi
if test -f "$HOME/expired"; then
  echo '{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":{"uid":"private"},"models":[{"id":"hy4"}]}}}'
  exit
fi
case "$FAKE_CODEBUDDY_MODE" in
 renew) account='{"uid":"known"}';;
 stale) account='{"uid":"known","token":"expired"}';;
 *) account=null;;
esac
printf '{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":%s}}}\n' "$account"
IFS= read -r line
test "$line" = '{"type":"control_request","request_id":"2","request":{"subtype":"get_auth_methods"}}'
if test "$FAKE_CODEBUDDY_MODE" = foreign; then
  echo '{"type":"control_response","response":{"request_id":"2","subtype":"success","response":{"authMethods":[{"id":"other"}]}}}'
  exit
fi
if test "$FAKE_CODEBUDDY_MODE" = unsupported; then
  echo '{"type":"control_response","response":{"request_id":"2","subtype":"success","response":{"authMethods":[]}}}'
  exit
fi
echo '{"type":"control_response","response":{"request_id":"2","subtype":"success","response":{"authMethods":[{"id":"Tencent-Cloud.coding-copilot"}]}}}'
IFS= read -r line
case "$line" in
 *methodId*) echo '{"type":"control_response","response":{"request_id":"3","subtype":"error","error":"invalid_method"}}'; exit;;
esac
test "$line" = '{"type":"control_request","request_id":"3","request":{"environment":"internal","subtype":"authenticate"}}'
test "$BROWSER" = /usr/bin/false
case "$FAKE_CODEBUDDY_MODE" in
 timeout) sleep 30;;
 failed) echo '{"type":"control_response","response":{"request_id":"3","subtype":"error","error":"private"}}'; exit;;
esac
echo '{"type":"control_response","response":{"request_id":"3","subtype":"success","response":{"success":true,"userinfo":{"token":"private"}}}}'
if test "$FAKE_CODEBUDDY_MODE" != unsaved; then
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
			if got, _ := CodeBuddyCLIStatus(ctx, Command{Path: path}, true); got != tc.want {
				t.Fatalf("status %q", got)
			}
		})
	}
}

func TestCodeBuddyExchangeSelectsChinaEnvironment(t *testing.T) {
	frames := strings.Join([]string{
		`{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{}}}`,
		`{"type":"control_response","response":{"request_id":"2","subtype":"success","response":{"authMethods":[{"id":"Tencent-Cloud.coding-copilot"}]}}}`,
		`{"type":"control_response","response":{"request_id":"3","subtype":"success","response":{"success":true}}}`,
	}, "\n") + "\n"
	var requests bytes.Buffer
	data, err := codeBuddyExchange(&requests, strings.NewReader(frames), true, nil)
	if err != nil || !data.Success {
		t.Fatalf("unexpected exchange result: %+v, %v", data, err)
	}
	lines := strings.Split(strings.TrimSpace(requests.String()), "\n")
	const authRequest = `{"type":"control_request","request_id":"3","request":{"environment":"internal","subtype":"authenticate"}}`
	if len(lines) != 3 || lines[2] != authRequest {
		t.Fatalf("unexpected login requests: %q", requests.String())
	}
}

func TestCodeBuddyAuthCallback(t *testing.T) {
	for _, tc := range []struct {
		link    string
		allowed bool
	}{
		{"https://www.codebuddy.ai/login", true},
		{"https://copilot.tencent.com/login", true},
		{"https://tenant.sso.copilot.tencent.com/login", true},
		{"https://www.codebuddy.ai.example.com/login", false},
		{"https://other@www.codebuddy.ai/login", false},
		{"http://www.codebuddy.ai/login", false},
		{"https://www.codebuddy.ai:8443/login", false},
		{"https://example.com/login", false},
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
		// A callback alone is not enough; have readCodeBuddyResponse observe it
		// while processing the explicit authenticate request id.
		_, err := readCodeBuddyResponse(codeBuddyScanner(strings.NewReader(line+success)), "3", open)
		if tc.allowed != (err == nil) || tc.allowed != (calls == 1) {
			t.Fatalf("callback %s: %v", tc.link, err)
		}
		if tc.allowed {
			calls = 0
			if _, err := readCodeBuddyResponse(codeBuddyScanner(strings.NewReader(line+line+success)), "3", open); err == nil || calls != 1 {
				t.Fatal("duplicate page")
			}
		}
	}
}

func TestCodeBuddyExchangeDoesNotOpenBrowserForStatus(t *testing.T) {
	for _, tc := range []struct{ name, want string }{
		{"missing method", "cli_unsupported"},
		{"foreign method", "cli_unsupported"},
		{"failed sign-in", "cli_failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			frames := `{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":null}}}
{"type":"control_response","response":{"request_id":"2","subtype":"success","response":{"authMethods":` +
				map[string]string{"missing method": `[]`, "foreign method": `[{"id":"other"}]`, "failed sign-in": `[{"id":"Tencent-Cloud.coding-copilot"}]`}[tc.name] + `}}}
` + map[string]string{"missing method": "", "foreign method": "", "failed sign-in": `{"type":"control_response","response":{"request_id":"3","subtype":"error","error":"private"}}`}[tc.name]
			opened := false
			_, err := codeBuddyExchange(io.Discard, strings.NewReader(frames), true, func(string) error {
				opened = true
				return nil
			})
			if err == nil || opened || strings.Contains(err.Error(), "private") {
				t.Fatalf("unexpected exchange result: opened=%v err=%v", opened, err)
			}
		})
	}
}
