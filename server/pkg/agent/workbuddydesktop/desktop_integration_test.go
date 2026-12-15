//go:build agentintegration && darwin

package workbuddydesktop

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func liveConnection(t *testing.T) *Connection {
	t.Helper()
	if os.Getenv("MULTICA_RUN_REAL_AGENT_SMOKE") != "1" {
		t.Skip("requires explicit consent to launch WorkBuddy")
	}
	dir := filepath.Join(t.TempDir(), "desktop-smoke")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".desktop-user-id"), []byte("test"), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	status := Manage(ctx, dir, "connect")
	if status.State != "ready" {
		t.Fatalf("connection: %s", status.State)
	}
	conn, err := Open(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	return conn
}

func TestDesktopCatalogLive(t *testing.T) {
	c := liveConnection(t)
	models, err := c.Models(t.Context())
	if err != nil || len(models) == 0 {
		t.Fatalf("desktop catalog: %v", err)
	}
	t.Logf("desktop models: %d", len(models))
}

func TestDesktopTwoTurnsLive(t *testing.T) {
	c := liveConnection(t)
	models, err := c.Models(t.Context())
	if err != nil || len(models) == 0 {
		t.Fatalf("desktop catalog: %v", err)
	}
	model := models[0].ID
	for _, m := range models {
		if m.IsDefault {
			model = m.ID
			break
		}
	}
	cwd := t.TempDir()
	session := ""
	for i, prompt := range []string{"Do not use tools. Remember the word ORCHID. Respond only WB_OK.", "Do not use tools. Reply only with the word I asked you to remember."} {
		ctx, cancel := context.WithTimeout(t.Context(), 75*time.Second)
		defer cancel()
		turn := Turn{TaskID: []string{"one", "two"}[i], RuntimeID: "smoke", Resume: session, Cwd: cwd, Prompt: prompt}
		if i == 1 {
			turn.Model = model
		}
		sid, out, err := c.Run(ctx, turn, func(string, string) {})
		if err != nil {
			t.Fatalf("turn %d: %v", i+1, err)
		}
		if out != []string{"WB_OK", "ORCHID"}[i] || sid == "" || i == 1 && sid != session {
			t.Fatalf("turn %d: unexpected response or session", i+1)
		}
		session = sid
		t.Logf("turn %d completed, text matched", i+1)
	}
}
