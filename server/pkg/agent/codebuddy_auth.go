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
)

var errCodeBuddyProtocol = errors.New("CodeBuddy CLI did not return the expected control response")
var errCodeBuddyNoMethod = errors.New("CodeBuddy CLI has no browser sign-in method")

// The npm CLI defaults to Tencent's international sign-in site. MissionOS
// targets the China deployment, so browser sign-in must select that product
// environment explicitly; the CLI then uses copilot.tencent.com and redirects
// to the domestic CodeBuddy site.
const codeBuddyAuthEnvironment = "internal"

// The CLI includes private data even in initialization responses. Keep only
// presence bits for identity and credential fields. Never forward frames or
// stderr.
type codeBuddyPresent bool

func (present *codeBuddyPresent) UnmarshalJSON(raw []byte) error {
	var value string
	*present = json.Unmarshal(raw, &value) == nil && strings.TrimSpace(value) != ""
	return nil
}

type codeBuddyControlData struct {
	Models      []struct{ ID, Value, Name string }
	Current     string `json:"currentModelId"`
	Account     struct{ Token, UID, UserID codeBuddyPresent }
	AuthMethods []struct{ ID string }
	Success     bool
}

func (data codeBuddyControlData) hasAccount() bool {
	return bool(data.Account.UID || data.Account.UserID || data.Account.Token)
}

func codeBuddyScanner(r io.Reader) *bufio.Scanner {
	scanner := bufio.NewScanner(io.LimitReader(r, 4<<20))
	scanner.Buffer(make([]byte, 65536), 2<<20)
	return scanner
}

// CodeBuddy sign-in pages are served from the product configuration's official
// domains. Allow only those HTTPS origins; never forward another URL to the
// system browser.
var codeBuddyAuthHosts = map[string]struct{}{
	"copilot.tencent.com":                     {},
	"staging-copilot.tencent.com":             {},
	"www.codebuddy.ai":                        {},
	"staging-codebuddy.tencent.com":           {},
	"www.codebuddy.cn":                        {},
	"staging.codebuddy.cn":                    {},
	"www.workbuddy.cn":                        {},
	"staging.workbuddy.cn":                    {},
	"tencent.sso.copilot.tencent.com":         {},
	"tencent.sso.copilot-staging.tencent.com": {},
	"tencent.sso.codebuddy.cn":                {},
	"tencent.staging-sso.codebuddy.cn":        {},
}

var codeBuddyAuthHostSuffixes = []string{
	".sso.copilot.tencent.com",
	".sso.copilot-staging.tencent.com",
	".copilot.qq.com",
	".copilot-staging.qq.com",
	".sso.codebuddy.cn",
	".staging-sso.codebuddy.cn",
}

func allowedCodeBuddyAuthURL(link string) bool {
	u, err := url.Parse(link)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Port() != "" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return false
	}
	if _, ok := codeBuddyAuthHosts[host]; ok {
		return true
	}
	for _, suffix := range codeBuddyAuthHostSuffixes {
		if strings.HasSuffix(host, suffix) {
			return true
		}
	}
	return false
}

