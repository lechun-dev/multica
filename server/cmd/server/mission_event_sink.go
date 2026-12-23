package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/missionevents"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// 2026-12-21 coder(lq): Staging baseline has no private-project realtime helper
// from the local branch. Events carry locators only; per-user visibility is
// rechecked in MissionV2Events with EffectiveIssueAccess.
var missionEventTypes = map[string]bool{
	protocol.EventIssueCreated:              true,
	protocol.EventIssueUpdated:              true,
	protocol.EventIssueDeleted:              true,
	protocol.EventIssueAttachmentsChanged:   true,
	protocol.EventIssueMetadataChanged:      true,
	protocol.EventIssueLabelsChanged:        true,
	protocol.EventIssuePropertiesChanged:    true,
	protocol.EventCommentCreated:            true,
	protocol.EventCommentUpdated:            true,
	protocol.EventCommentDeleted:            true,
	protocol.EventCommentResolved:           true,
	protocol.EventCommentUnresolved:         true,
	protocol.EventTaskQueued:                true,
	protocol.EventTaskDispatch:              true,
	protocol.EventTaskRunning:               true,
	protocol.EventTaskWaitingLocalDirectory: true,
	protocol.EventTaskProgress:              true,
	protocol.EventTaskCompleted:             true,
	protocol.EventTaskFailed:                true,
	protocol.EventTaskCancelled:             true,
}

type missionProjectLookup interface {
	GetIssue(context.Context, pgtype.UUID) (db.Issue, error)
	GetComment(context.Context, pgtype.UUID) (db.Comment, error)
	GetAgentTask(context.Context, pgtype.UUID) (db.AgentTaskQueue, error)
}

func registerMissionEventSink(bus *events.Bus, resolve func(context.Context, events.Event) (missionevents.Locator, bool), hub *missionevents.Hub) {
	if bus == nil || resolve == nil || hub == nil {
		return
	}
	queue := make(chan events.Event, 1024)
	bus.SubscribeAll(func(e events.Event) {
		if e.WorkspaceID == "" || e.ChatSessionID != "" || !missionEventTypes[e.Type] {
			return
		}
		select {
		case queue <- e:
		default:
			hub.Reset(e.WorkspaceID)
			slog.Warn("mission events queue full; resetting V2 readers", "event_type", e.Type)
		}
	})
	go func() {
		for e := range queue {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			locator, ok := resolve(ctx, e)
			cancel()
			if !ok {
				hub.Reset(e.WorkspaceID)
				continue
			}
			hub.Publish(e.WorkspaceID, missionevents.Event{Locator: locator})
		}
	}()
}

func newMissionEventProjects(q missionProjectLookup) func(context.Context, events.Event) (missionevents.Locator, bool) {
	return func(ctx context.Context, e events.Event) (missionevents.Locator, bool) {
		payload := parseMissionPayload(e.Payload)
		locator := missionevents.Locator{
			Type:      e.Type,
			Workspace: e.WorkspaceID,
			Issue:     firstNonEmpty(payload.stringValue("issue_id"), payload.issueID()),
			Comment:   payload.commentID(),
			Task:      firstNonEmpty(e.TaskID, payload.stringValue("task_id")),
			Revision:  payload.revision(),
		}
		projectID := payload.issueProjectID()
		resolveProject := func(issueID string) string {
			if issueID == "" {
				return ""
			}
			id, err := util.ParseUUID(issueID)
			if err != nil {
				return ""
			}
			issue, err := q.GetIssue(ctx, id)
			if err != nil || !issue.ProjectID.Valid {
				return ""
			}
			return util.UUIDToString(issue.ProjectID)
		}
		if locator.Issue == "" && locator.Comment != "" {
			if id, err := util.ParseUUID(locator.Comment); err == nil {
				if comment, err := q.GetComment(ctx, id); err == nil && comment.IssueID.Valid {
					locator.Issue = util.UUIDToString(comment.IssueID)
				}
			}
		}
		if locator.Issue == "" && locator.Task != "" {
			if id, err := util.ParseUUID(locator.Task); err == nil {
				if task, err := q.GetAgentTask(ctx, id); err == nil && task.IssueID.Valid {
					locator.Issue = util.UUIDToString(task.IssueID)
				}
			}
		}
		if projectID == "" {
			projectID = resolveProject(locator.Issue)
		}
		if projectID == "" {
			return locator, false
		}
		locator.Projects = []string{projectID}
		if locator.Issue == "" {
			return locator, false
		}
		return locator, true
	}
}

type missionPayload map[string]json.RawMessage

func parseMissionPayload(payload any) missionPayload {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil
	}
	var value missionPayload
	if json.Unmarshal(raw, &value) != nil {
		return nil
	}
	return value
}

func (p missionPayload) object(key string) missionPayload {
	if p == nil {
		return nil
	}
	raw, ok := p[key]
	if !ok {
		return nil
	}
	var value missionPayload
	if json.Unmarshal(raw, &value) != nil {
		return nil
	}
	return value
}

func (p missionPayload) stringValue(key string) string {
	if p == nil {
		return ""
	}
	raw, ok := p[key]
	if !ok {
		return ""
	}
	var value string
	if json.Unmarshal(raw, &value) == nil {
		return value
	}
	return ""
}

func (p missionPayload) scalar(key string) string {
	if p == nil {
		return ""
	}
	raw, ok := p[key]
	if !ok || strings.TrimSpace(string(raw)) == "null" {
		return ""
	}
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	var number json.Number
	if json.Unmarshal(raw, &number) == nil {
		return number.String()
	}
	return ""
}

func (p missionPayload) issueID() string {
	if issue := p.object("issue"); issue != nil {
		if id := issue.stringValue("id"); id != "" {
			return id
		}
	}
	if comment := p.object("comment"); comment != nil {
		if id := comment.stringValue("issue_id"); id != "" {
			return id
		}
	}
	return ""
}

func (p missionPayload) issueProjectID() string {
	if issue := p.object("issue"); issue != nil {
		if id := issue.stringValue("project_id"); id != "" {
			return id
		}
	}
	return p.stringValue("project_id")
}

func (p missionPayload) commentID() string {
	if id := p.stringValue("comment_id"); id != "" {
		return id
	}
	if comment := p.object("comment"); comment != nil {
		return comment.stringValue("id")
	}
	return ""
}

func (p missionPayload) revision() string {
	if value := p.scalar("revision"); value != "" {
		return value
	}
	if value := p.scalar("issue_revision"); value != "" {
		return value
	}
	if issue := p.object("issue"); issue != nil {
		if value := issue.scalar("revision"); value != "" {
			return value
		}
	}
	if comment := p.object("comment"); comment != nil {
		return comment.scalar("issue_revision")
	}
	return ""
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}
