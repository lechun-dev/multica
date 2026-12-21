package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/missionevents"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	missionTestWorkspace = "00000000-0000-0000-0000-0000000000a1"
	missionTestProject   = "00000000-0000-0000-0000-0000000000b1"
	missionTestIssue     = "00000000-0000-0000-0000-0000000000d1"
	missionTestComment   = "00000000-0000-0000-0000-0000000000f1"
	missionTestTask      = "00000000-0000-0000-0000-0000000000e1"
)

type fakeMissionLookup struct {
	issues   map[string]db.Issue
	comments map[string]db.Comment
	tasks    map[string]db.AgentTaskQueue
}

func missionTestUUID(t *testing.T, value string) pgtype.UUID {
	t.Helper()
	id, err := util.ParseUUID(value)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func (f fakeMissionLookup) GetIssue(_ context.Context, id pgtype.UUID) (db.Issue, error) {
	value, ok := f.issues[util.UUIDToString(id)]
	if !ok {
		return db.Issue{}, pgx.ErrNoRows
	}
	return value, nil
}

func (f fakeMissionLookup) GetComment(_ context.Context, id pgtype.UUID) (db.Comment, error) {
	value, ok := f.comments[util.UUIDToString(id)]
	if !ok {
		return db.Comment{}, pgx.ErrNoRows
	}
	return value, nil
}

func (f fakeMissionLookup) GetAgentTask(_ context.Context, id pgtype.UUID) (db.AgentTaskQueue, error) {
	value, ok := f.tasks[util.UUIDToString(id)]
	if !ok {
		return db.AgentTaskQueue{}, pgx.ErrNoRows
	}
	return value, nil
}

func newFakeMissionLookup(t *testing.T) fakeMissionLookup {
	t.Helper()
	return fakeMissionLookup{
		issues: map[string]db.Issue{
			missionTestIssue: {ID: missionTestUUID(t, missionTestIssue), ProjectID: missionTestUUID(t, missionTestProject)},
		},
		comments: map[string]db.Comment{
			missionTestComment: {ID: missionTestUUID(t, missionTestComment), IssueID: missionTestUUID(t, missionTestIssue)},
		},
		tasks: map[string]db.AgentTaskQueue{
			missionTestTask: {ID: missionTestUUID(t, missionTestTask), IssueID: missionTestUUID(t, missionTestIssue)},
		},
	}
}

func TestMissionEventSinkEmitsLocatorWithoutContent(t *testing.T) {
	bus := events.New()
	hub := missionevents.New()
	registerMissionEventSink(bus, newMissionEventProjects(newFakeMissionLookup(t)), hub)
	boundary := hub.Cursor(missionTestWorkspace)
	bus.Publish(events.Event{
		Type:        protocol.EventIssueUpdated,
		WorkspaceID: missionTestWorkspace,
		Payload: map[string]any{
			"issue": map[string]any{
				"id":          missionTestIssue,
				"project_id":  missionTestProject,
				"title":       "private title must not travel",
				"description": "private body must not travel",
			},
			"revision": 3,
		},
	})
	page := hub.Wait(context.Background(), missionTestWorkspace, "user", boundary, 2*time.Second)
	if page.Reset || len(page.Events) != 1 {
		t.Fatalf("unexpected page: %+v", page)
	}
	event := page.Events[0]
	if event.Type != protocol.EventIssueUpdated || event.Issue != missionTestIssue ||
		len(event.Projects) != 1 || event.Projects[0] != missionTestProject || event.Revision != "3" {
		t.Fatalf("unexpected locator: %+v", event)
	}
	encoded, err := json.Marshal(page)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), "private title") || strings.Contains(string(encoded), "private body") {
		t.Fatalf("content leaked into locator stream: %s", encoded)
	}
}

func TestMissionEventProjectsResolveCommentAndTaskReferences(t *testing.T) {
	resolve := newMissionEventProjects(newFakeMissionLookup(t))
	comment, ok := resolve(context.Background(), events.Event{
		Type:        protocol.EventCommentCreated,
		WorkspaceID: missionTestWorkspace,
		Payload:     map[string]any{"comment": map[string]any{"id": missionTestComment, "content": "private comment"}},
	})
	if !ok || comment.Issue != missionTestIssue || comment.Comment != missionTestComment ||
		len(comment.Projects) != 1 || comment.Projects[0] != missionTestProject {
		t.Fatalf("unexpected comment locator: ok=%v %+v", ok, comment)
	}
	task, ok := resolve(context.Background(), events.Event{
		Type:        protocol.EventTaskRunning,
		WorkspaceID: missionTestWorkspace,
		TaskID:      missionTestTask,
		Payload:     map[string]any{"status": "running"},
	})
	if !ok || task.Issue != missionTestIssue || task.Task != missionTestTask ||
		len(task.Projects) != 1 || task.Projects[0] != missionTestProject {
		t.Fatalf("unexpected task locator: ok=%v %+v", ok, task)
	}
	if _, ok := resolve(context.Background(), events.Event{
		Type:        protocol.EventCommentCreated,
		WorkspaceID: missionTestWorkspace,
		Payload:     map[string]any{"comment": map[string]any{"id": "00000000-0000-0000-0000-000000000099"}},
	}); ok {
		t.Fatal("unresolvable event must be skipped")
	}
}
