package workbuddydesktop

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func fixture(t *testing.T, handler func(command) (reply, error)) (*Connection, Turn) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "desktop-test")
	if err := os.MkdirAll(filepath.Dir(bindingPath(dir)), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".desktop-user-id"), []byte("user"), 0600); err != nil {
		t.Fatal(err)
	}
	u, err := user(dir)
	if err != nil {
		t.Fatal(err)
	}
	b := binding{u, digest("owner")}
	if err = saveExclusive(bindingPath(dir), b); err != nil {
		t.Fatal(err)
	}
	c := &Connection{dir, b, func(ctx context.Context, cmd command) (reply, error) {
		if cmd.Owner != b.Owner {
			t.Fatal("missing owner guard")
		}
		res, err := handler(cmd)
		res.Owner = b.Owner
		return res, err
	}}
	return c, Turn{TaskID: "1", RuntimeID: "runtime", Cwd: t.TempDir(), Prompt: "test-only prompt"}
}
func ignore(string, string) {}

func TestDeliveryAndResume(t *testing.T) {
	sends, creates := 0, 0
	request := ""
	c, turn := fixture(t, func(cmd command) (reply, error) {
		switch cmd.Op {
		case "create":
			creates++
		case "submit":
			sends++
			request = cmd.Request
			return reply{}, errOffline
		case "observe":
			if cmd.Request != request || cmd.Prompt != "" {
				t.Fatal("observed a different request")
			}
			return reply{State: "completed", Text: "ok"}, nil
		}
		return reply{}, nil
	})
	for i := 0; i < 2; i++ {
		id, text, err := c.Run(t.Context(), turn, ignore)
		if err != nil || text != "ok" || !strings.HasPrefix(id, SessionPrefix) {
			t.Fatal(text, err)
		}
		turn.Resume = id
	}
	if sends != 1 || creates != 1 {
		t.Fatal("replayed a prompt")
	}
	data, err := os.ReadFile(filepath.Join(filepath.Dir(bindingPath(c.dir)), "turn-"+digest(turn.TaskID)))
	if err != nil || bytes.Contains(data, []byte(turn.Prompt)) {
		t.Fatal("receipt missing or exposed a prompt")
	}
	turn.TaskID = "2"
	if _, _, err := c.Run(t.Context(), turn, ignore); err != nil || sends != 2 || creates != 1 {
		t.Fatal("resume failed", err)
	}
	turn.TaskID = "3"
	turn.Cwd = t.TempDir()
	if _, _, err := c.Run(t.Context(), turn, ignore); !errors.Is(err, errMismatch) || sends != 2 {
		t.Fatal("resumed in a different directory")
	}
	turn.Resume = "cli-session"
	if _, _, err := c.Run(t.Context(), turn, ignore); !errors.Is(err, errMismatch) {
		t.Fatal("resumed a CLI conversation")
	}
}