func readCodeBuddyResponse(scanner *bufio.Scanner, id string, open func(string) error) (codeBuddyControlData, error) {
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
				Data      codeBuddyControlData `json:"response"`
			}
		}
		if json.Unmarshal(scanner.Bytes(), &frame) != nil {
			continue
		}
		if id == "3" && frame.Type == "control_request" && frame.Request.Subtype == "auth_url_callback" {
			link := frame.Request.AuthState.AuthURL
			if open == nil || !allowedCodeBuddyAuthURL(link) || open(link) != nil {
				return codeBuddyControlData{}, errCodeBuddyProtocol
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
	return codeBuddyControlData{}, errCodeBuddyProtocol
}

func codeBuddyExchange(stdin io.Writer, stdout io.Reader, login bool, open func(string) error) (codeBuddyControlData, error) {
	scanner := codeBuddyScanner(stdout)
	request := func(id, subtype string, extra map[string]string) (codeBuddyControlData, error) {
		fields := map[string]string{"subtype": subtype}
		for key, value := range extra {
			fields[key] = value
		}
		if err := json.NewEncoder(stdin).Encode(struct {
			Type    string            `json:"type"`
			ID      string            `json:"request_id"`
			Request map[string]string `json:"request"`
		}{"control_request", id, fields}); err != nil {
			return codeBuddyControlData{}, errCodeBuddyProtocol
		}
		return readCodeBuddyResponse(scanner, id, open)
	}
	data, err := request("1", "initialize", nil)
	// Only an explicit sign-in may launch a browser.
	if err != nil || !login {
		return data, err
	}
	methods, err := request("2", "get_auth_methods", nil)
	if err != nil || len(methods.AuthMethods) != 1 || methods.AuthMethods[0].ID != "Tencent-Cloud.coding-copilot" {
		return codeBuddyControlData{}, errCodeBuddyNoMethod
	}
	// The CLI rejects its own advertised method id. Select the China product
	// environment so the authorization URL is the domestic CodeBuddy site.
	auth, err := request("3", "authenticate", map[string]string{"environment": codeBuddyAuthEnvironment})
	return codeBuddyControlData{Success: auth.Success}, err
}

// Initialization never sends a prompt, resumes a conversation or authorizes
// tools. It reuses the user's normal CodeBuddy CLI configuration so the state
// matches what local tasks use.
func runCodeBuddyControl(ctx context.Context, runtimeCmd Command, login bool) (codeBuddyControlData, error) {
	var empty codeBuddyControlData
	if runtimeCmd.Path == "" {
		runtimeCmd.Path = "codebuddy"
	}
	env := buildCodebuddyEnv(nil)
	env = append(env, "BROWSER="+disabledCodeBuddyBrowser)
	dir, err := os.MkdirTemp("", "missionos-codebuddy-probe-")
	if err != nil {
		return empty, err
	}
	defer os.RemoveAll(dir)
	// The Node-based CodeBuddy CLI can take noticeably longer to initialize
	// than the bundled WorkBuddy CLI on Windows.
	timeout := 30 * time.Second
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
	data, err := codeBuddyExchange(stdin, stdout, login, func(link string) error {
		return openCodeBuddyURL(runCtx, link, runtimeCmd)
	})
	if login && err == nil && data.Success {
		// Give the CLI a bounded chance to finish persisting the session on EOF
		// before terminating the process group and probing afresh.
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

// CodeBuddyCLIStatus reports credential presence, never the credential itself.
func CodeBuddyCLIStatus(ctx context.Context, cmd Command, login bool) (string, int) {
	data, err := runCodeBuddyControl(ctx, cmd, login)
	if err != nil {
		switch {
		case !login:
			return "cli_error", 0
		case errors.Is(err, context.DeadlineExceeded):
			return "cli_timeout", 0
		case errors.Is(err, errCodeBuddyNoMethod):
			return "cli_unsupported", 0
		default:
			return "cli_failed", 0
		}
	}
	if login {
		if !data.Success {
			return "cli_failed", 0
		}
		// A first process can still see a transient login immediately after a
		// browser sign-in. Require it to survive another restart.
		for range 2 {
			data, err = runCodeBuddyControl(ctx, cmd, false)
			if err != nil {
				return "cli_error", 0
			}
			if !data.Account.Token {
				return "cli_unsaved", 0
			}
		}
	}
	if data.Account.Token {
		return "cli_detected", len(codeBuddyModelIDs(data))
	}
	// A restored identity can outlive its credential across CLI restarts.
	if data.hasAccount() {
		return "cli_unsaved", 0
	}
	return "cli_login", 0
}

func codeBuddyModelIDs(data codeBuddyControlData) map[string]struct{} {
	ids := map[string]struct{}{}
	add := func(id string) {
		if id = strings.TrimSpace(id); id != "" {
			ids[id] = struct{}{}
		}
	}
	for _, model := range data.Models {
		id := model.ID
		if id == "" {
			id = model.Value
		}
		add(id)
	}
	add(data.Current)
	return ids
}
