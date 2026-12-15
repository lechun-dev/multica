//go:build agentintegration

package agent

import (
	"context"
	"os"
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
	t.Run("catalog", func(t *testing.T) {
		catalog, err := ListModels(context.Background(), "workbuddy", Command{Path: path})
		if err != nil || len(catalog.Models) == 0 {
			t.Fatalf("WorkBuddy catalog unavailable: %v", err)
		}
		for _, m := range catalog.Models {
			t.Logf("model %q default=%t", m.ID, m.Default)
		}
	})
	backend, err := ResolveBackend("workbuddy", Config{ExecutablePath: path})
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"", "fast-model"} {
		t.Run("execute-"+id, func(t *testing.T) {
			session, err := backend.Execute(context.Background(), "Reply with exactly WB_OK. Do not use tools.", ExecOptions{Model: id, Cwd: t.TempDir(), Timeout: 45 * time.Second})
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
