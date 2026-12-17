package agent

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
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

func TestWorkBuddyCatalogCompatibility(t *testing.T) {
	for _, tc := range []struct {
		models string
		want   string
	}{
		{`[null, 5, {"id":true}, "hy4", {"id":"hy4"}, {"value":"new","name":"New","extra":{}}]`, "hy4,new"},
		{`{"unexpected":true}`, ""},
	} {
		frame := `{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":{"token":"private"},"models":` + tc.models + `}}}`
		data, err := workBuddyExchange(io.Discard, strings.NewReader(frame), false, nil)
		if err != nil || !data.Account.Token {
			t.Fatalf("catalog interfered with login status: %v", err)
		}
		models, err := workBuddyModels(data)
		var ids []string
		for _, model := range models {
			ids = append(ids, model.ID)
		}
		if strings.Join(ids, ",") != tc.want || (err != nil) != (tc.want == "") {
			t.Fatalf("unexpected catalog %v: %v", ids, err)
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
test "$CODEBUDDY_CONFIG_DIR" = "$HOME/.workbuddy-cli" || exit 4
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

func workBuddyTestProfile(t *testing.T) string {
	t.Helper()
	t.Setenv("MULTICA_WORKBUDDY_APP_ID", "Canary")
	profile := filepath.Join(t.TempDir(), "desktop-test")
	if err := os.Mkdir(profile, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(profile, ".desktop-user-id"), []byte("user"), 0600); err != nil {
		t.Fatal(err)
	}
	return profile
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
			cmd := Command{Path: path, WorkBuddyDesktopDir: workBuddyTestProfile(t)}
			if got := WorkBuddyCLIStatus(t.Context(), cmd, false); got.State != tc.want || got.CLIPath != path || (got.ModelCount == 1) != (got.State == "cli_detected") {
				t.Fatalf("status %+v", got)
			}
			_, data, err := authorizedWorkBuddyCLI(t.Context(), cmd)
			hint := workbuddyLoginHint
			if tc.want == "cli_unsaved" {
				hint = workbuddyCredentialHint
			}
			if tc.want == "cli_detected" {
				if err != nil || len(data.Models) != 1 {
					t.Fatalf("authorized catalog unavailable: %v", err)
				}
			} else if err == nil || err.Error() != hint || len(data.Models) != 0 {
				t.Fatal("an unauthenticated CLI must not provide a catalog or pass the task check")
			}
		})
	}
}

func TestWorkBuddyDefaultAuthorization(t *testing.T) {
	for _, methods := range []string{"null", "[]", `[{"id":"renamed"}]`, `[{"id":"first"},{"id":"second"}]`, `{"changed":true}`} {
		var requests strings.Builder
		frames := `{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"authMethods":` + methods + `}}}
{"type":"control_request","request":{"subtype":"auth_url_callback","authState":{"authUrl":"https://www.workbuddy.ai/login"}}}
{"type":"control_response","response":{"request_id":"2","subtype":"success","response":{"success":true}}}`
		opened := 0
		auth, err := workBuddyExchange(&requests, strings.NewReader(frames), true, func(link string) error {
			opened++
			return nil
		})
		const want = `{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}
{"type":"control_request","request_id":"2","request":{"subtype":"authenticate"}}
`
		if err != nil || !auth.Success || opened != 1 || requests.String() != want {
			t.Fatalf("default login with metadata %s: %v, browser opens %d, requests %s", methods, err, opened, requests.String())
		}
	}
}

