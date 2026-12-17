package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"strings"
	"syscall"
	"time"

	wb "github.com/multica-ai/multica/server/pkg/agent/workbuddydesktop"
)

var errWorkBuddyProtocol = errors.New("WorkBuddy CLI did not return the expected control response")
var errWorkBuddyBrowser = errors.New("could not open the WorkBuddy authorization page")

// The CLI includes private data even in catalog responses. Keep only
// presence bits for identity and credential fields. Never forward frames or stderr.
type workBuddyPresent bool

func (present *workBuddyPresent) UnmarshalJSON(raw []byte) error {
	var value string
	*present = json.Unmarshal(raw, &value) == nil && strings.TrimSpace(value) != ""
	return nil
}

type workBuddyModel struct{ ID, Value, Name string }
type workBuddyCatalog []workBuddyModel

// A malformed catalog must not hide a successful login or discard other models.
func (catalog *workBuddyCatalog) UnmarshalJSON(raw []byte) error {
	var entries []json.RawMessage
	*catalog = nil
	if json.Unmarshal(raw, &entries) != nil {
		return nil
	}
	for _, entry := range entries {
		var model workBuddyModel
		if json.Unmarshal(entry, &model) != nil && json.Unmarshal(entry, &model.ID) != nil {
			continue
		}
		*catalog = append(*catalog, model)
	}
	return nil
}

type workBuddyControlData struct {
	Models  workBuddyCatalog
	Current string `json:"currentModelId"`
	Account struct{ Token, UID, UserID workBuddyPresent }
	Success bool
}

func (data workBuddyControlData) hasAccount() bool {
	return bool(data.Account.UID || data.Account.UserID || data.Account.Token)
}

func workBuddyScanner(r io.Reader) *bufio.Scanner {
	scanner := bufio.NewScanner(io.LimitReader(r, 4<<20))
	scanner.Buffer(make([]byte, 65536), 2<<20)
	return scanner
}

func readWorkBuddyResponse(scanner *bufio.Scanner, id string, open func(string) error) (workBuddyControlData, error) {
	for scanner.Scan() {
		var frame struct {
			Type    string
			Request struct {
				Subtype   string
				AuthState struct{ AuthURL string }
			}
			Response struct {
				RequestID string `json:"request_id"`
				Subtype   string
				Data      workBuddyControlData `json:"response"`
			}
		}
		if json.Unmarshal(scanner.Bytes(), &frame) != nil {
			continue
		}
		if frame.Type == "control_request" && frame.Request.Subtype == "auth_url_callback" {
			u, err := url.Parse(frame.Request.AuthState.AuthURL)
			if err != nil || open == nil || u.Scheme != "https" || u.Host != "www.workbuddy.ai" || u.User != nil || open(u.String()) != nil {
				return workBuddyControlData{}, errWorkBuddyBrowser
			}
			open = nil
			continue
		}
		if frame.Type != "control_response" || frame.Response.RequestID != id {
			continue
		}
		if frame.Response.Subtype == "success" {
			return frame.Response.Data, nil
		}
		break
	}
	return workBuddyControlData{}, errWorkBuddyProtocol
}

func workBuddyExchange(stdin io.Writer, stdout io.Reader, login bool, open func(string) error) (workBuddyControlData, error) {
	scanner := workBuddyScanner(stdout)
	request := func(id, subtype string, browser func(string) error) (workBuddyControlData, error) {
		fields := map[string]string{"subtype": subtype}
		if err := json.NewEncoder(stdin).Encode(struct {
			Type    string            `json:"type"`
			ID      string            `json:"request_id"`
			Request map[string]string `json:"request"`
		}{"control_request", id, fields}); err != nil {
			return workBuddyControlData{}, errWorkBuddyProtocol
		}
		return readWorkBuddyResponse(scanner, id, browser)
	}
	data, err := request("1", "initialize", nil)
	// Only an explicit sign-in may launch a browser. A remembered account
	// can have missing or expired credentials and must support renewal.
	if err != nil || !login {
		return data, err
	}
	// The CLI owns the default provider. Its optional list of sign-in methods
	// is neither a capability check nor an argument to default authorization.
	auth, err := request("2", "authenticate", open)
	return workBuddyControlData{Success: auth.Success}, err
}

const workBuddyProbeTimeout = 18 * time.Second

// Initialization never sends a prompt, resumes a conversation or authorizes tools.
func runWorkBuddyControl(ctx context.Context, runtimeCmd Command, login bool) (workBuddyControlData, error) {
	var empty workBuddyControlData
	if runtimeCmd.Path == "" {
		runtimeCmd.Path = "workbuddy"
	}
	env, err := buildWorkBuddyEnv(runtimeCmd.WorkBuddyDesktopDir, nil)
	if err != nil {
		return empty, err
	}
	// Handle the callback once, after validating the HTTPS origin.
	runtimeCmd, env = workBuddyLaunch(runtimeCmd, env)
	env = append(env, "BROWSER="+disabledWorkBuddyBrowser)
	dir, err := os.MkdirTemp("", "missionos-workbuddy-probe-")
	if err != nil {
		return empty, err
	}
	defer os.RemoveAll(dir)
	timeout := workBuddyProbeTimeout
	if login {
		timeout = 5 * time.Minute
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := runtimeCmd.exec(runCtx, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
		"--strict-mcp-config", "--mcp-config", `{"mcpServers":{}}`, "--no-session-persistence", "--tools", "", "--settings", `{"disableAllHooks":true}`)
	hideAgentWindow(cmd)
	cmd.Env = env
	cmd.Dir = dir
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return empty, err
	}
	defer stdin.Close()
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return empty, err
	}
	defer stdout.Close()
	if err := startOwnedProcessTree(cmd, runtimeCmd.logger); err != nil {
		return empty, err
	}
	defer func() {
		signalProcessGroup(cmd, syscall.SIGKILL)
		_ = cmd.Wait()
		releaseProcessGroup(cmd)
	}()
	stop := context.AfterFunc(runCtx, func() { _ = stdout.Close() })
	defer stop()
	data, err := workBuddyExchange(stdin, stdout, login, func(link string) error {
		return openWorkBuddyURL(runCtx, link, runtimeCmd)
	})
	if login && err == nil && data.Success {
		// Give the CLI a bounded chance to finish persisting the session
		// on EOF before terminating the process group and probing afresh.
		_ = stdin.Close()
		drain := time.AfterFunc(3*time.Second, func() { _ = stdout.Close() })
		_, _ = io.Copy(io.Discard, stdout)
		drain.Stop()
	}
	if runCtx.Err() != nil {
		return empty, runCtx.Err()
	}
	return data, err
}

