package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"syscall"
	"time"
)

// WorkBuddy's stream-json initialize request reads the catalog without
// sending a prompt, resuming a conversation, or authorizing any tool call.
func discoverWorkBuddyModels(ctx context.Context, runtimeCmd Command) ([]Model, error) {
	if runtimeCmd.Path == "" {
		runtimeCmd.Path = "workbuddy"
	}
	env, err := buildWorkBuddyEnv(nil)
	if err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp("", "missionos-workbuddy-probe-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	runCtx, cancel := context.WithTimeout(ctx, 18*time.Second)
	defer cancel()
	cmd := runtimeCmd.exec(runCtx, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
		"--strict-mcp-config", "--mcp-config", `{"mcpServers":{}}`, "--no-session-persistence")
	hideAgentWindow(cmd)
	cmd.Env = env
	cmd.Dir = dir
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	defer stdin.Close()
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	defer stdout.Close()
	if err := startOwnedProcessTree(cmd, runtimeCmd.logger); err != nil {
		return nil, err
	}
	defer func() {
		signalProcessGroup(cmd, syscall.SIGKILL)
		_ = cmd.Wait()
		releaseProcessGroup(cmd)
	}()
	if _, err := io.WriteString(stdin, `{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}`+"\n"); err != nil {
		return nil, err
	}
	stop := context.AfterFunc(runCtx, func() { _ = stdout.Close() })
	defer stop()
	models, err := readWorkBuddyModels(stdout)
	if runCtx.Err() != nil {
		return nil, runCtx.Err()
	}
	return models, err
}

func readWorkBuddyModels(r io.Reader) ([]Model, error) {
	scanner := bufio.NewScanner(io.LimitReader(r, 4<<20))
	scanner.Buffer(make([]byte, 65536), 2<<20)
	for scanner.Scan() {
		// Project only catalog fields. Never log raw frames or account data.
		var frame struct {
			Type     string `json:"type"`
			Response struct {
				RequestID string `json:"request_id"`
				Subtype   string `json:"subtype"`
				Data      struct {
					Models  []struct{ ID, Value, Name string }
					Current string `json:"currentModelId"`
				} `json:"response"`
			} `json:"response"`
		}
		if json.Unmarshal(scanner.Bytes(), &frame) != nil || frame.Type != "control_response" || frame.Response.RequestID != "1" {
			continue
		}
		if frame.Response.Subtype != "success" {
			break
		}
		data := frame.Response.Data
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
			models = append(models, Model{ID: id, Label: label, Provider: "workbuddy", Default: id == data.Current})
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
		break
	}
	if scanner.Err() != nil {
		return nil, errors.New("failed to read WorkBuddy CLI model catalog")
	}
	return nil, errors.New("WorkBuddy CLI did not return a model catalog during initialization")
}
