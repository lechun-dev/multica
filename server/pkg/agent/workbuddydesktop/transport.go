package workbuddydesktop

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

var (
	errMissing     = errors.New("WorkBuddy AI is not installed in Applications")
	errUnsupported = errors.New("WorkBuddy signature or SDK not verified")
	errOrdinary    = errors.New("Quit WorkBuddy normally, then connect from Mission on this Mac")
	errOffline     = errors.New("WorkBuddy desktop unavailable. Reconnect from Mission on this Mac")
	errUnsafe      = errors.New("Cannot verify the local WorkBuddy process or window")
	errAccount     = errors.New("WorkBuddy account changed. Disconnect and reconnect locally")
	errLogin       = errors.New("Sign in to WorkBuddy on this Mac")
)

type process struct{ app, pid, port string }

func findProcess(app string, output string) (process, error) {
	p := process{app: app}
	for _, line := range strings.Split(output, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 || fields[0] != strconv.Itoa(os.Getuid()) {
			continue
		}
		cmd := strings.Join(fields[2:], " ")
		bin := app + "/Contents/MacOS/Electron"
		if cmd != bin && !strings.HasPrefix(cmd, bin+" ") {
			continue
		}
		args := strings.TrimPrefix(cmd, bin)
		if strings.Contains(args, "/app.asar/main/sidecar-entry.js") || strings.Contains(args, "/app.asar/main/daemon-app-server-entry.js") || strings.Contains(args, "/app.asar.unpacked/cli/bin/") || strings.Contains(args, " --type=") {
			continue
		}
		if p.pid != "" {
			return p, errUnsafe
		}
		p.pid = fields[1]
		for _, s := range strings.Fields(args) {
			if strings.HasPrefix(s, "--remote-debugging-address=") && s != "--remote-debugging-address=127.0.0.1" {
				return p, errUnsafe
			}
			if port, ok := strings.CutPrefix(s, "--remote-debugging-port="); ok {
				n, err := strconv.ParseUint(port, 10, 16)
				if err != nil || n < 1024 || p.port != "" {
					return p, errUnsafe
				}
				p.port = port
			}
		}
	}
	if p.pid == "" {
		return p, errOffline
	}
	if p.port == "" {
		return p, errOrdinary
	}
	return p, nil
}

func inspect(ctx context.Context, app string) (process, error) {
	out, err := exec.CommandContext(ctx, "/bin/ps", "-ww", "-axo", "uid=,pid=,command=").Output()
	if err != nil {
		return process{}, errUnsafe
	}
	return findProcess(app, string(out))
}

func (p process) verify(ctx context.Context) error {
	exe, err := exec.CommandContext(ctx, "/bin/ps", "-ww", "-p", p.pid, "-o", "comm=").Output()
	if err != nil {
		return errOffline
	}
	if strings.TrimSpace(string(exe)) != p.app+"/Contents/MacOS/Electron" {
		return errUnsafe
	}
	out, err := exec.CommandContext(ctx, "/usr/sbin/lsof", "-nP", "-a", "-p", p.pid, "-iTCP:"+p.port, "-sTCP:LISTEN", "-Fn").Output()
	if err != nil {
		return errOffline
	}
	found := false
	for _, line := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(line, "n") {
			if line != "n127.0.0.1:"+p.port {
				return errUnsafe
			}
			found = true
		}
	}
	if !found {
		return errOffline
	}
	return nil
}

func launch(ctx context.Context, app string) error {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return errOffline
	}
	port := strconv.Itoa(l.Addr().(*net.TCPAddr).Port)
	l.Close()
	cmd := exec.CommandContext(ctx, "/usr/bin/open", "-a", app, "--args", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port="+port)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + os.Getenv("HOME")}
	if cmd.Run() != nil {
		return errOffline
	}
	return nil
}

type page struct{ Type, URL, ID, WebSocketDebuggerURL string }

var pageID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)