// Select by initialization only. A successful response without a credential
// still identifies the right CLI. Never retry a login or task on another binary.
func probeWorkBuddyCLI(ctx context.Context, cmd Command) (Command, workBuddyControlData, error) {
	paths := cmd.WorkBuddyCandidates
	if len(paths) == 0 {
		paths = []string{cmd.Path}
	}
	ctx, cancel := context.WithTimeout(ctx, workBuddyProbeTimeout)
	defer cancel()
	deadline, _ := ctx.Deadline()
	var err error
	for i, path := range paths {
		if ctx.Err() != nil {
			return cmd, workBuddyControlData{}, ctx.Err()
		}
		cmd.Path = path
		probe, stop := context.WithTimeout(ctx, time.Until(deadline)/time.Duration(len(paths)-i))
		var data workBuddyControlData
		data, err = runWorkBuddyControl(probe, cmd, false)
		stop()
		if err == nil {
			return cmd, data, nil
		}
	}
	return cmd, workBuddyControlData{}, err
}

// WorkBuddyCLIStatus reports the local executable and credential presence,
// never a path from the CLI response or the credential itself.
func WorkBuddyCLIStatus(ctx context.Context, cmd Command, login bool) wb.Status {
	cmd, data, err := probeWorkBuddyCLI(ctx, cmd)
	if err != nil {
		if login && errors.Is(err, context.DeadlineExceeded) {
			return wb.Status{State: "cli_timeout"}
		}
		return wb.Status{State: "cli_error"}
	}
	status := wb.Status{CLIPath: cmd.Path}
	if login {
		auth, err := runWorkBuddyControl(ctx, cmd, true)
		switch {
		case errors.Is(err, context.DeadlineExceeded):
			status.State = "cli_timeout"
			return status
		case errors.Is(err, errWorkBuddyBrowser):
			status.State = "cli_browser_failed"
			return status
		case err != nil || !auth.Success:
			status.State = "cli_failed"
			return status
		}
		// A first process can still see a transient login immediately after
		// OAuth. Require it to survive another restart before reporting it.
		for range 2 {
			data, err = runWorkBuddyControl(ctx, cmd, false)
			if err != nil {
				status.State = "cli_error"
				return status
			}
			if !data.Account.Token {
				status.State = "cli_unsaved"
				return status
			}
		}
	}
	if data.Account.Token {
		models, err := workBuddyModels(data)
		if err != nil {
			status.State = "cli_models_missing"
		} else {
			status.State, status.ModelCount = "cli_detected", len(models)
		}
	} else if data.hasAccount() {
		status.State = "cli_unsaved"
	} else {
		status.State = "cli_login"
	}
	return status
}

// A public catalog or a remembered user ID alone cannot authorize a task.
func authorizedWorkBuddyCLI(ctx context.Context, cmd Command) (Command, workBuddyControlData, error) {
	cmd, data, err := probeWorkBuddyCLI(ctx, cmd)
	if err != nil {
		return cmd, workBuddyControlData{}, err
	}
	if cmd.WorkBuddyDesktopDir != "" && !data.Account.Token {
		if data.hasAccount() {
			return cmd, workBuddyControlData{}, errors.New(workbuddyCredentialHint)
		}
		return cmd, workBuddyControlData{}, errors.New(workbuddyLoginHint)
	}
	return cmd, data, nil
}

func discoverWorkBuddyModels(ctx context.Context, runtimeCmd Command) ([]Model, error) {
	_, data, err := authorizedWorkBuddyCLI(ctx, runtimeCmd)
	if err != nil {
		return nil, err
	}
	return workBuddyModels(data)
}

func workBuddyModels(data workBuddyControlData) ([]Model, error) {
	provider := "workbuddy"
	if data.Account.Token {
		provider = "workbuddy-cli"
	}
	seen := map[string]bool{}
	var models []Model
	add := func(id, label string) {
		if strings.TrimSpace(id) == "" || seen[id] {
			return
		}
		seen[id] = true
		if label == "" {
			label = id
		}
		models = append(models, Model{ID: id, Label: label, Provider: provider, Default: id == data.Current})
	}
	for _, m := range data.Models {
		id := m.ID
		if id == "" {
			id = m.Value
		}
		add(id, m.Name)
	}
	add(data.Current, "")
	if len(models) > 0 {
		return models, nil
	}
	return nil, errors.New("WorkBuddy CLI did not return a model catalog during initialization")
}