// Re-execute the test binary so Windows and macOS exercise the same login and restart sequence.
func TestWorkBuddyCLIProcess(t *testing.T) {
	mode := os.Getenv("TEST_WORKBUDDY_MODE")
	if mode == "" {
		return
	}
	home := os.Getenv("HOME")
	if os.Getenv("CODEBUDDY_CONFIG_DIR") != filepath.Join(home, workbuddyCLIHome) || os.Getenv("BROWSER") != disabledWorkBuddyBrowser {
		t.Fatal("unexpected CLI environment")
	}
	input := bufio.NewScanner(os.Stdin)
	if !input.Scan() || input.Text() != `{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}` {
		t.Fatal("expected initialization")
	}
	saved := filepath.Join(home, "saved")
	expired := filepath.Join(home, "expired")
	if _, err := os.Stat(saved); err == nil {
		if mode == "transient" {
			if err := os.Rename(saved, expired); err != nil {
				t.Fatal(err)
			}
		}
		models := `[{"id":"new-model"}]`
		if mode == "empty" {
			models = "[]"
		}
		fmt.Printf(`{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":{"token":"saved-private"},"models":%s}}}`+"\n", models)
		return
	}
	account := "null"
	if _, err := os.Stat(expired); err == nil || mode == "renew" {
		account = `{"uid":"known"}`
	} else if mode == "stale" {
		account = `{"uid":"known","token":"expired"}`
	}
	fmt.Printf(`{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":%s}}}`+"\n", account)
	if !input.Scan() {
		return
	}
	if input.Text() != `{"type":"control_request","request_id":"2","request":{"subtype":"authenticate"}}` {
		t.Fatal("expected default authorization")
	}
	switch mode {
	case "timeout":
		time.Sleep(30 * time.Second)
		return
	case "failed":
		fmt.Println(`{"type":"control_response","response":{"request_id":"2","subtype":"error","error":"private"}}`)
		return
	case "browser":
		fmt.Println(`{"type":"control_request","request":{"subtype":"auth_url_callback","authState":{"authUrl":"https://invalid.example/login"}}}`)
		return
	}
	fmt.Println(`{"type":"control_request","request":{"subtype":"auth_result_callback","success":true,"userinfo":{"token":"private"}}}`)
	fmt.Println(`{"type":"control_response","response":{"request_id":"2","subtype":"success","response":{"success":true,"userinfo":{"token":"private"}}}}`)
	if mode != "unsaved" && !input.Scan() && input.Err() == nil {
		if err := os.WriteFile(saved, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestWorkBuddyCLILogin(t *testing.T) {
	path, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ mode, want string }{
		{"transient", "cli_unsaved"}, {"renew", "cli_detected"}, {"stale", "cli_detected"},
		{"persist", "cli_detected"}, {"unsaved", "cli_unsaved"}, {"failed", "cli_failed"},
		{"empty", "cli_models_missing"}, {"browser", "cli_browser_failed"}, {"timeout", "cli_timeout"},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			t.Setenv("TEST_WORKBUDDY_MODE", tc.mode)
			ctx := t.Context()
			if tc.mode == "timeout" {
				var cancel context.CancelFunc
				ctx, cancel = context.WithTimeout(ctx, 500*time.Millisecond)
				defer cancel()
			}
			cmd := Command{Prefix: []string{"-test.run=^TestWorkBuddyCLIProcess$", "--"}, WorkBuddyDesktopDir: workBuddyTestProfile(t), WorkBuddyCandidates: []string{filepath.Join(t.TempDir(), "missing"), path}}
			if got := WorkBuddyCLIStatus(ctx, cmd, true); got.State != tc.want || (tc.mode != "timeout" && got.CLIPath != path) {
				t.Fatalf("status %+v", got)
			}
			if tc.mode == "persist" {
				if got := WorkBuddyCLIStatus(ctx, cmd, false); got.State != "cli_detected" || got.ModelCount != 1 {
					t.Fatalf("restart: %+v", got)
				}
				models, err := discoverWorkBuddyModels(ctx, cmd)
				if err != nil || len(models) != 1 || models[0].ID != "new-model" {
					t.Fatalf("catalog: %+v, %v", models, err)
				}
			}
		})
	}
}

func TestWorkBuddyBrowserCallback(t *testing.T) {
	const callback = `{"type":"control_request","request":{"subtype":"auth_url_callback","authState":{"authUrl":"https://www.workbuddy.ai/login"}}}`
	_, err := workBuddyExchange(io.Discard, strings.NewReader(callback), false, func(string) error {
		t.Fatal("status check must never open a browser")
		return nil
	})
	if !errors.Is(err, errWorkBuddyBrowser) {
		t.Fatal("unexpected callback was not rejected")
	}
	_, err = readWorkBuddyResponse(workBuddyScanner(strings.NewReader(callback)), "2", func(string) error {
		return errors.New("private browser error")
	})
	if err != errWorkBuddyBrowser {
		t.Fatal("browser failure was not sanitized")
	}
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
		success := `{"type":"control_response","response":{"request_id":"2","subtype":"success","response":{"success":true}}}`
		calls := 0
		open := func(url string) error {
			calls++
			if url != tc.link {
				t.Fatal("bad link")
			}
			return nil
		}
		_, err := readWorkBuddyResponse(workBuddyScanner(strings.NewReader(line+success)), "2", open)
		if tc.allowed != (err == nil) || tc.allowed != (calls == 1) {
			t.Fatalf("callback %s: %v", tc.link, err)
		}
		if tc.allowed {
			calls = 0
			if _, err := readWorkBuddyResponse(workBuddyScanner(strings.NewReader(line+line+success)), "2", open); err == nil || calls != 1 {
				t.Fatal("duplicate page")
			}
		}
	}
}