func (p process) target(pages []page) (string, error) {
	var ws string
	for _, v := range pages {
		u, err := url.Parse(v.URL)
		if err != nil || v.Type != "page" || u.Scheme != "file" || u.Host != "" || u.User != nil || u.Path != p.app+"/Contents/Resources/app.asar/renderer/index.html" {
			continue
		}
		if ws != "" || !pageID.MatchString(v.ID) || v.WebSocketDebuggerURL != "ws://127.0.0.1:"+p.port+"/devtools/page/"+v.ID {
			return "", errUnsafe
		}
		ws = v.WebSocketDebuggerURL
	}
	if ws == "" {
		return "", errOffline
	}
	return ws, nil
}

func (p process) endpoint(ctx context.Context) (string, error) {
	if err := p.verify(ctx); err != nil {
		return "", err
	}
	client := http.Client{Transport: &http.Transport{DisableKeepAlives: true}, Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	req, err := http.NewRequestWithContext(ctx, "GET", "http://127.0.0.1:"+p.port+"/json/list", nil)
	if err != nil {
		return "", errUnsafe
	}
	res, err := client.Do(req)
	if err != nil {
		return "", errOffline
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 131073))
	var pages []page
	if err != nil || res.StatusCode != 200 || len(data) > 131072 || json.Unmarshal(data, &pages) != nil {
		return "", errUnsafe
	}
	return p.target(pages)
}

//go:embed bridge.js
var bridge string

type command struct {
	Op, Owner, Session, Request, Cwd, Model, Prompt string
}
type Model struct {
	ID, Name  string
	IsDefault bool
}
type reply struct {
	Owner, Failure, Text, State string
	Models                      []Model
}
type invoke func(context.Context, command) (reply, error)

func (p process) call(ctx context.Context, c command) (reply, error) {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	ws, err := p.endpoint(ctx)
	if err != nil {
		return reply{}, err
	}
	conn, _, err := (&websocket.Dialer{HandshakeTimeout: 3 * time.Second}).DialContext(ctx, ws, nil)
	if err != nil {
		return reply{}, errOffline
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	deadline, _ := ctx.Deadline()
	conn.SetReadDeadline(deadline)
	conn.SetWriteDeadline(deadline)
	conn.SetReadLimit(4 << 20)
	data, err := json.Marshal(c)
	if err != nil || len(data) > 512<<10 {
		return reply{}, errors.New("WorkBuddy request too large")
	}
	params := map[string]any{"expression": "(" + bridge + ")(" + string(data) + ")", "awaitPromise": true, "returnByValue": true, "timeout": 10000}
	if conn.WriteJSON(map[string]any{"id": 1, "method": "Runtime.evaluate", "params": params}) != nil {
		return reply{}, errOffline
	}
	for {
		var frame struct {
			ID     int
			Result struct {
				Result           struct{ Value *reply }
				ExceptionDetails json.RawMessage
			}
		}
		if conn.ReadJSON(&frame) != nil {
			return reply{}, errOffline
		}
		if frame.ID != 1 {
			continue
		}
		value := frame.Result.Result.Value
		if value == nil || frame.Result.ExceptionDetails != nil {
			return reply{}, errUnsupported
		}
		if value.Failure != "" {
			return reply{}, sdkError(value.Failure)
		}
		if !digestPattern.MatchString(value.Owner) || c.Owner != "" && c.Owner != value.Owner {
			return reply{}, errAccount
		}
		return *value, nil
	}
}

func sdkError(code string) error {
	switch code {
	case "login":
		return errLogin
	case "owner":
		return errAccount
	case "loading":
		return errOffline
	case "directory":
		return errors.New("WorkBuddy task directory mismatch")
	case "permission":
		return errors.New("WorkBuddy requires ask mode and default permissions")
	case "session":
		return errors.New("WorkBuddy local conversation unavailable")
	case "model":
		return errors.New("WorkBuddy model unavailable for this account")
	case "busy":
		return errors.New("WorkBuddy conversation busy")
	case "cancel":
		return errors.New("WorkBuddy cancellation could not be confirmed")
	default:
		return errUnsupported
	}
}
