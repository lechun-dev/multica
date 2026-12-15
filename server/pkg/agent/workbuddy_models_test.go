package agent

import (
	"context"
	"errors"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestReadWorkBuddyModels(t *testing.T) {
	frames := `starting
{"type":"control_response","response":{"request_id":"2","subtype":"success","response":{"currentModelId":"other"}}}
{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"account":{"email":"private"},"currentModelId":"fast-model","models":[{"value":"fast-model","name":"Fast"},{"id":"fast-model"},{"id":"deep-model","name":"Deep"},{"id":" "}]}}}`
	models, err := readWorkBuddyModels(strings.NewReader(frames))
	if err != nil || len(models) != 2 || models[0].ID != "fast-model" || !models[0].Default ||
		models[0].Label != "Fast" || models[0].Provider != "workbuddy" || models[1].ID != "deep-model" || models[1].Default {
		t.Fatalf("unexpected models: %+v, %v", models, err)
	}
	for _, frame := range []string{
		`{"type":"control_response","response":{"request_id":"1","subtype":"error","error":"private"}}`,
		`{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"models":[]}}}`,
		`{"type":"assistant","message":"private"}`,
		strings.Repeat("private", 320000),
	} {
		if models, err := readWorkBuddyModels(strings.NewReader(frame)); err == nil || models != nil || strings.Contains(err.Error(), "private") {
			t.Fatalf("expected sanitized failure, got %v, %v", models, err)
		}
	}
}

func TestWorkBuddyModelDiscovery(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell-script fixture is POSIX-only")
	}
	t.Setenv("CODEBUDDY_AUTH_TOKEN", "not-for-workbuddy")
	path := filepath.Join(t.TempDir(), "workbuddy")
	writeTestExecutable(t, path, []byte(`#!/bin/sh
test -z "$CODEBUDDY_AUTH_TOKEN" || exit 1
test "$CODEBUDDY_FORCE_LITE_WB_BUNDLE" = 1 || exit 2
IFS= read -r line
test "$line" = '{"type":"control_request","request_id":"1","request":{"subtype":"initialize"}}' || exit 3
echo '{"type":"control_response","response":{"request_id":"1","subtype":"success","response":{"currentModelId":"balanced-model"}}}'
`))
	catalog, err := ListModels(context.Background(), "workbuddy", Command{Path: path})
	if err != nil || catalog.Fallback || len(catalog.Models) != 1 || !catalog.Models[0].Default || catalog.Models[0].ID != "balanced-model" {
		t.Fatalf("unexpected catalog: %+v, %v", catalog, err)
	}
	hung := filepath.Join(t.TempDir(), "workbuddy")
	writeTestExecutable(t, hung, []byte("#!/bin/sh\nIFS= read -r line\nsleep 30\n"))
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if _, err := discoverWorkBuddyModels(ctx, Command{Path: hung}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected discovery timeout, got %v", err)
	}
}