func TestWorkBuddyManagedHome(t *testing.T) {
	t.Setenv("MULTICA_WORKBUDDY_APP_ID", "Canary")
	t.Setenv("CODEBUDDY_CONFIG_DIR", "unrelated")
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
	if get(env, "CODEBUDDY_CONFIG_DIR") != get(other, "CODEBUDDY_CONFIG_DIR") {
		t.Fatal("probe and task use different login directories")
	}
	if runtime.GOOS == "windows" {
		for key, expected := range map[string]string{
			"USERPROFILE": home, "APPDATA": filepath.Join(home, "AppData", "Roaming"),
			"LOCALAPPDATA": filepath.Join(home, "AppData", "Local"),
		} {
			if get(env, key) != expected || get(other, key) != expected {
				t.Fatalf("probe or task redirected %s", key)
			}
		}
	}
	if get(buildCodebuddyEnv(nil), "HOME") != os.Getenv("HOME") {
		t.Fatal("other runtime home changed")
	}
	models, err := readWorkBuddyModels(strings.NewReader(`{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":{"token":"fake"},"models":[{"value":"hy4","name":"Hy4"}]}}}`))
	if err != nil || len(models) != 1 || models[0].Provider != "workbuddy-cli" || models[0].ID != "hy4" {
		t.Fatal("missing authorized catalog")
	}
}

func TestWorkBuddyWindowsLaunch(t *testing.T) {
	host := filepath.Join(t.TempDir(), "WorkBuddy AI", "versions", "5.12.5", "WorkBuddyAI-app.exe")
	cmd := NewCommand(host, []string{"--verbose"})
	launch, env := windowsWorkBuddyLaunch(cmd, []string{
		"Node_Options=--require other.js", "NODE_PATH=other", "NODE_COMPILE_CACHE=other",
		"ELECTRON_NO_ASAR=1", "Electron_Run_As_Node=0", "USERPROFILE=local profile",
	})
	script := filepath.Join(filepath.Dir(host), "resources", "app.asar.unpacked", "cli", "bin", "codebuddy")
	if launch.Path != host || !slices.Equal(launch.Argv("-p"), []string{script, "--verbose", "-p"}) {
		t.Fatalf("unexpected launch: %q %q", launch.Path, launch.Argv("-p"))
	}
	if !slices.Equal(env, []string{"USERPROFILE=local profile", "ELECTRON_RUN_AS_NODE=1"}) {
		t.Fatalf("unexpected environment: %q", env)
	}
	cmd.Path = "workbuddy"
	unchanged, env := workBuddyLaunch(cmd, []string{"NODE_OPTIONS=test"})
	if !slices.Equal(unchanged.Prefix, cmd.Prefix) || !slices.Equal(env, []string{"NODE_OPTIONS=test"}) {
		t.Fatal("changed standalone CLI invocation")
	}
}

func TestWorkBuddyCompatibleCLI(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixtures")
	}
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	path := filepath.Join(dir, "custom build")
	writeTestExecutable(t, path, []byte(`#!/bin/sh
IFS= read -r line
case "$line" in
*initialize*) echo '{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"models":[{"id":"hy4"}],"account":{"token":"fixture"}}}}' ;;
*) echo '{"type":"result","subtype":"success","is_error":false,"session_id":"fixture","result":"WB_OK"}' ;;
esac
`))
	link := filepath.Join(dir, "workbuddy")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	profile := workBuddyTestProfile(t)
	pending := filepath.Join(dir, "pending")
	writeTestExecutable(t, pending, []byte(`#!/bin/sh
IFS= read -r line
echo '{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":null,"cliPath":"/invalid"}}}'
`))
	unauthorized := Command{WorkBuddyDesktopDir: profile, WorkBuddyCandidates: []string{pending, link}}
	if got := WorkBuddyCLIStatus(t.Context(), unauthorized, false); got.State != "cli_login" || got.CLIPath != pending {
		t.Fatalf("must not skip a signed-out installation: %+v", got)
	}
	if _, err := discoverWorkBuddyModels(t.Context(), unauthorized); err == nil || err.Error() != workbuddyLoginHint {
		t.Fatalf("unauthorized CLI returned a catalog or unexpected error: %v", err)
	}
	broken := filepath.Join(dir, "broken")
	writeTestExecutable(t, broken, []byte("#!/bin/sh\necho unexpected\n"))
	cmd := Command{Path: broken, WorkBuddyDesktopDir: profile, WorkBuddyCandidates: []string{broken, link}}
	if got := WorkBuddyCLIStatus(t.Context(), cmd, false); got.State != "cli_detected" || got.CLIPath != link {
		t.Fatalf("failed to select compatible CLI: %+v", got)
	}
	catalog, err := ListModels(t.Context(), "workbuddy", cmd)
	if err != nil || len(catalog.Models) != 1 || catalog.Models[0].ID != "hy4" {
		t.Fatalf("compatible linked CLI catalog: %v, %v", catalog, err)
	}
	backend, err := ResolveBackend("workbuddy", Config{ExecutablePath: cmd.Path, WorkBuddyDesktopDir: profile, WorkBuddyCandidates: cmd.WorkBuddyCandidates})
	if err != nil {
		t.Fatal(err)
	}
	session, err := backend.Execute(t.Context(), "fixture", ExecOptions{Cwd: dir, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	for range session.Messages {
	}
	if result := <-session.Result; result.Status != "completed" || result.Output != "WB_OK" {
		t.Fatalf("task did not use compatible CLI: %+v", result)
	}
}
