package agent

import (
	"context"
	"errors"
	"strings"
	"time"

	wb "github.com/multica-ai/multica/server/pkg/agent/workbuddydesktop"
)

func desktopCatalog(ctx context.Context, dir string) (Catalog, bool, error) {
	c, err := wb.Open(ctx, dir)
	if c == nil {
		return Catalog{}, false, err
	}
	models, err := c.Models(ctx)
	if err != nil {
		return Catalog{}, true, err
	}
	catalog := Catalog{Models: make([]Model, 0, len(models))}
	for _, m := range models {
		catalog.Models = append(catalog.Models, Model{ID: m.ID, Label: m.Name, Provider: "workbuddy-desktop", Default: m.IsDefault})
	}
	return catalog, true, nil
}

func (b *codebuddyBackend) workBuddyDesktop(ctx context.Context, prompt string, opts ExecOptions) (*Session, error) {
	c, err := wb.Open(ctx, b.cfg.WorkBuddyDesktopDir)
	if err != nil {
		return nil, err
	}
	if c == nil {
		if strings.HasPrefix(opts.ResumeSessionID, wb.SessionPrefix) {
			return nil, errors.New("Reconnect WorkBuddy Desktop to resume this conversation")
		}
		return nil, nil
	}
	if hasManagedMcpConfig(opts.McpConfig) || len(opts.CustomArgs)+len(opts.ExtraArgs) > 0 || opts.MaxTurns > 0 || opts.ThinkingLevel != "" || opts.SystemPrompt != "" {
		return nil, errors.New("WorkBuddy Desktop cannot apply managed MCP, CLI flags, turn limits, effort or a system prompt. Use the CLI for this task")
	}
	msgs := make(chan Message, 64)
	results := make(chan Result, 1)
	runCtx, cancel := runContext(ctx, opts.Timeout)
	go func() {
		defer cancel()
		defer close(results)
		start := time.Now()
		turn := wb.Turn{TaskID: b.cfg.TaskID, RuntimeID: b.cfg.RuntimeID, Resume: opts.ResumeSessionID, Cwd: opts.Cwd, Prompt: prompt, Model: opts.Model}
		id, out, runErr := c.Run(runCtx, turn, func(session, delta string) {
			if delta == "" {
				trySend(msgs, Message{Type: MessageStatus, Status: "running", SessionID: session})
				return
			}
			trySend(msgs, Message{Type: MessageText, Content: delta})
		})
		res := Result{SessionID: id, Output: out, Status: "completed", DurationMs: time.Since(start).Milliseconds()}
		if runErr != nil {
			res.Error = runErr.Error()
			switch {
			case errors.Is(runErr, context.DeadlineExceeded):
				res.Status = "timeout"
			case errors.Is(runErr, context.Canceled):
				res.Status = "cancelled"
			default:
				res.Status = "failed"
			}
		}
		close(msgs)
		results <- res
	}()
	return &Session{Messages: msgs, Result: results}, nil
}
