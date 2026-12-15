package workbuddydesktop

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
)

const SessionPrefix = "wb-desktop-"

type Turn struct {
	TaskID, RuntimeID, Resume, Cwd, Model, Prompt string
}
type receipt struct {
	Scope, Session, Request, Input string
}

func newID() (string, error) {
	v, err := uuid.NewV7()
	return strings.ReplaceAll(v.String(), "-", ""), err
}

var errMismatch = errors.New("WorkBuddy session, account or task does not match the local receipt. Start a new task")
var errUnknown = errors.New("WorkBuddy delivery unconfirmed. Check the original conversation before retrying")

func readReceipt(path string) (receipt, error) {
	data, err := os.ReadFile(path)
	var r receipt
	if err != nil {
		return r, err
	}
	if json.Unmarshal(data, &r) != nil || len(r.Session) != 32 || len(r.Request) != 32 {
		return r, errMismatch
	}
	return r, nil
}

// Persist before sending. A redelivered task may observe its original request,
// but must never invoke runPrompt again, even after an ambiguous disconnect.
func (c *Connection) prepare(ctx context.Context, t Turn) (command, bool, error) {
	if t.TaskID == "" || t.RuntimeID == "" || !filepath.IsAbs(t.Cwd) || t.Prompt == "" || utf8.RuneCountInString(t.Prompt) > 65536 {
		return command{}, false, errors.New("Invalid WorkBuddy task, directory or prompt (maximum 65536 characters)")
	}
	cwd, err := filepath.EvalSymlinks(t.Cwd)
	if err != nil {
		return command{}, false, errMismatch
	}
	if info, err := os.Stat(cwd); err != nil || !info.IsDir() {
		return command{}, false, errMismatch
	}
	scope := digest(c.User + "\x00" + c.Owner + "\x00" + t.RuntimeID + "\x00" + cwd)
	dir := filepath.Dir(bindingPath(c.dir))
	taskFile := filepath.Join(dir, "turn-"+digest(t.TaskID))
	input := digest(t.Model + "\x00" + t.Prompt)
	r, err := readReceipt(taskFile)
	cmd := command{Cwd: cwd}
	if err == nil {
		if r.Scope != scope || r.Input != input || t.Resume != "" && t.Resume != SessionPrefix+r.Session {
			return cmd, false, errMismatch
		}
		cmd.Session, cmd.Request = r.Session, r.Request
		return cmd, false, nil
	}
	if !os.IsNotExist(err) {
		return cmd, false, errMismatch
	}
	cmd.Request, err = newID()
	if err != nil {
		return cmd, false, err
	}
	if t.Resume == "" {
		cmd.Session, err = newID()
		if err != nil {
			return cmd, false, err
		}
		cmd.Op = "create"
		if _, err = c.invoke(ctx, cmd); err != nil {
			return cmd, false, err
		}
		if err = saveExclusive(filepath.Join(dir, "session-"+digest(cmd.Session)), receipt{Scope: scope, Session: cmd.Session, Request: cmd.Request}); err != nil {
			return cmd, false, err
		}
	} else {
		session, ok := strings.CutPrefix(t.Resume, SessionPrefix)
		prior, err := readReceipt(filepath.Join(dir, "session-"+digest(session)))
		if !ok || err != nil || prior.Scope != scope || prior.Session != session {
			return cmd, false, errMismatch
		}
		cmd.Session = session
	}
	if err = saveExclusive(taskFile, receipt{scope, cmd.Session, cmd.Request, input}); err != nil {
		return cmd, false, errMismatch
	}
	return cmd, true, nil
}

func (c *Connection) cancel(cmd command) error {
	ctx, stop := context.WithTimeout(context.Background(), 10*time.Second)
	defer stop()
	cmd.Op = "cancel"
	for {
		result, err := c.invoke(ctx, cmd)
		if err != nil {
			return err
		}
		switch result.State {
		case "completed", "error", "cancelled", "canceled":
			return nil
		}
		cmd.Op = "observe"
		select {
		case <-ctx.Done():
			return sdkError("cancel")
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func (c *Connection) Run(ctx context.Context, t Turn, emit func(session, delta string)) (string, string, error) {
	cmd, send, err := c.prepare(ctx, t)
	if err != nil {
		return "", "", err
	}
	session := SessionPrefix + cmd.Session
	if send {
		submit := cmd
		submit.Op, submit.Prompt, submit.Model = "submit", t.Prompt, t.Model
		if _, err = c.invoke(ctx, submit); err != nil && !errors.Is(err, errOffline) && ctx.Err() == nil {
			return "", "", err
		}
	}
	emit(session, "")
	cmd.Op = "observe"
	last := ""
	since := time.Now()
	for {
		result, err := c.invoke(ctx, cmd)
		if ctx.Err() != nil {
			if stopErr := c.cancel(cmd); stopErr != nil {
				return session, "", errors.Join(ctx.Err(), stopErr)
			}
			return session, "", ctx.Err()
		}
		if errors.Is(err, errOffline) {
			// A renderer may reload between polls. Reattach to the same verified
			// account, without starting a GUI or repeating the turn.
			if fresh, e := Open(ctx, c.dir); e == nil && fresh != nil && fresh.binding == c.binding {
				c.call = fresh.call
			}
		} else if err != nil {
			return session, "", err
		} else if result.State != "" && result.State != "pending" {
			since = time.Now()
			if len(result.Text) > len(last) && strings.HasPrefix(result.Text, last) {
				emit(session, result.Text[len(last):])
				last = result.Text
			}
			switch result.State {
			case "completed":
				if strings.TrimSpace(result.Text) == "" {
					return session, "", errors.New("WorkBuddy completed without a text reply")
				}
				return session, result.Text, nil
			case "cancelled", "canceled":
				return session, "", context.Canceled
			case "error", "failed":
				return session, "", errors.New("WorkBuddy task failed. Check the desktop conversation")
			}
		}
		if time.Since(since) > 40*time.Second {
			return session, "", errUnknown
		}
		select {
		case <-ctx.Done():
		case <-time.After(700 * time.Millisecond):
		}
	}
}
