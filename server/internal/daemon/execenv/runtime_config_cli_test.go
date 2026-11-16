package execenv

import (
	"strings"
	"testing"
)

func TestWriteAlwaysUseCLIForbidsDiskSearch(t *testing.T) {
	var b strings.Builder
	writeAlwaysUseCLI(&b)
	out := b.String()
	if !strings.Contains(out, "## Important: Always Use the `multica` CLI") {
		t.Fatalf("missing Always Use CLI heading:\n%s", out)
	}
	if !strings.Contains(out, "missionos") {
		t.Errorf("brief should mention missionos as the same binary:\n%s", out)
	}
	if !strings.Contains(out, "do not search the disk") {
		t.Errorf("brief should forbid disk search:\n%s", out)
	}
}

func TestRuntimeBriefPinsTaskCLI(t *testing.T) {
	original := runtimeGOOS
	t.Cleanup(func() { runtimeGOOS = original })
	for _, tc := range []struct {
		goos, command string
	}{
		{"darwin", `"$MULTICA_CLI_PATH"`},
		{"linux", `"$MULTICA_CLI_PATH"`},
		{"windows", `& "$env:MULTICA_CLI_PATH"`},
	} {
		runtimeGOOS = tc.goos
		for kind, ctx := range map[string]TaskContextForEnv{
			"issue": {IssueID: "issue-1"}, "chat": {ChatSessionID: "chat-1"},
			"autopilot": {AutopilotRunID: "run-1"}, "quick-create": {QuickCreatePrompt: "create work"},
		} {
			brief := buildMetaSkillContent("codex", ctx)
			for _, want := range []string{
				"The daemon sets `MULTICA_CLI_PATH` to its own CLI executable",
				"invoke `" + tc.command + " ...` instead",
				"do not resolve `multica` through PATH",
			} {
				if !strings.Contains(brief, want) {
					t.Errorf("%s/%s brief missing %q", tc.goos, kind, want)
				}
			}
			if kind == "quick-create" && !strings.Contains(brief, "Run exactly one `"+tc.command+" issue create --output json` invocation") {
				t.Errorf("%s quick-create workflow does not use the pinned CLI", tc.goos)
			}
		}
	}
}
