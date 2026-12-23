package missionevents

import (
	"context"
	"testing"
	"time"
)

func TestBoundaryThenWaitGetsPublishedEvents(t *testing.T) {
	hub := New()
	ctx := context.Background()
	boundary := hub.Wait(ctx, "ws", "user", "", time.Second)
	if boundary.Reset || len(boundary.Events) != 0 || boundary.Cursor == "" {
		t.Fatalf("unexpected boundary: %+v", boundary)
	}

	result := make(chan Page, 1)
	go func() {
		result <- hub.Wait(ctx, "ws", "user", boundary.Cursor, 2*time.Second)
	}()
	time.Sleep(20 * time.Millisecond)
	hub.Publish("ws", Event{Locator: Locator{Type: "issue:updated", Workspace: "ws", Projects: []string{"p1"}, Issue: "i1", Revision: "7"}})
	page := <-result
	if page.Reset || len(page.Events) != 1 {
		t.Fatalf("unexpected event page: %+v", page)
	}
	if page.Events[0].Type != "issue:updated" || page.Events[0].Issue != "i1" || page.Events[0].Projects[0] != "p1" {
		t.Fatalf("unexpected locator: %+v", page.Events[0])
	}
	if page.Cursor == boundary.Cursor {
		t.Fatalf("cursor did not advance")
	}
}

func TestPrivateEventOnlyReachesItsAudience(t *testing.T) {
	hub := New()
	ctx := context.Background()
	boundary := hub.Wait(ctx, "ws", "u1", "", time.Second).Cursor
	hub.Publish("ws", Event{
		Locator:  Locator{Type: "issue:updated", Issue: "private"},
		Private:  true,
		Audience: []string{"u1"},
	})
	hub.Publish("ws", Event{Locator: Locator{Type: "comment:created", Issue: "public"}})

	other := hub.Wait(ctx, "ws", "u2", boundary, 0)
	if other.Reset {
		t.Fatalf("filtered page must not reset: %+v", other)
	}
	if len(other.Events) != 1 || other.Events[0].Issue != "public" {
		t.Fatalf("u2 saw unexpected events: %+v", other.Events)
	}
	allowed := hub.Wait(ctx, "ws", "u1", boundary, 0)
	if len(allowed.Events) != 2 {
		t.Fatalf("u1 should receive both events: %+v", allowed.Events)
	}
}

func TestInvalidOrForeignCursorResets(t *testing.T) {
	first := New()
	oldCursor := first.Wait(context.Background(), "ws", "user", "", 0).Cursor
	second := New()
	page := second.Wait(context.Background(), "ws", "user", oldCursor, 0)
	if !page.Reset || page.Cursor == "" {
		t.Fatalf("foreign epoch must reset: %+v", page)
	}
	if bad := second.Wait(context.Background(), "ws", "user", "not-a-cursor", 0); !bad.Reset {
		t.Fatalf("malformed cursor must reset: %+v", bad)
	}
}

func TestOverflowResetsCursorOlderThanRetainedWindow(t *testing.T) {
	hub := New()
	boundary := hub.Wait(context.Background(), "ws", "user", "", 0).Cursor
	for i := 0; i < MaxEventsPerSpace+10; i++ {
		hub.Publish("ws", Event{Locator: Locator{Type: "issue:updated", Issue: "i"}})
	}
	page := hub.Wait(context.Background(), "ws", "user", boundary, 0)
	if !page.Reset {
		t.Fatalf("stale cursor must reset after buffer overflow: %+v", page)
	}
}

func TestWaitWithoutEventsReturnsAtDeadline(t *testing.T) {
	hub := New()
	cursor := hub.Cursor("ws")
	started := time.Now()
	page := hub.Wait(context.Background(), "ws", "user", cursor, 20*time.Millisecond)
	if page.Reset || len(page.Events) != 0 || page.Cursor != cursor {
		t.Fatalf("unexpected idle page: %+v", page)
	}
	if elapsed := time.Since(started); elapsed < 15*time.Millisecond {
		t.Fatalf("wait returned too early: %s", elapsed)
	}
}

func TestWorkspacesDoNotShareEvents(t *testing.T) {
	hub := New()
	ctx := context.Background()
	boundary := hub.Wait(ctx, "ws1", "user", "", 0).Cursor
	hub.Publish("ws2", Event{Locator: Locator{Type: "issue:updated", Issue: "i2"}})
	page := hub.Wait(ctx, "ws1", "user", boundary, 10*time.Millisecond)
	if page.Reset || len(page.Events) != 0 || page.Cursor != boundary {
		t.Fatalf("ws2 event leaked into ws1: %+v", page)
	}
}

func TestResetIsVisibleToEveryReader(t *testing.T) {
	hub := New()
	ctx := context.Background()
	boundary := hub.Wait(ctx, "ws", "user", "", 0).Cursor
	hub.Reset("ws")
	page := hub.Wait(ctx, "ws", "user", boundary, 0)
	if page.Reset || len(page.Events) != 1 || page.Events[0].Type != "reset" {
		t.Fatalf("expected reset locator: %+v", page)
	}
}
