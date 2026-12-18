package daemon

import (
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/agent"
)

func TestCodeBuddyFirstDesktopRuntime(t *testing.T) {
	fx := newBatchFixture(t)
	d := fx.daemon
	d.cfg.LaunchedBy, d.cfg.Profile = "desktop", "desktop-test"
	d.cfg.Agents = map[string]AgentEntry{}
	fx.setWorkspaces(WorkspaceInfo{ID: "ws-1", Name: "one"})
	probe := stubAgentProbe(t, nil)
	ctx := context.Background()
	for i := 0; i < 2; i++ {
		if err := d.syncWorkspacesFromAPI(ctx, false); err != nil {
			t.Fatal(err)
		}
	}
	if len(d.allRuntimeIDs()) != 0 {
		t.Fatal("unexpected placeholder runtime")
	}
	probe(map[string]AgentEntry{"codebuddy": {Path: fakeExecutable(t, "codebuddy")}})
	var backoff time.Duration
	var retry time.Time
	d.convergeAgentRuntimes(ctx, &backoff, &retry, time.Now(), true)
	if got := registeredProviders(t, d, "ws-1"); len(got) != 1 || got[0] != "codebuddy" {
		t.Fatalf("providers = %v", got)
	}
}

func TestCodeBuddyInstallWithOnlyRetiredWorkBuddyPresent(t *testing.T) {
	fx := newBatchFixture(t)
	fx.omitUnboundWorkBuddy = true
	d := fx.daemon
	d.cfg.LaunchedBy, d.cfg.Profile = "desktop", "desktop-test"
	d.cfg.Agents = map[string]AgentEntry{"workbuddy": {Path: fakeExecutable(t, "workbuddy")}}
	fx.setWorkspaces(WorkspaceInfo{ID: "ws-1", Name: "one"})
	probe := stubAgentProbe(t, d.cfg.Agents)
	ctx := context.Background()
	if err := d.syncWorkspacesFromAPI(ctx, false); err != nil {
		t.Fatal(err)
	}
	if len(d.allRuntimeIDs()) != 0 || len(d.providersMissingRuntimes()) != 0 {
		t.Fatal("retired CLI should not create a runtime or trigger discovery retries")
	}
	probe(map[string]AgentEntry{"codebuddy": {Path: fakeExecutable(t, "codebuddy")}})
	var backoff time.Duration
	var retry time.Time
	d.convergeAgentRuntimes(ctx, &backoff, &retry, time.Now(), true)
	if got := registeredProviders(t, d, "ws-1"); len(got) != 1 || got[0] != "codebuddy" {
		t.Fatalf("providers = %v", got)
	}
}

func TestCodeBuddyDiscoveryRequiresDesktopProfile(t *testing.T) {
	d := &Daemon{agentDiscoveryKick: make(chan struct{}, 1)}
	d.cfg.LaunchedBy, d.cfg.Profile = "desktop", "desktop-test"
	for _, tc := range []struct {
		method, profile, origin string
		want                    int
	}{
		{"GET", "desktop-test", "", 405}, {"POST", "wrong", "", 403}, {"POST", "desktop-test", "https://example.com", 403}, {"POST", "desktop-test", "", 202},
	} {
		req := httptest.NewRequest(tc.method, "/runtimes/discover", nil)
		req.Header.Set("X-Mission-Profile", tc.profile)
		req.Header.Set("Origin", tc.origin)
		w := httptest.NewRecorder()
		d.runtimeDiscoveryHandler()(w, req)
		if w.Code != tc.want || (len(d.agentDiscoveryKick) > 0) != (tc.want == 202) {
			t.Fatalf("unexpected result %v: %d", tc, w.Code)
		}
	}
}

func TestCodeBuddyNativePathOutsidePATH(t *testing.T) {
	home := t.TempDir()
	for _, k := range []string{"HOME", "USERPROFILE", "PATH", "APPDATA", "LOCALAPPDATA"} {
		t.Setenv(k, home)
	}
	t.Setenv("MULTICA_CODEBUDDY_PATH", "")
	file := filepath.Join(home, ".local", "bin", "codebuddy")
	if runtime.GOOS == "windows" {
		file += ".exe"
	}
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("fake"), 0755); err != nil {
		t.Fatal(err)
	}
	if got, ok := CodeBuddyCLI(); !ok || got != file || !IsNativeCodeBuddy(got) {
		t.Fatalf("resolved %q", got)
	}
	if runtime.GOOS == "windows" {
		local := filepath.Join(home, "华为 Local")
		t.Setenv("LOCALAPPDATA", local)
		exe := filepath.Join(local, "codebuddy", "bin", "codebuddy.exe")
		if err := os.MkdirAll(filepath.Dir(exe), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(exe, []byte("fake"), 0755); err != nil {
			t.Fatal(err)
		}
		if got, ok := CodeBuddyCLI(); !ok || got != exe || !IsNativeCodeBuddy(got) {
			t.Fatalf("expected native install without a PATH refresh, got %q", got)
		}
		t.Setenv("MULTICA_CODEBUDDY_PATH", file)
		if got, ok := CodeBuddyCLI(); !ok || got != file || IsNativeCodeBuddy(got) {
			t.Fatalf("lost explicit override: %q", got)
		}
	}
	t.Setenv("MULTICA_CODEBUDDY_PATH", filepath.Join(home, "custom"))
	if _, found := installedCodeBuddy("codebuddy"); found {
		t.Fatal("overrode custom path")
	}
}

func TestCodeBuddyWindowsNativeLocations(t *testing.T) {
	home := filepath.Join(t.TempDir(), "华为 User")
	for _, local := range []string{"", "relative", filepath.Join(home, "Redirected")} {
		t.Setenv("LOCALAPPDATA", local)
		base := filepath.Join(home, "AppData", "Local")
		if filepath.IsAbs(local) {
			base = local
		}
		got := nativeCodeBuddyPaths(home, true)
		if len(got) != 2 || got[0] != filepath.Join(base, "codebuddy", "bin", "codebuddy.exe") ||
			got[1] != filepath.Join(home, ".local", "bin", "codebuddy.exe") {
			t.Fatalf("unexpected candidates %v", got)
		}
	}
}

func TestCodeBuddyLocalModelListRejectsFallback(t *testing.T) {
	fx := newModelListFixture(t)
	d := fx.daemon
	d.cfg.LaunchedBy = "desktop"
	d.cfg.Agents = map[string]AgentEntry{"codebuddy": {Path: fakeExecutable(t, "codebuddy")}}
	listModels = func(context.Context, string, agent.Command) (agent.Catalog, error) {
		return agent.Catalog{Fallback: true, Models: []agent.Model{{ID: "static"}}}, nil
	}
	d.handleModelList(context.Background(), Runtime{ID: "cb", Provider: "codebuddy"}, "req")
	_, _, _, report := fx.snapshot()
	if report["status"] != "failed" {
		t.Fatalf("unexpected report %v", report)
	}
}