func TestRevokedOrChangedBinding(t *testing.T) {
	c, turn := fixture(t, func(command) (reply, error) { t.Fatal("unexpected SDK access"); return reply{}, nil })
	if err := os.WriteFile(filepath.Join(c.dir, ".desktop-user-id"), []byte("another"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := c.Run(t.Context(), turn, ignore); !errors.Is(err, errAccount) {
		t.Fatal(err)
	}
	if _, err := Open(t.Context(), c.dir); !errors.Is(err, errAccount) {
		t.Fatal(err)
	}
	if Manage(t.Context(), c.dir, "disconnect").State != "cli" {
		t.Fatal("disconnect failed")
	}
	if _, err := c.Models(t.Context()); !errors.Is(err, errAccount) {
		t.Fatal(err)
	}
	if next, err := Open(t.Context(), c.dir); next != nil || err != nil {
		t.Fatal("CLI not restored")
	}
}

func TestCancelAndTerminal(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	cancelled := false
	c, turn := fixture(t, func(cmd command) (reply, error) {
		switch cmd.Op {
		case "submit":
			cancel()
		case "cancel":
			cancelled = true
			return reply{State: "cancelled"}, nil
		}
		return reply{}, nil
	})
	if _, _, err := c.Run(ctx, turn, ignore); !errors.Is(err, context.Canceled) || !cancelled {
		t.Fatal("cancel failed", err)
	}
	for _, state := range []string{"error", "completed", "canceled"} {
		c, turn = fixture(t, func(command) (reply, error) { return reply{State: state}, nil })
		if _, _, err := c.Run(t.Context(), turn, ignore); err == nil {
			t.Fatal("treated empty or failed reply as success")
		}
	}
}

func TestLocalTarget(t *testing.T) {
	app := "/Applications/WorkBuddy AI.app"
	bin := fmt.Sprintf("%d 456 %s/Contents/MacOS/Electron", os.Getuid(), app)
	if _, err := findProcess(app, bin); !errors.Is(err, errOrdinary) {
		t.Fatal(err)
	}
	line := bin + " --remote-debugging-port=56789"
	p, err := findProcess(app, line+"\n"+bin+" "+app+"/Contents/Resources/app.asar/main/sidecar-entry.js")
	if err != nil || p.port != "56789" {
		t.Fatal(err)
	}
	if _, err = findProcess(app, line+"\n"+line); !errors.Is(err, errUnsafe) {
		t.Fatal("ambiguous process")
	}
	v := page{"page", "file:///Applications/WorkBuddy%20AI.app/Contents/Resources/app.asar/renderer/index.html?x", "abc", "ws://127.0.0.1:56789/devtools/page/abc"}
	if _, err = p.target([]page{v}); err != nil {
		t.Fatal(err)
	}
	if _, err = p.target([]page{v, v}); err == nil {
		t.Fatal("ambiguous target")
	}
	v.WebSocketDebuggerURL = "ws://other/devtools/page/abc"
	if _, err = p.target([]page{v}); err == nil {
		t.Fatal("foreign socket")
	}
}

func TestSDKPin(t *testing.T) {
	index := `{"files":{"renderer":{"files":{"assets":{"files":{"sdk":{"size":3,"offset":"0"}}}}}}}`
	h := uint32((len(index) + 11) &^ 3)
	var buf bytes.Buffer
	if err := binary.Write(&buf, binary.LittleEndian, [4]uint32{4, h, h - 4, uint32(len(index))}); err != nil {
		t.Fatal(err)
	}
	buf.WriteString(index)
	buf.Write(make([]byte, 8+int(h)-buf.Len()))
	buf.WriteString("sdk")
	pin := map[string]string{"sdk": digest("sdk")}
	if !verifyArchive(bytes.NewReader(buf.Bytes()), int64(buf.Len()), pin) {
		t.Fatal("valid fixture rejected")
	}
	buf.Bytes()[buf.Len()-1] ^= 1
	if verifyArchive(bytes.NewReader(buf.Bytes()), int64(buf.Len()), pin) {
		t.Fatal("tampered fixture accepted")
	}
}

func TestWorkBuddyCLILoginRequiresUnboundProfile(t *testing.T) {
	c, _ := fixture(t, nil)
	check := func(want string, enabled bool) {
		t.Helper()
		if got := Manage(t.Context(), c.dir, "cli-login"); got.State != want || got.Enabled != enabled {
			t.Fatalf("unexpected status %+v", got)
		}
	}
	check("error", true)
	if got := Manage(t.Context(), c.dir, "disconnect"); got.State != "cli" {
		t.Fatal(got)
	}
	check("cli", false)
	if err := os.Remove(filepath.Join(c.dir, ".desktop-user-id")); err != nil {
		t.Fatal(err)
	}
	check("profile", false)
}

func TestWorkBuddyCLIHome(t *testing.T) {
	c, _ := fixture(t, nil)
	t.Setenv("MULTICA_WORKBUDDY_APP_ID", "MissionOS Canary")
	first, err := CLIHome(c.dir)
	if err != nil {
		t.Fatal(err)
	}
	if info, err := os.Lstat(first); err != nil || !info.IsDir() || (runtime.GOOS != "windows" && info.Mode().Perm() != 0700) {
		t.Fatal("expected a private persistent home")
	}
	if next, err := CLIHome(c.dir); err != nil || next != first {
		t.Fatal("home changed on restart")
	}
	t.Setenv("MULTICA_WORKBUDDY_APP_ID", "MissionOS Preview")
	if other, err := CLIHome(c.dir); err != nil || other == first {
		t.Fatal("release channels share a home")
	}
	t.Setenv("MULTICA_WORKBUDDY_APP_ID", "MissionOS Canary")
	if err := os.WriteFile(filepath.Join(c.dir, ".desktop-user-id"), []byte("second"), 0600); err != nil {
		t.Fatal(err)
	}
	if other, err := CLIHome(c.dir); err != nil || other == first {
		t.Fatal("users share a home")
	}
	if err := os.Remove(filepath.Join(c.dir, ".desktop-user-id")); err != nil {
		t.Fatal(err)
	}
	if _, err := CLIHome(c.dir); err == nil {
		t.Fatal("missing identity must fail closed")
	}
}

func TestWorkBuddyCLIRejectsSymlink(t *testing.T) {
	c, _ := fixture(t, nil)
	t.Setenv("MULTICA_WORKBUDDY_APP_ID", "test")
	if err := os.Symlink(t.TempDir(), filepath.Join(c.dir, "workbuddy-cli")); err != nil {
		t.Skip(err)
	}
	if _, err := CLIHome(c.dir); err == nil {
		t.Fatal("followed symlink")
	}
}
