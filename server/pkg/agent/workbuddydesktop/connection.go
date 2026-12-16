package workbuddydesktop

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var digestPattern = regexp.MustCompile("^[0-9a-f]{64}$")

func digest(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(s))) }

type binding struct{ User, Owner string }
type Connection struct {
	dir string
	binding
	call invoke
}

func user(dir string) (string, error) {
	id, err := os.ReadFile(filepath.Join(dir, ".desktop-user-id"))
	if err != nil || len(id) > 256 || strings.TrimSpace(string(id)) == "" {
		return "", errAccount
	}
	return digest(dir + "\x00" + strings.TrimSpace(string(id))), nil
}

// CLIHome scopes both the CLI config and its OS-specific shared auth store.
// A config directory alone does not move the latter out of the desktop home.
func CLIHome(dir string) (string, error) {
	app := os.Getenv("MULTICA_WORKBUDDY_APP_ID")
	if app == "" || !filepath.IsAbs(dir) || !strings.HasPrefix(filepath.Base(dir), "desktop-") {
		return "", errAccount
	}
	owner, err := user(dir)
	if err != nil {
		return "", err
	}
	for _, part := range []string{"workbuddy-cli", digest(app + "\x00" + owner)} {
		dir = filepath.Join(dir, part)
		if err := os.Mkdir(dir, 0700); err != nil && !os.IsExist(err) {
			return "", err
		}
		info, err := os.Lstat(dir)
		if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 {
			return "", errAccount
		}
	}
	return dir, nil
}

func bindingPath(dir string) string { return filepath.Join(dir, "workbuddy-desktop", "binding.json") }

func load(dir string) (binding, error) {
	data, err := os.ReadFile(bindingPath(dir))
	if os.IsNotExist(err) {
		return binding{}, nil
	}
	var b binding
	if err != nil || json.Unmarshal(data, &b) != nil || !digestPattern.MatchString(b.Owner) {
		return binding{}, errAccount
	}
	current, err := user(dir)
	if err != nil || current != b.User {
		return binding{}, errAccount
	}
	return b, nil
}

func saveExclusive(path string, value any) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".pending-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(value)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Link(f.Name(), path)
}

// Open never launches WorkBuddy. A missing opt-in leaves CLI routing intact.
// A broken or mismatched binding must never silently fall back to another account.
func Open(ctx context.Context, dir string) (*Connection, error) {
	if dir == "" {
		return nil, nil
	}
	b, err := load(dir)
	if err != nil || b.Owner == "" {
		return nil, err
	}
	return attach(ctx, dir, b, false)
}

func attach(ctx context.Context, dir string, b binding, start bool) (*Connection, error) {
	app, err := installation(ctx)
	if err != nil {
		return nil, err
	}
	p, err := inspect(ctx, app)
	if start && errors.Is(err, errOffline) {
		if err = launch(ctx, app); err != nil {
			return nil, err
		}
	}
	for {
		p, err = inspect(ctx, app)
		if err == nil {
			var status reply
			status, err = p.call(ctx, command{Op: "status", Owner: b.Owner})
			if err == nil {
				b.Owner = status.Owner
				return &Connection{dir, b, p.call}, nil
			}
		}
		if !start || !errors.Is(err, errOffline) {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, errOffline
		case <-time.After(500 * time.Millisecond):
		}
	}
}

type Status struct {
	State      string `json:"state"`
	Enabled    bool   `json:"enabled"`
	ModelCount int    `json:"modelCount,omitempty"`
}

func Manage(ctx context.Context, dir, action string) Status {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if !filepath.IsAbs(dir) || !strings.HasPrefix(filepath.Base(dir), "desktop-") {
		return Status{State: "error"}
	}
	if action == "disconnect" {
		if err := os.Remove(bindingPath(dir)); err != nil && !os.IsNotExist(err) {
			return Status{State: "error", Enabled: true}
		}
		return Status{State: "cli"}
	}
	if action != "status" && action != "connect" && action != "cli-login" {
		return Status{State: "error"}
	}
	b, err := load(dir)
	enabled := b.Owner != "" || err != nil
	if err != nil {
		return Status{State: "account", Enabled: true}
	}
	if action == "cli-login" {
		if enabled {
			return Status{State: "error", Enabled: true}
		}
		if _, err := user(dir); err != nil {
			return Status{State: "profile"}
		}
		return Status{State: "cli"}
	}
	if !enabled && action == "status" {
		return Status{State: "cli"}
	}
	b.User, err = user(dir)
	if err != nil {
		return Status{State: "profile", Enabled: enabled}
	}
	conn, err := attach(ctx, dir, b, action == "connect")
	if err != nil {
		state := map[error]string{errMissing: "missing", errUnsupported: "unsupported", errOrdinary: "ordinary", errOffline: "offline", errUnsafe: "unsafe", errAccount: "account", errLogin: "login"}[err]
		if state == "" {
			state = "error"
		}
		return Status{State: state, Enabled: enabled}
	}
	if !enabled {
		current, err := user(dir)
		if err != nil || current != b.User || os.MkdirAll(filepath.Dir(bindingPath(dir)), 0700) != nil || saveExclusive(bindingPath(dir), conn.binding) != nil {
			return Status{State: "error"}
		}
	}
	return Status{State: "ready", Enabled: true}
}

func (c *Connection) invoke(ctx context.Context, cmd command) (reply, error) {
	b, err := load(c.dir)
	if err != nil || b != c.binding {
		return reply{}, errAccount
	}
	cmd.Owner = b.Owner
	v, err := c.call(ctx, cmd)
	if err != nil {
		return reply{}, err
	}
	if b, err = load(c.dir); err != nil || b != c.binding || v.Owner != b.Owner {
		return reply{}, errAccount
	}
	return v, nil
}

func (c *Connection) Models(ctx context.Context) ([]Model, error) {
	result, err := c.invoke(ctx, command{Op: "models"})
	return result.Models, err
}
