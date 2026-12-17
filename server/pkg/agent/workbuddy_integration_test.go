//go:build agentintegration

package agent

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestWorkBuddyPersonalCLI(t *testing.T) {
	if os.Getenv("MULTICA_RUN_REAL_AGENT_SMOKE") != "1" {
		t.Skip("requires opt-in to real WorkBuddy CLI")
	}
	path := os.Getenv("MULTICA_WORKBUDDY_PATH")
	if path == "" {
		t.Fatal("MULTICA_WORKBUDDY_PATH is required")
	}
	// Use the same managed login for model discovery and execution when
	// testing Mission Desktop. Never switch to a bound desktop session.
	dir := os.Getenv("MULTICA_WORKBUDDY_SMOKE_PROFILE_DIR")
	if dir != "" {
		if _, err := os.Lstat(filepath.Join(dir, "workbuddy-desktop", "binding.json")); !os.IsNotExist(err) {
			t.Fatal("expected a CLI-only Mission profile")
		}
	}
	if !t.Run("catalog", func(t *testing.T) {
		catalog, err := ListModels(t.Context(), "workbuddy", Command{Path: path, WorkBuddyDesktopDir: dir})
		if err != nil || len(catalog.Models) == 0 {
			t.Fatalf("WorkBuddy catalog unavailable: %v", err)
		}
		for _, m := range catalog.Models {
			if dir != "" && m.Provider != "workbuddy-cli" {
				t.Fatal("expected an authenticated CLI catalog")
			}
		}
		t.Logf("models: %d", len(catalog.Models))
	}) {
		return
	}
	backend, err := ResolveBackend("workbuddy", Config{ExecutablePath: path, WorkBuddyDesktopDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"", "fast-model"} {
		t.Run("execute-"+id, func(t *testing.T) {
			session, err := backend.Execute(t.Context(), "Reply with exactly WB_OK. Do not use tools.", ExecOptions{
				Model: id, Cwd: t.TempDir(), Timeout: 45 * time.Second, MaxTurns: 1,
				McpConfig: []byte(`{"mcpServers":{}}`),
				ExtraArgs: []string{"--strict-mcp-config", "--no-session-persistence", "--tools", "", "--settings", `{"disableAllHooks":true}`},
			})
			if err != nil {
				t.Fatal(err)
			}
			for range session.Messages {
			}
			result := <-session.Result
			if result.Status != "completed" || strings.TrimSpace(result.Output) != "WB_OK" {
				if strings.Contains(result.Error, workbuddyLoginHint) {
					t.Fatalf("WorkBuddy model %q: CLI authentication required", id)
				}
				t.Fatalf("WorkBuddy model %q did not return expected response (status=%s)", id, result.Status)
			}
		})
	}
}
