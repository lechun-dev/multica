import { forwardRef, useEffect, useRef, useState, useImperativeHandle } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentTask, Issue, IssueStatusEntry, Label, TimelineEntry } from "@multica/core/types";
import { issueStatusKeys } from "@multica/core/issue-statuses";
import { I18nProvider } from "@multica/core/i18n/react";
import { toast } from "sonner";
import { ApiError } from "@multica/core/api";
import { refetchIssueUpdateHints } from "@multica/core/issues/ws-updaters";
import { useResolvedExpandStore } from "@multica/core/issues/stores/resolved-expand-store";
import {
  DEFAULT_SUB_ISSUE_ROW_PROPERTIES,
  useSubIssueDisplayStore,
} from "@multica/core/issues/stores/sub-issue-display-store";
import enCommon from "../../locales/en/common.json";
import enIssues from "../../locales/en/issues.json";

const TEST_RESOURCES = { en: { common: enCommon, issues: enIssues } };

const mockViewport = vi.hoisted(() => ({ isMobile: false }));

// Counts MockContentEditor mounts. This pins the description to exactly one
// eager editor per issue and catches stale editor reuse across issue switches.
const contentEditorMounts = vi.hoisted(() => ({ count: 0 }));
// Every ReadonlyContent render, by content. A comment card renders its body
// through it, so this counts card renders without reaching into the card.
const readonlyContentRenders = vi.hoisted(() => [] as string[]);
const descriptionSelectionAction = vi.hoisted(() => ({ current: undefined as { label: string; onSelect: () => void } | undefined }));
// Stable empty-attachments reference: the real store returns a shared constant
// so the `useCommentDraftStore(s => s.getAttachments(key))` selector keeps a
// stable identity. A fresh `[]` per call would loop useSyncExternalStore.
const emptyDraftAttachments = vi.hoisted(() => [] as unknown[]);

vi.mock("@multica/ui/hooks/use-mobile", () => ({
  useIsMobile: () => mockViewport.isMobile,
}));

// useWorkspaceId() derives from useCurrentWorkspace (relative import inside
// @multica/core/hooks.tsx). vi.mock("@multica/core/paths") only intercepts
// the bare-specifier, not the internal relative import. Mock the hooks module
// directly so the bridge hook returns the test UUID.
vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// Mock @multica/core/auth
const mockAuthUser = { id: "user-1", email: "test@test.com", name: "Test User" };
vi.mock("@multica/core/auth", () => ({
  useAuthStore: Object.assign(
    (selector?: any) => {
      const state = { user: mockAuthUser, isAuthenticated: true };
      return selector ? selector(state) : state;
    },
    { getState: () => ({ user: mockAuthUser, isAuthenticated: true }) },
  ),
  registerAuthStore: vi.fn(),
  createAuthStore: vi.fn(),
}));

// Mock @multica/core/workspace/hooks
vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({
    getMemberName: (id: string) => (id === "user-1" ? "Test User" : "Unknown"),
    getAgentName: (id: string) => (id === "agent-1" ? "Claude Agent" : "Unknown Agent"),
    getActorName: (type: string, id: string) => {
      if (type === "member" && id === "user-1") return "Test User";
      if (type === "agent" && id === "agent-1") return "Claude Agent";
      return "Unknown";
    },
    getActorInitials: (type: string) => (type === "member" ? "TU" : "CA"),
    getActorAvatarUrl: () => null,
    hasActor: () => true,
  }),
}));

// Mock workspace queries
vi.mock("@multica/core/workspace/queries", () => ({
  memberListOptions: () => ({
    queryKey: ["workspaces", "ws-1", "members"],
    queryFn: () => Promise.resolve([{ user_id: "user-1", name: "Test User", email: "test@test.com", role: "admin" }]),
  }),
  agentListOptions: () => ({
    queryKey: ["workspaces", "ws-1", "agents"],
    queryFn: () => Promise.resolve([]),
  }),
  squadListOptions: () => ({
    queryKey: ["workspaces", "ws-1", "squads"],
    queryFn: () => Promise.resolve([]),
  }),
  assigneeFrequencyOptions: () => ({
    queryKey: ["workspaces", "ws-1", "assignee-frequency"],
    queryFn: () => Promise.resolve([]),
  }),
  workspaceListOptions: () => ({
    queryKey: ["workspaces"],
    queryFn: () => Promise.resolve([{ id: "ws-1", name: "Test WS", slug: "test" }]),
  }),
}));

// Mock @multica/core/paths — after the URL-driven workspace refactor,
// useCurrentWorkspace / useWorkspacePaths derive from the workspace slug in
// URL Context. Tests don't mount a real route, so we short-circuit to fixtures.
vi.mock("@multica/core/paths", async () => {
  const actual = await vi.importActual<typeof import("@multica/core/paths")>(
    "@multica/core/paths",
  );
  return {
    ...actual,
    useCurrentWorkspace: () => ({ id: "ws-1", name: "Test WS", slug: "test" }),
    useWorkspacePaths: () => actual.paths.workspace("test"),
  };
});

// Mock navigation
vi.mock("../../navigation", () => ({
  AppLink: ({ children, href, ...props }: any) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
  useNavigation: () => ({
    push: vi.fn(),
    pathname: "/issues/issue-1",
    getShareableUrl: (p: string) => `https://app.multica.com${p}`,
  }),
  useBackOrReplace: () => vi.fn(),
  NavigationProvider: ({ children }: { children: React.ReactNode }) => children,
}));

// Mock editor components (Tiptap requires real DOM)
vi.mock("../../editor", async () => ({
  // Real lazy-mount controller (pure React, no Tiptap) so readonly-first
  // shell → activate → ready flows behave exactly as in production.
  ...(await vi.importActual<typeof import("../../editor/use-lazy-editor")>(
    "../../editor/use-lazy-editor",
  )),
  // Real submit gate (pure React) — see comment-composers.test.tsx.
  ...(await vi.importActual<typeof import("../../editor/use-upload-gate")>(
    "../../editor/use-upload-gate",
  )),
  // Real await-then-render submit hook (pure React) so comment/reply/edit
  // composers run the production submit path.
  ...(await vi.importActual<typeof import("../../editor/use-composer-submit")>(
    "../../editor/use-composer-submit",
  )),
  useEditorUpload: () => ({
    uploadWithToast: vi.fn(),
    upload: vi.fn(),
    uploading: false,
  }),
  useFileDropZone: () => ({ isDragOver: false, dropZoneProps: {} }),
  FileDropOverlay: () => null,
  // No-op so comment-card's AttachmentList can render without hitting the
  // real API singleton; tests that care about download wiring should write
  // dedicated specs against `use-download-attachment.test.tsx`.
  useDownloadAttachment: () => vi.fn(),
  // Inert preview hook — comment-card's AttachmentList uses it to gate the
  // Eye button. Dedicated coverage lives in attachment-preview-modal.test.tsx.
  useAttachmentPreview: () => ({
    open: vi.fn(),
    tryOpen: () => false,
    modal: null,
  }),
  // Pass-through: the detail page wraps its column in the image-sequence
  // provider, but paging between images is covered in
  // image-sequence-context.test.tsx against the real provider.
  ImageSequenceProvider: ({ children }: { children: React.ReactNode }) =>
    children,
  isPreviewable: () => false,
  ReadonlyContent: ({ content }: { content: string }) => {
    readonlyContentRenders.push(content);
    return <div data-testid="readonly-content">{content}</div>;
  },
  ContentEditor: forwardRef(function MockContentEditor(
    {
      defaultValue,
      value: syncedValue,
      onUpdate,
      placeholder,
      flushPendingOnUnmount,
      onReady,
      selectionAction,
    }: any,
    ref: any,
  ) {
    const initialValue = syncedValue ?? defaultValue ?? "";
    if (syncedValue !== undefined) descriptionSelectionAction.current = selectionAction;
    const valueRef = useRef(initialValue);
    const baseRef = useRef(initialValue);
    const [editorValue, setEditorValue] = useState(initialValue);
    // Mirrors the real editor's dirty guard: once the user has typed, an
    // external `value` change is refused so it cannot clobber unsaved bytes.
    // Only the imperative adoptContent channel lands after that point.
    const dirtyRef = useRef(false);
    useEffect(() => {
      contentEditorMounts.count += 1;
      onReady?.();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    useEffect(() => {
      if (syncedValue === undefined || dirtyRef.current) return;
      valueRef.current = syncedValue;
      baseRef.current = syncedValue;
      setEditorValue(syncedValue);
    }, [syncedValue]);
    useImperativeHandle(ref, () => ({
      getMarkdown: () => valueRef.current,
      clearContent: () => {
        valueRef.current = "";
        dirtyRef.current = false;
        setEditorValue("");
      },
      // The real handle applies content the `value` prop cannot land (a dirty
      // editor refuses external syncs) and does so without emitting an update.
      adoptContent: (markdown: string) => {
        valueRef.current = markdown;
        baseRef.current = markdown;
        dirtyRef.current = false;
        setEditorValue(markdown);
      },
      focus: () => {},
      focusAtCoords: () => {},
      // The top-level composer blurs after a posted comment (afterAccepted).
      blur: () => {},
      // Read by the submit-time upload gate; no uploads are exercised here.
      hasActiveUploads: () => false,
      // Placeholder rebuild contract: the real handle draws a card for an
      // upload the document is not showing and reports whether it landed.
      // Mocks track ids only — no document to draw into.
      insertUploadPlaceholder: () => true,
      settleUploadPlaceholder: () => false,
      uploadFile: () => {},
    }));
    return (
      <textarea
        value={editorValue}
        onChange={(e) => {
          valueRef.current = e.target.value;
          dirtyRef.current = true;
          setEditorValue(e.target.value);
          onUpdate?.(e.target.value, baseRef.current);
        }}
        placeholder={placeholder}
        data-testid="rich-text-editor"
        data-flush-on-unmount={flushPendingOnUnmount ? "true" : undefined}
      />
    );
  }),
  TitleEditor: forwardRef(function MockTitleEditor(
    { defaultValue, placeholder, onBlur, onChange, onReady }: any,
    ref: any,
  ) {
    const valueRef = useRef(defaultValue || "");
    const [value, setValue] = useState(defaultValue || "");
    useEffect(() => {
      onReady?.();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    useImperativeHandle(ref, () => ({
      getText: () => valueRef.current,
      focus: () => {},
      focusAtCoords: () => {},
    }));
    return (
      <input
        value={value}
        onChange={(e) => {
          valueRef.current = e.target.value;
          setValue(e.target.value);
          onChange?.(e.target.value);
        }}
        onBlur={() => onBlur?.(valueRef.current)}
        placeholder={placeholder}
        data-testid="title-editor"
      />
    );
  }),
}));

// Mock common components
vi.mock("../../common/actor-avatar", () => ({
  ActorAvatar: ({ actorType, actorId, name, avatarUrl, profileRequiresDirectoryEntry }: any) => (
    <span data-testid="actor-avatar" data-name={name} data-avatar-url={avatarUrl} data-profile-requires-directory-entry={profileRequiresDirectoryEntry}>
      {actorType}:{actorId}
    </span>
  ),
}));

vi.mock("../../projects/components/project-picker", () => ({
  ProjectPicker: ({ disabled, projectSummary }: { disabled?: boolean; projectSummary?: { title: string } }) => (
    <button data-testid="project-picker" disabled={disabled}>{projectSummary?.title ?? "Project"}</button>
  ),
}));

vi.mock("../../projects/components/local-directory-hint", () => ({
  LocalDirectoryHint: ({ projectId }: { projectId?: string | null }) => <span data-testid="local-directory-hint" data-project-id={projectId} />,
}));

// Mock api
const mockApiObj = vi.hoisted(() => ({
  getIssueAccessRequestTarget: vi.fn(),
  listTaskPermissionRoles: vi.fn(),
  listIssueAccessRequests: vi.fn(),
  createIssueAccessRequest: vi.fn(),
  getIssue: vi.fn(),
  listTimeline: vi.fn().mockResolvedValue([]),
  listComments: vi.fn().mockResolvedValue([]),
  createComment: vi.fn(),
  updateComment: vi.fn(),
  deleteComment: vi.fn(),
  deleteIssue: vi.fn(),
  updateIssue: vi.fn(),
  listIssueSubscribers: vi.fn().mockResolvedValue([]),
  subscribeToIssue: vi.fn().mockResolvedValue(undefined),
  unsubscribeFromIssue: vi.fn().mockResolvedValue(undefined),
  unsubscribeFromIssueSubtree: vi.fn().mockResolvedValue(undefined),
  getActiveTasksForIssue: vi.fn().mockResolvedValue({ tasks: [] }),
  listTasksByIssue: vi.fn().mockResolvedValue([]),
  rerunIssue: vi.fn(),
  listTaskMessages: vi.fn().mockResolvedValue([]),
  listChildIssues: vi.fn().mockResolvedValue({ issues: [] }),
  getChildIssueProgress: vi.fn().mockResolvedValue({ progress: [] }),
  getAgentTaskSnapshot: vi.fn().mockResolvedValue([]),
  // The sub-issues header chip reads this narrowed to the parent issue.
  getWorkspaceWorkingAgents: vi.fn().mockResolvedValue([]),
  listProperties: vi.fn().mockResolvedValue({ properties: [], total: 0 }),
  listIssues: vi.fn().mockResolvedValue({ issues: [], total: 0 }),
  uploadFile: vi.fn(),
  listIssueReactions: vi.fn().mockResolvedValue([]),
  addIssueReaction: vi.fn(),
  removeIssueReaction: vi.fn(),
  listAttachments: vi.fn().mockResolvedValue([]),
  listLabelsForIssue: vi.fn().mockResolvedValue({ labels: [] }),
  addCommentReaction: vi.fn(),
  removeCommentReaction: vi.fn(),
  listMembers: vi.fn().mockResolvedValue([{ user_id: "user-1", name: "Test User", email: "test@test.com", role: "admin" }]),
  listAgents: vi.fn().mockResolvedValue([]),
  getAgent: vi.fn().mockResolvedValue(null),
  listRuntimes: vi.fn().mockResolvedValue([]),
  getProject: vi.fn(),
  listProjects: vi.fn().mockResolvedValue({ projects: [] }),
}));

vi.mock("@multica/core/api", async (importOriginal) => ({
  ApiError: (await importOriginal<typeof import("@multica/core/api")>()).ApiError,
  api: mockApiObj,
  getApi: () => mockApiObj,
  setApiInstance: vi.fn(),
  errorCode: (error: unknown) =>
    typeof error === "object" && error !== null && "body" in error
      ? (error as { body?: { code?: string } }).body?.code
      : undefined,
}));

// Mock issue config
// Use the real status configuration so category fixtures cannot drift.

// Mock recent issues store
const mockRecordVisit = vi.fn();
vi.mock("@multica/core/issues/stores", async () => ({
  // Real store, not a stub: resolved-thread expand/collapse behavior under
  // test runs through it. Deep import keeps the persisted sibling stores
  // (which need localStorage) out of this mock.
  ...(await vi.importActual<
    typeof import("@multica/core/issues/stores/resolved-expand-store")
  >("@multica/core/issues/stores/resolved-expand-store")),
  // Real store: sub-issue display tests drive it with setState, and the
  // component reads it through the barrel — both must hit the same instance.
  ...(await vi.importActual<
    typeof import("@multica/core/issues/stores/sub-issue-display-store")
  >("@multica/core/issues/stores/sub-issue-display-store")),
  // Real store, in-memory (no localStorage): backs the sub-issues section's
  // collapsed state.
  ...(await vi.importActual<
    typeof import("@multica/core/issues/stores/sub-issues-collapse-store")
  >("@multica/core/issues/stores/sub-issues-collapse-store")),
  useRecentIssuesStore: Object.assign(
    (selector?: any) => {
      const state = { byWorkspace: {}, recordVisit: mockRecordVisit, pruneWorkspaces: vi.fn() };
      return selector ? selector(state) : state;
    },
    {
      getState: () => ({
        byWorkspace: {},
        recordVisit: mockRecordVisit,
        pruneWorkspaces: vi.fn(),
      }),
    },
  ),
  selectRecentIssues: () => () => [],
  useCommentCollapseStore: (selector?: any) => {
    const state = {
      collapsedByIssue: {},
      isCollapsed: () => false,
      toggle: () => {},
    };
    return selector ? selector(state) : state;
  },
  useCommentDraftStore: Object.assign(
    (selector?: any) => {
      const state = {
        drafts: {} as Record<string, { content: string; attachments: unknown[]; updatedAt: number }>,
        getDraft: () => undefined,
        getAnnotations: () => emptyDraftAttachments,
        getAttachments: () => emptyDraftAttachments,
        getUploads: () => emptyDraftAttachments,
        setDraft: () => {},
        setAttachments: () => {},
        addUpload: () => {},
        settleUpload: () => {},
        failUpload: () => {},
        removeUpload: () => {},
        clearDraft: () => {},
      };
      return selector ? selector(state) : state;
    },
    {
      getState: () => ({
        drafts: {} as Record<string, { content: string; attachments: unknown[]; updatedAt: number }>,
        getDraft: () => undefined,
        getAnnotations: () => emptyDraftAttachments,
        getAttachments: () => emptyDraftAttachments,
        getUploads: () => emptyDraftAttachments,
        setDraft: () => {},
        setAttachments: () => {},
        addUpload: () => {},
        settleUpload: () => {},
        failUpload: () => {},
        removeUpload: () => {},
        clearDraft: () => {},
      }),
    },
  ),
  useCommentComposerStore: Object.assign(
    (selector?: any) => {
      const state = { sticky: true, toggleSticky: () => {} };
      return selector ? selector(state) : state;
    },
    {
      getState: () => ({ sticky: true, toggleSticky: () => {} }),
    },
  ),
}));

// Mock react-virtuoso: jsdom has no real layout, so the real Virtuoso would
// compute a 0-height viewport and render nothing. The mock renders every item
// inline so id="comment-..." nodes are always present in the DOM — this
// matches the production cold-path where `initialItemCount` force-mounts
// items[0..targetIdx], giving the deep-link effect a real target node.
//
// scrollIntoViewSpy: the deep-link effect no longer calls native
// scrollIntoView (it drives the timeline container's scrollTop directly to
// avoid scrolling ancestor overflow:hidden boxes — see issue-detail.tsx). We
// keep a no-op stub on the prototype so any stray scrollIntoView call from
// other components doesn't throw; deep-link tests assert the highlight
// background instead, which is mechanism-independent and observable without
// layout.
const scrollIntoViewSpy = vi.hoisted(() => vi.fn());
const scrollToIndexSpy = vi.hoisted(() => vi.fn());
const timelineLandings = vi.hoisted(() => [] as Array<unknown>);
const timelineOffsets = vi.hoisted(() => [] as Array<number | undefined>);
const timelineRenderLandings = vi.hoisted(() => [] as Array<unknown>);

vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function MockVirtuoso(
    { data, itemContent, initialTopMostItemIndex, initialScrollTop }: { data: unknown[]; itemContent: (i: number, item: unknown) => unknown; initialTopMostItemIndex?: unknown; initialScrollTop?: number },
    ref: any,
  ) {
    timelineRenderLandings.push(initialTopMostItemIndex);
    const recorded = useRef(false);
    if (!recorded.current) {
      timelineLandings.push(initialTopMostItemIndex);
      timelineOffsets.push(initialScrollTop);
      recorded.current = true;
    }
    useImperativeHandle(ref, () => ({
      // Real Virtuoso ref methods are not exercised by tests in this file
      // since the deep-link cold-path drives the container's scrollTop on the
      // real DOM node, not Virtuoso's imperative API.
      scrollIntoView: vi.fn(),
      scrollToIndex: scrollToIndexSpy,
    }));
    return (
      <div data-testid="virtuoso-mock">
        {data.map((item, i) => (
          <div key={i}>{itemContent(i, item) as React.ReactElement}</div>
        ))}
      </div>
    );
  }),
}));

// jsdom's HTMLElement.prototype.scrollIntoView is a no-op stub; replace it
// with a spy so the deep-link effect's call can be observed.
beforeEach(() => {
  scrollIntoViewSpy.mockClear();
  scrollToIndexSpy.mockClear();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: scrollIntoViewSpy,
  });
  // The resolved-expand store is module-global (not per-mount like the old
  // useState); reset so one test's expansions can't leak into the next.
  useResolvedExpandStore.setState({ expandedByIssue: {} });
});

// Mock modals
const mockOpenModal = vi.hoisted(() => vi.fn());
vi.mock("@multica/core/modals", () => ({
  useModalStore: Object.assign(
    (selector?: (state: { open: typeof mockOpenModal }) => unknown) => {
      const state = { open: mockOpenModal };
      return selector ? selector(state) : state;
    },
    { getState: () => ({ open: mockOpenModal }) },
  ),
}));

// Mock core/hooks/use-file-upload
vi.mock("@multica/core/hooks/use-file-upload", () => ({
  useFileUpload: () => ({ uploadWithToast: vi.fn().mockResolvedValue("https://example.com/file.png") }),
}));

// Mock realtime
vi.mock("@multica/core/realtime", () => ({
  useWSEvent: vi.fn(),
  useWSReconnect: vi.fn(),
  useWS: () => ({ subscribe: vi.fn(() => () => {}), onReconnect: vi.fn(() => () => {}) }),
  WSProvider: ({ children }: { children: React.ReactNode }) => children,
  useRealtimeSync: () => {},
}));

// Mock sonner
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

// Mock react-resizable-panels (used by @multica/ui/components/ui/resizable)
vi.mock("react-resizable-panels", () => ({
  Group: ({ children, ...props }: any) => <div data-testid="panel-group" {...props}>{children}</div>,
  Panel: ({ children, ...props }: any) => <div data-testid="panel" {...props}>{children}</div>,
  Separator: ({ children, ...props }: any) => <div data-testid="panel-handle" {...props}>{children}</div>,
  useDefaultLayout: () => ({ defaultLayout: undefined, onLayoutChanged: vi.fn() }),
  usePanelRef: () => ({ current: { isCollapsed: () => false, expand: vi.fn(), collapse: vi.fn() } }),
}));

// ---------------------------------------------------------------------------
// Test data
// ---------------------------------------------------------------------------

const mockIssue: Issue = {
  id: "issue-1",
  workspace_id: "ws-1",
  number: 1,
  identifier: "TES-1",
  title: "Implement authentication",
  description: "Add JWT auth to the backend",
  status: "in_progress",
  priority: "high",
  assignee_type: "member",
  assignee_id: "user-1",
  creator_type: "member",
  creator_id: "user-1",
  parent_issue_id: null,
  project_id: null,
  position: 0,
  stage: null,
  start_date: null,
  due_date: "2026-06-01T00:00:00Z",
  metadata: {},
  properties: {},
  created_at: "2026-01-15T00:00:00Z",
  updated_at: "2026-01-20T00:00:00Z",
  revision: 3,
};

const mockTimeline: TimelineEntry[] = [
  {
    type: "comment",
    id: "comment-1",
    actor_type: "member",
    actor_id: "user-1",
    content: "Started working on this",
    parent_id: null,
    created_at: "2026-01-16T00:00:00Z",
    updated_at: "2026-01-16T00:00:00Z",
    comment_type: "comment",
  },
  {
    type: "comment",
    id: "comment-2",
    actor_type: "agent",
    actor_id: "agent-1",
    content: "I can help with this",
    parent_id: null,
    created_at: "2026-01-17T00:00:00Z",
    updated_at: "2026-01-17T00:00:00Z",
    comment_type: "comment",
  },
];

// ---------------------------------------------------------------------------
// Import component under test (after mocks)
// ---------------------------------------------------------------------------

import { IssueDetail, groupSubIssuesByStage } from "./issue-detail";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
}

function renderIssueDetail(issueId = "issue-1") {
  const queryClient = createTestQueryClient();
  const result = render(
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      <QueryClientProvider client={queryClient}>
        <IssueDetail issueId={issueId} />
      </QueryClientProvider>
    </I18nProvider>,
  );
  return { ...result, queryClient };
}

/**
 * Renders with the workspace status catalog already in cache, so custom
 * statuses resolve to their real name, category and color. Seeding the query
 * (rather than stubbing the hook) keeps the shipped resolvers in the path; the
 * generous staleTime on the catalog query means it is never refetched. Every
 * other test runs without it — the cold-catalog case. (MUL-6243)
 */
function renderIssueDetailWithStatusCatalog(
  entries: IssueStatusEntry[],
  issueId = "issue-1",
) {
  const queryClient = createTestQueryClient();
  queryClient.setQueryData(issueStatusKeys.list("ws-1"), { statuses: entries });
  return render(
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      <QueryClientProvider client={queryClient}>
        <IssueDetail issueId={issueId} />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

function renderIssueDetailWithHighlight(
  highlightCommentId: string,
  issueId = "issue-1",
  options: { seedTimeline?: boolean } = {},
) {
  const queryClient = createTestQueryClient();
  if (options.seedTimeline) {
    // Pre-populate the timeline cache so the first render sees timeline.length>0.
    // This reproduces the inbox-click race: timeline data is available before
    // the issue itself has finished loading, so the effect that scrolls to
    // the comment fires once with `loading=true` (skeleton still rendered,
    // no comment DOM) and must re-fire when `loading` flips to false.
    queryClient.setQueryData(["issues", "timeline", issueId], mockTimeline);
  }
  const result = render(
    <I18nProvider locale="en" resources={TEST_RESOURCES}>
      <QueryClientProvider client={queryClient}>
        <IssueDetail issueId={issueId} highlightCommentId={highlightCommentId} />
      </QueryClientProvider>
    </I18nProvider>,
  );
  return { ...result, queryClient };
}

const highlightedCommentBackgroundClass =
  "bg-[color-mix(in_srgb,var(--card)_95%,var(--brand)_5%)]";

function hasHighlightedCommentBackground(root: ParentNode | null): boolean {
  if (!root) return false;

  const elements = root instanceof Element
    ? [root, ...Array.from(root.querySelectorAll("[class]"))]
    : Array.from(root.querySelectorAll("[class]"));

  return elements.some(
    (el) => typeof el.className === "string" && el.className.includes(highlightedCommentBackgroundClass),
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("IssueDetail (shared)", () => {
  it("names inbox dismissal explicitly and only calls the host action", async () => {
    mockApiObj.getIssue.mockResolvedValue({ ...mockIssue, status: "done" });
    const onDone = vi.fn();
    const qc = createTestQueryClient();
    render(
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <QueryClientProvider client={qc}>
          <IssueDetail issueId="issue-1" onDone={onDone}
            doneActionLabel="Archive notification"
            doneActionHint="Only archives your notifications. Does not archive the task or affect other people." />
        </QueryClientProvider>
      </I18nProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Archive notification" }));
    expect(onDone).toHaveBeenCalledOnce();
    expect(mockApiObj.updateIssue).not.toHaveBeenCalled();
    qc.clear();
  });

  // 2026-10-14 coder(lq): A hidden task may return 404 rather than 403;
  // only the scoped reference endpoint can distinguish denial from deletion.
  it.each([403, 404])("offers a working access request after task detail status %s", async (status) => {
    mockApiObj.getIssue.mockRejectedValue(new ApiError("denied", status, "Error"));
    mockApiObj.getIssueAccessRequestTarget.mockResolvedValue({ id: "issue-1", identifier: "LC-1788" });
    mockApiObj.listTaskPermissionRoles.mockResolvedValue({ roles: [] });
    mockApiObj.listIssueAccessRequests.mockResolvedValue({ items: [] });
    mockApiObj.createIssueAccessRequest.mockResolvedValue({});
    const onDelete = vi.fn();
    const qc = createTestQueryClient();
    render(
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <QueryClientProvider client={qc}>
          <IssueDetail issueId="issue-1" onDelete={onDelete} />
        </QueryClientProvider>
      </I18nProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Request access" }));
    await waitFor(() => expect(mockApiObj.createIssueAccessRequest).toHaveBeenCalledWith("issue-1", expect.objectContaining({ requested_role: "viewer" })));
    expect(mockApiObj.getIssueAccessRequestTarget).toHaveBeenCalledWith("issue-1");
    expect(onDelete).not.toHaveBeenCalled();
    qc.clear();
  });

  it("replaces cached task content with the host fallback after denial, without firing deletion", async () => {
    const qc = createTestQueryClient();
    qc.setQueryData(["issues", "ws-1", "detail", "issue-1"], mockIssue);
    mockApiObj.getIssue.mockRejectedValue(new ApiError("denied", 403, "Forbidden"));
    const onDelete = vi.fn();
    render(
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <QueryClientProvider client={qc}>
          <IssueDetail issueId="issue-1" onDelete={onDelete} notFoundFallback={<p>Request task access</p>} />
        </QueryClientProvider>
      </I18nProvider>,
    );
    expect(await screen.findByText("Request task access")).toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();
    qc.clear();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    contentEditorMounts.count = 0;
    readonlyContentRenders.length = 0;
    descriptionSelectionAction.current = undefined;
    mockViewport.isMobile = false;
    // Default: issue loads successfully
    mockApiObj.getIssue.mockResolvedValue(mockIssue);
    // /timeline returns the entries flat in chronological order (oldest first).
    mockApiObj.listTimeline.mockResolvedValue(mockTimeline);
    mockApiObj.listIssueReactions.mockResolvedValue([]);
    mockApiObj.listIssueSubscribers.mockResolvedValue([]);
    mockApiObj.listChildIssues.mockResolvedValue({ issues: [] });
    mockApiObj.getChildIssueProgress.mockResolvedValue({ progress: [] });
    mockApiObj.getAgentTaskSnapshot.mockResolvedValue([]);
    mockApiObj.getWorkspaceWorkingAgents.mockResolvedValue([]);
    mockApiObj.listProperties.mockResolvedValue({ properties: [], total: 0 });
    mockApiObj.listIssues.mockResolvedValue({ issues: [], total: 0 });
    mockApiObj.getActiveTasksForIssue.mockResolvedValue({ tasks: [] });
    mockApiObj.listTasksByIssue.mockResolvedValue([]);
    mockApiObj.listTaskMessages.mockResolvedValue([]);
    mockApiObj.rerunIssue.mockResolvedValue({ id: "task-rerun" });
    mockApiObj.listMembers.mockResolvedValue([
      { user_id: "user-1", name: "Test User", email: "test@test.com", role: "admin" },
    ]);
    mockApiObj.listAgents.mockResolvedValue([]);
    // Reset project mock — individual tests override per case. Default fixture
    // has project_id: null so getProject is not invoked.
    mockApiObj.getProject.mockReset();
    mockApiObj.listProjects.mockResolvedValue({ projects: [] });
  });

  it("does not fetch the workspace list on detail mount or realtime refresh", async () => {
    const { queryClient } = renderIssueDetail();
    await screen.findByText("Started working on this");
    const reads = mockApiObj.getIssue.mock.calls.length;
    await act(() => refetchIssueUpdateHints(queryClient, "ws-1", new Set(["issue-1"])));
    expect(mockApiObj.getIssue.mock.calls.length).toBeGreaterThan(reads);
    expect(mockApiObj.listIssues).not.toHaveBeenCalled();
  });

  it("refreshes the task and timeline in place without clearing the comment draft", async () => {
    const { container } = renderIssueDetail();
    await screen.findByText("Started working on this");
    const refresh = screen.getByRole("button", { name: "Refresh task" });
    const composerLabel = enIssues.comment.leave_comment_placeholder;
    fireEvent.click(screen.getByRole("button", { name: composerLabel }));
    const composer = await screen.findByPlaceholderText(composerLabel);
    fireEvent.change(composer, { target: { value: "Unsent comment" } });
    const scrollRoot = container.querySelector<HTMLElement>("[data-tab-scroll-root]")!;
    scrollRoot.scrollTop = 150;

    mockApiObj.getIssue.mockResolvedValue({ ...mockIssue, title: "Updated by someone else" });
    let resolveTimeline!: (entries: TimelineEntry[]) => void;
    mockApiObj.listTimeline.mockReturnValueOnce(new Promise<TimelineEntry[]>((resolve) => {
      resolveTimeline = resolve;
    }));
    mockApiObj.listTimeline.mockClear();
    fireEvent.click(refresh);
    expect(refresh).toBeDisabled();
    fireEvent.click(refresh);
    expect(mockApiObj.listTimeline).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("link", { name: "TES-1 Updated by someone else" })).toBeVisible();
    expect(refresh).toBeDisabled();

    await act(async () => resolveTimeline([
      ...mockTimeline,
      { ...mockTimeline[0]!, id: "new-comment", content: "Comment added elsewhere" },
    ]));
    expect(await screen.findByText("Comment added elsewhere")).toBeVisible();
    expect(refresh).toBeEnabled();
    expect(screen.getByDisplayValue("Unsent comment")).toBe(composer);
    expect(scrollRoot.scrollTop).toBe(150);
    expect(mockApiObj.createComment).not.toHaveBeenCalled();
  });

  it("keeps loaded task content visible when refresh fails and allows retry", async () => {
    renderIssueDetail();
    await screen.findByText("Started working on this");
    const refresh = screen.getByRole("button", { name: "Refresh task" });

    mockApiObj.getIssue.mockRejectedValueOnce(new Error("Network unavailable"));
    fireEvent.click(refresh);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't refresh the task. Try again."));
    expect(screen.getByRole("link", { name: "TES-1 Implement authentication" })).toBeVisible();
    expect(refresh).toBeEnabled();

    mockApiObj.getIssue.mockResolvedValue({ ...mockIssue, title: "Refreshed on retry" });
    fireEvent.click(refresh);
    expect(await screen.findByRole("link", { name: "TES-1 Refreshed on retry" })).toBeVisible();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("opens source-context creation from both a root comment and a reply", async () => {
    mockApiObj.listTimeline.mockResolvedValue([
      { ...mockTimeline[0], id: "source-root", parent_id: null },
      { ...mockTimeline[1], id: "source-reply", parent_id: "source-root" },
    ]);
    const { container } = renderIssueDetail();
    await screen.findByText("Started working on this");

    const menuButton = (commentId: string) => Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-label="Comment actions"]'),
    )
      .find((button): button is HTMLButtonElement => button?.closest("[id^='comment-']")?.id === `comment-${commentId}`);
    await waitFor(() => expect(menuButton("source-root")).toBeTruthy());
    await waitFor(() => expect(menuButton("source-reply")).toBeTruthy());

    fireEvent.click(menuButton("source-root")!);
    const branchAction = await screen.findByText("Create sub-issue from here");
    expect(branchAction.closest('[role="menuitem"]')?.querySelector(".lucide-message-square-plus")).toBeInTheDocument();
    fireEvent.click(branchAction);
    expect(mockOpenModal).toHaveBeenLastCalledWith("quick-create-issue", expect.objectContaining({
      anchor_comment_id: "source-root",
      parent_issue_id: "issue-1",
    }));

    fireEvent.click(menuButton("source-reply")!);
    fireEvent.click(await screen.findByText("Create sub-issue from here"));
    expect(mockOpenModal).toHaveBeenLastCalledWith("quick-create-issue", expect.objectContaining({
      anchor_comment_id: "source-reply",
      parent_issue_id: "issue-1",
    }));
  });

  it("does not offer source-context creation for system comments", async () => {
    mockApiObj.listTimeline.mockResolvedValue([{
      ...mockTimeline[0],
      id: "system-comment",
      comment_type: "system",
    }]);
    const { container } = renderIssueDetail();
    await screen.findByText("Started working on this");

    const menuButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-label="Comment actions"]'),
    ).find((button) => button.closest("[id^='comment-']")?.id === "comment-system-comment");
    expect(menuButton).toBeTruthy();
    fireEvent.click(menuButton!);

    expect(screen.queryByText("Create sub-issue from here")).not.toBeInTheDocument();
  });

  it("shows loading skeleton while data is loading", () => {
    // Make the API hang to keep loading state
    mockApiObj.getIssue.mockReturnValue(new Promise(() => {}));
    renderIssueDetail();

    expect(
      screen.getAllByRole("generic").some((el) => el.getAttribute("data-slot") === "skeleton"),
    ).toBe(true);
  });

  it("gives the skeleton the same horizontal gutters as the loaded column", async () => {
    // The skeleton is the loaded column's stand-in, so a gutter change has to
    // land on both or the column jumps sideways at the moment the issue
    // arrives. Horizontal only: the loaded column also reserves the chat
    // launcher's corner at its bottom, which the skeleton has no scroll to
    // reach.
    const horizontalGutters = (el: Element | null) =>
      (el?.className ?? "")
        .split(/\s+/)
        .filter((cls) => /(^|:)px-/.test(cls))
        .sort();

    mockApiObj.getIssue.mockReturnValue(new Promise(() => {}));
    const loadingRender = renderIssueDetail();
    const skeletonGutters = horizontalGutters(
      loadingRender.container.querySelector(".max-w-4xl"),
    );
    loadingRender.unmount();

    mockApiObj.getIssue.mockResolvedValue(mockIssue);
    const { container } = renderIssueDetail();
    await waitFor(() => {
      expect(screen.getByText("Implement authentication")).toBeInTheDocument();
    });

    // Non-empty guard: without it a renamed column class passes vacuously.
    expect(skeletonGutters.length).toBeGreaterThan(0);
    expect(skeletonGutters).toEqual(
      horizontalGutters(container.querySelector(".max-w-4xl")),
    );
  });

  it("renders comment bodies without Base UI collapsible panels", async () => {
    const { container } = renderIssueDetail();

    await screen.findByText("Started working on this");

    expect(
      container.querySelector('[data-slot="collapsible-content"]'),
    ).toBeNull();
  });

  it("renders issue title and description after loading", async () => {
    renderIssueDetail();

    // The description is the one eager editor: keeping one renderer avoids the
    // layout jump caused by swapping a long react-markdown tree for ProseMirror.
    // Title and comment/reply composers remain readonly-first.
    expect(await screen.findByDisplayValue("Add JWT auth to the backend")).toBeInTheDocument();
    expect(screen.getByText("Implement authentication")).toBeInTheDocument();
    expect(screen.queryByTestId("title-editor")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("rich-text-editor")).toHaveLength(1);
    expect(contentEditorMounts.count).toBe(1);
  });

  it("renders archived issues read-only while keeping the comment composer", async () => {
    mockApiObj.getIssue.mockResolvedValue({
      ...mockIssue,
      archived_at: "2026-08-27T00:00:00Z",
    });

    renderIssueDetail();

    expect(await screen.findByText("Implement authentication")).toBeInTheDocument();
    expect(screen.getByText("Add JWT auth to the backend")).toBeInTheDocument();
    expect(screen.queryByTestId("rich-text-editor")).not.toBeInTheDocument();
    expect(screen.queryByTestId("title-editor")).not.toBeInTheDocument();
    expect(screen.getByTestId("comment-composer-shell")).toBeInTheDocument();
  });

  it("reconciles a cached list snapshot so source context appears on first entry", async () => {
    const sourceContext: NonNullable<Issue["source_context"]> = {
      id: "context-1",
      version: 1,
      usage: "read_only_historical_background",
      captured_at: "2026-08-21T12:00:00Z",
      display_state: "unchanged",
      source_issue_state: "unchanged",
      comment_thread_state: "unchanged",
      anchor_comment_state: "available",
      can_open_current_source: true,
      current_source: {
        issue_id: "source-issue",
        anchor_comment_id: "source-comment",
        identifier: "TES-7",
      },
      source_author_state: [],
      snapshot: {
        version: 1,
        captured_by_user_id: "user-1",
        captured_at: "2026-08-21T12:00:00Z",
        source_issue: {
          id: "source-issue",
          identifier: "TES-7",
          number: 7,
          title: "Source issue",
          description: "Source description",
          created_at: "2026-08-20T00:00:00Z",
          updated_at: "2026-08-21T00:00:00Z",
          revision: 2,
          attachments: [],
        },
        anchor_comment_id: "source-comment",
        comment_thread: [
          {
            id: "source-comment",
            parent_id: null,
            type: "comment",
            content: "Source comment",
            author: { type: "member", id: "user-1", name: "Test User" },
            created_at: "2026-08-21T01:00:00Z",
            updated_at: "2026-08-21T01:00:00Z",
            revision: 1,
            attachments: [],
          },
        ],
      },
    };
    const cachedWithoutDetailOnlyContext: Issue = {
      ...mockIssue,
      parent_issue_id: "source-issue",
    };
    const authoritativeDetail: Issue = {
      ...cachedWithoutDetailOnlyContext,
      source_context: sourceContext,
    };
    const parentIssue: Issue = {
      ...mockIssue,
      id: "source-issue",
      identifier: "TES-7",
      number: 7,
      title: "Source issue",
      parent_issue_id: null,
    };
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    queryClient.setQueryData(
      ["issues", "ws-1", "detail", "issue-1"],
      cachedWithoutDetailOnlyContext,
    );
    mockApiObj.getIssue.mockImplementation((issueId: string) =>
      Promise.resolve(issueId === "source-issue" ? parentIssue : authoritativeDetail),
    );

    render(
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <QueryClientProvider client={queryClient}>
          <IssueDetail issueId="issue-1" />
        </QueryClientProvider>
      </I18nProvider>,
    );

    const snapshotAction = await screen.findByRole("button", { name: "Context snapshot" });
    const summary = snapshotAction.closest<HTMLElement>('[data-slot="source-context-summary"]');
    expect(summary).toHaveTextContent("Sub-issue of");
    expect(within(summary!).getByRole("link", { name: "TES-7 Source issue" })).toBeInTheDocument();
    // The summary replaces the plain parent row rather than adding a second one.
    expect(screen.getAllByText("Sub-issue of")).toHaveLength(1);
    expect(screen.queryByText(/From TES-7/)).not.toBeInTheDocument();
    expect(mockApiObj.getIssue).toHaveBeenCalledWith("issue-1");
  });

  it("opts the description editor into the unmount flush", async () => {
    // Closing the issue modal must save the description the user last saw —
    // ContentEditor drops pending debounced updates on unmount by default
    // (so cancelled comment drafts aren't resurrected), and only this
    // explicit opt-in keeps a paste-then-close from losing the image
    // markdown and its attachment_ids bind (MUL-3254). The flush behavior
    // itself is covered in content-editor.test.tsx; this pins the wiring.
    renderIssueDetail();

    const description = await screen.findByDisplayValue("Add JWT auth to the backend");
    expect(description).toHaveAttribute("data-flush-on-unmount", "true");
  });

  it("remounts the eager description on issue switch without carrying stale content", async () => {
    // The web route reuses IssueDetail across issues. The keyed description
    // editor must remount atomically for the new issue while the title remains
    // on its cheap stand-in.
    const queryClient = createTestQueryClient();
    const issue2 = {
      ...mockIssue,
      id: "issue-2",
      title: "Second issue",
      description: "Second description",
    };
    // The cache seed marks the data stale, so the query refetches in the
    // background — getIssue must answer per-id or the refetch would clobber
    // issue-2 with issue-1's payload.
    mockApiObj.getIssue.mockImplementation((issueId: string) =>
      Promise.resolve(issueId === "issue-2" ? issue2 : mockIssue),
    );
    // Pre-seed issue-2 so its first render skips the loading skeleton.
    queryClient.setQueryData(["issues", "ws-1", "detail", "issue-2"], issue2);
    const ui = (issueId: string) => (
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <QueryClientProvider client={queryClient}>
          <IssueDetail issueId={issueId} />
        </QueryClientProvider>
      </I18nProvider>
    );
    const { rerender } = render(ui("issue-1"));

    await screen.findByDisplayValue("Add JWT auth to the backend");
    const mountsBeforeSwitch = contentEditorMounts.count;

    rerender(ui("issue-2"));

    expect(await screen.findByDisplayValue("Second description")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("Add JWT auth to the backend")).not.toBeInTheDocument();
    expect(screen.queryByTestId("title-editor")).not.toBeInTheDocument();
    expect(contentEditorMounts.count).toBe(mountsBeforeSwitch + 1);
  });

  it("renders the issue title leaf as a link to the issue detail page", async () => {
    renderIssueDetail();

    // The breadcrumb leaf is the whole "identifier + title" string wrapped in a
    // single link to the issue's own detail route (used to open the full page
    // from the inline Inbox pane). A bare issue has no ancestor crumbs.
    const leaf = await screen.findByText("TES-1 Implement authentication");
    expect(leaf.closest("a")).toHaveAttribute("href", "/test/issues/issue-1");
  });

  it("omits the project breadcrumb segment when the issue has no project_id", async () => {
    // Default fixture has project_id: null.
    renderIssueDetail();

    // Leaf renders once loaded; a bare issue has no ancestor crumbs at all.
    await screen.findByText("TES-1 Implement authentication");

    // Project is never fetched and no project crumb appears.
    expect(mockApiObj.getProject).not.toHaveBeenCalled();
    expect(screen.queryByText("Marketing site refresh")).not.toBeInTheDocument();
  });

  it("renders the project breadcrumb segment when the issue belongs to a project", async () => {
    mockApiObj.getIssue.mockResolvedValue({ ...mockIssue, project_id: "p-1" });
    mockApiObj.getProject.mockResolvedValue({
      id: "p-1",
      workspace_id: "ws-1",
      title: "Marketing site refresh",
      description: null,
      icon: "🚀",
      status: "in_progress",
      priority: "none",
      lead_type: null,
      lead_id: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      issue_count: 0,
      done_count: 0,
      resource_count: 0,
    });

    renderIssueDetail();

    const projectLink = await screen.findByText("Marketing site refresh");
    // The whole project segment is a single AppLink pointing at the project
    // detail route under the active workspace slug.
    expect(projectLink.closest("a")).toHaveAttribute("href", "/test/projects/p-1");
  });

  it("uses the task project summary without requesting inaccessible project details or resources", async () => {
    mockApiObj.getIssue.mockResolvedValue({ ...mockIssue, project_id: "p-hidden",
      project_summary: { id: "p-hidden", title: "Task-only project", icon: null },
    });
    mockApiObj.getProject.mockRejectedValue(new ApiError("denied", 403, "Forbidden"));
    renderIssueDetail();
    await screen.findByText("TES-1 Implement authentication");
    expect(await screen.findByText("Task-only project")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("project-picker")).toBeDisabled());
    expect(mockApiObj.getProject).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: "Task-only project" })).not.toBeInTheDocument();
    expect(screen.getByTestId("local-directory-hint")).not.toHaveAttribute("data-project-id");
  });

  it("reuses the accessible project list for navigation and project controls", async () => {
    const project = { id: "p-visible", title: "Accessible project", icon: null };
    mockApiObj.getIssue.mockResolvedValue({ ...mockIssue, project_id: project.id, project_summary: project });
    mockApiObj.listProjects.mockResolvedValue({ projects: [project] });
    renderIssueDetail();
    expect(await screen.findByRole("link", { name: "Accessible project" })).toHaveAttribute("href", "/test/projects/p-visible");
    expect(screen.getByTestId("project-picker")).not.toBeDisabled();
    expect(screen.getByTestId("local-directory-hint")).toHaveAttribute("data-project-id", "p-visible");
    expect(mockApiObj.getProject).not.toHaveBeenCalled();
  });

  it.each([true, false])("resolves historical activity identity from the timeline projection when present=%s", async (projected) => {
    mockApiObj.listTimeline.mockResolvedValue([{
      type: "activity", id: "activity-history", actor_type: "agent",
      actor_id: projected ? "outside-directory" : "agent-1",
      ...(projected ? { actor_name: "Historical agent", actor_avatar_url: "https://example.com/agent.png" } : {}),
      action: "task_completed", details: {}, created_at: "2026-01-18T00:00:00Z",
    }]);
    renderIssueDetail();
    expect(await screen.findByText(projected ? "Historical agent" : "Claude Agent")).toBeInTheDocument();
    if (projected) {
      const avatar = screen.getAllByTestId("actor-avatar").find((element) => element.dataset.name === "Historical agent");
      expect(avatar).toHaveAttribute("data-avatar-url", "https://example.com/agent.png");
      expect(avatar).toHaveAttribute("data-profile-requires-directory-entry", "true");
    }
  });

  it("renders properties sidebar with all core rows plus set optional rows", async () => {
    renderIssueDetail();

    await waitFor(() => {
      expect(screen.getByText("Properties")).toBeInTheDocument();
    });

    // Core rows — always rendered regardless of whether the issue has a value.
    expect(screen.getByText("Status")).toBeInTheDocument();
    expect(screen.getByText("Assignee")).toBeInTheDocument();
    // "Project" appears twice (row label + picker stub), so disambiguate by id.
    expect(screen.getByTestId("project-picker")).toBeInTheDocument();
    // priority="high" + due_date are set in the fixture, so both optional rows show.
    expect(screen.getByText("Priority")).toBeInTheDocument();
    expect(screen.getByText("Due date")).toBeInTheDocument();
    // No labels are attached in the fixture — the Labels optional row
    // must stay hidden by default.
    expect(screen.queryByText("Labels")).not.toBeInTheDocument();
    // Parent issue lives in its own section and only renders when the
    // issue actually has a parent — the fixture has none.
    expect(screen.queryByText("Parent issue")).not.toBeInTheDocument();
    // The "+ Add property" affordance is always offered while any
    // optional field is still hidden.
    expect(screen.getByText("Add property")).toBeInTheDocument();
  });

  it("hides every optional property row when none are set", async () => {
    // Override the default fixture: nothing optional set.
    mockApiObj.getIssue.mockResolvedValue({
      ...mockIssue,
      priority: "none",
      start_date: null,
      due_date: null,
    });

    renderIssueDetail();

    await waitFor(() => {
      expect(screen.getByText("Properties")).toBeInTheDocument();
    });

    expect(screen.queryByText("Priority")).not.toBeInTheDocument();
    expect(screen.queryByText("Due date")).not.toBeInTheDocument();
    expect(screen.queryByText("Labels")).not.toBeInTheDocument();
    // Project stays as a core row regardless of value.
    expect(screen.getByTestId("project-picker")).toBeInTheDocument();
    // No parent → no standalone Parent issue section either.
    expect(screen.queryByText("Parent issue")).not.toBeInTheDocument();
    expect(screen.getByText("Add property")).toBeInTheDocument();
  });

  it("uses a non-resizable layout with the sidebar sheet closed by default on mobile", async () => {
    mockViewport.isMobile = true;

    renderIssueDetail();

    await waitFor(() => {
      expect(screen.getByText("Implement authentication")).toBeInTheDocument();
    });

    expect(screen.queryByTestId("panel-group")).not.toBeInTheDocument();
    expect(screen.queryByText("Properties")).not.toBeInTheDocument();
  });

  it("initializes ordinary conversation entry at the last virtual row", async () => {
    timelineLandings.length = 0;
    renderIssueDetail();
    await screen.findByTestId("virtuoso-mock");
    expect(timelineLandings).toContainEqual({ index: "LAST", align: "end" });
  });

  it("keeps the virtualizer's initial landing stable across page rerenders", async () => {
    timelineRenderLandings.length = 0;
    const { queryClient } = renderIssueDetail();
    await screen.findByTestId("virtuoso-mock");
    await act(async () => { await queryClient.invalidateQueries(); });
    expect(timelineRenderLandings.length).toBeGreaterThan(1);
    expect(timelineRenderLandings.every((landing) =>
      JSON.stringify(landing) === JSON.stringify({ index: "LAST", align: "end" }),
    )).toBe(true);
  });

  it("keeps activity-only tasks at the title", async () => {
    timelineLandings.length = 0;
    mockApiObj.listTimeline.mockResolvedValue([{
      type: "activity", id: "status-only", actor_type: "member", actor_id: "user-1",
      action: "status_changed", details: { from: "todo", to: "in_progress" },
      created_at: "2026-01-18T00:00:00Z",
    }]);
    renderIssueDetail();
    await screen.findByTestId("virtuoso-mock");
    expect(timelineLandings.length).toBeGreaterThan(0);
    expect(timelineLandings.every((landing) => landing === 0)).toBe(true);
  });

  it("waits for delayed standalone runs before initializing the timeline", async () => {
    timelineLandings.length = 0;
    mockApiObj.listTimeline.mockResolvedValue([]);
    let resolveTasks!: (tasks: AgentTask[]) => void;
    mockApiObj.listTasksByIssue.mockReturnValue(new Promise<AgentTask[]>((resolve) => { resolveTasks = resolve; }));
    renderIssueDetail();
    await screen.findByText("Implement authentication");
    expect(screen.queryByTestId("virtuoso-mock")).not.toBeInTheDocument();
    await act(async () => resolveTasks([{
      id: "ba2e8d1c-7f9b-4e2a-9c1d-123456789abc", agent_id: "agent-1", runtime_id: "runtime-1", issue_id: "issue-1",
      status: "completed", priority: 0, created_at: "2026-01-16T00:00:00Z", started_at: null, dispatched_at: null,
      completed_at: "2026-01-16T00:01:00Z", result: null, error: null, delivered_comment_ids: [],
    }]));
    await screen.findByTestId("virtuoso-mock");
    expect(timelineLandings).toContainEqual({ index: "LAST", align: "end" });
  });

  it("still initializes when the task query fails", async () => {
    mockApiObj.listTasksByIssue.mockRejectedValue(new Error("Tasks unavailable"));
    renderIssueDetail();
    await screen.findByTestId("virtuoso-mock");
  });

  it("lands a deep link after a delayed task query makes the flat timeline ready", async () => {
    let resolveTasks!: (tasks: AgentTask[]) => void;
    mockApiObj.listTasksByIssue.mockReturnValue(new Promise<AgentTask[]>((resolve) => { resolveTasks = resolve; }));
    const { container } = renderIssueDetailWithHighlight("comment-1");
    await screen.findByText("Implement authentication");
    expect(container.querySelector("#comment-comment-1")).toBeNull();
    await act(async () => resolveTasks([]));
    await waitFor(() => expect(
      hasHighlightedCommentBackground(container.querySelector("#comment-comment-1")),
    ).toBe(true));
  });

  it("preserves the flat deep-link position when switching to virtualization", async () => {
    timelineLandings.length = 0;
    timelineOffsets.length = 0;
    const { rerender, queryClient, container } = renderIssueDetailWithHighlight("comment-1");
    await waitFor(() => expect(container.querySelector("#comment-comment-1")).not.toBeNull());
    const scrollRoot = container.querySelector<HTMLElement>('[data-tab-scroll-root="main:issue-1"]')!;
    scrollRoot.dispatchEvent(new Event("wheel"));
    scrollRoot.scrollTop = 320;
    const flat = container.querySelector("[data-flat-issue-timeline]")!;
    vi.spyOn(flat.children[0]!, "getBoundingClientRect").mockReturnValue({
      top: -80, bottom: 200, height: 280,
      left: 0, right: 600, width: 600, x: 0, y: -80, toJSON: () => ({}),
    });
    rerender(
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <QueryClientProvider client={queryClient}>
          <IssueDetail issueId="issue-1" />
        </QueryClientProvider>
      </I18nProvider>,
    );
    await screen.findByTestId("virtuoso-mock");
    expect(timelineLandings).toEqual([{ index: 0, align: "start", offset: 80 }]);
    expect(timelineOffsets).toEqual([undefined]);
  });

  it("pins the comment composer to the scroll viewport on a wide screen", async () => {
    const { container } = renderIssueDetail();

    await waitFor(() => {
      expect(screen.getByText("Implement authentication")).toBeInTheDocument();
    });

    // `bottom-0` is unique to the composer wrapper — the sticky affordances
    // inside the timeline (comment headers, resolve bars) all pin to `top-0`.
    expect(container.querySelector(".sticky.bottom-0")).not.toBeNull();
  });

  it("lets the composer ride the end of the timeline on mobile", async () => {
    // A pinned composer on a phone sits on the chat launcher's corner at every
    // scroll position, and the part it covers is its own send button.
    mockViewport.isMobile = true;

    const { container } = renderIssueDetail();

    await waitFor(() => {
      expect(screen.getByText("Implement authentication")).toBeInTheDocument();
    });

    expect(container.querySelector(".sticky.bottom-0")).toBeNull();
  });

  it("realigns after Virtuoso measures the newly posted row", async () => {
    mockApiObj.createComment.mockResolvedValue({
      id: "comment-new",
      issue_id: "issue-1",
      content: "A new update",
      author_type: "member",
      author_id: "user-1",
      parent_id: null,
      type: "comment",
      created_at: "2026-08-13T00:00:00Z",
      updated_at: "2026-08-13T00:00:00Z",
    });
    renderIssueDetail();

    await screen.findByText("Implement authentication");
    fireEvent.click(screen.getByTestId("comment-composer-shell"));
    const editor = await screen.findByPlaceholderText("Leave a comment...");
    fireEvent.change(editor, { target: { value: "A new update" } });
    const composer = editor.closest<HTMLElement>("[aria-busy], .relative.flex.flex-col.rounded-lg")!;
    fireEvent.click(within(composer).getByRole("button", { name: "Send" }));

    expect(scrollToIndexSpy).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(scrollToIndexSpy).toHaveBeenCalledTimes(2);
    });
    expect(scrollToIndexSpy).toHaveBeenNthCalledWith(1, { index: 2, align: "end", offset: 0 });
    expect(scrollToIndexSpy).toHaveBeenNthCalledWith(2, { index: 2, align: "end", offset: 0 });
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
  });

  it("reserves the chat launcher's corner at the end of the mobile scroll", async () => {
    mockViewport.isMobile = true;

    const { container } = renderIssueDetail();

    await waitFor(() => {
      expect(screen.getByText("Implement authentication")).toBeInTheDocument();
    });

    // Unpinned, the composer lands in that corner once the reader reaches the
    // bottom, so the column has to end above the launcher rather than under it.
    expect(container.querySelector(".max-md\\:pb-chat-launcher")).not.toBeNull();
  });

  it("hides metadata content from the sidebar and shows a button when the bag has keys", async () => {
    // Metadata is agent-facing; the sidebar only exposes a button that opens
    // the raw JSON on demand. Keys are NOT rendered inline anywhere.
    mockApiObj.getIssue.mockResolvedValue({
      ...mockIssue,
      metadata: {
        pr_url: "https://example.com/pr/1",
        pipeline_status: "running",
      },
    });

    renderIssueDetail();

    await waitFor(() => {
      // Trigger label includes a "· N" count so users can see payload size
      // before clicking — accept any count via regex.
      expect(screen.getByRole("button", { name: /^Metadata\b/ })).toBeInTheDocument();
    });

    // Key names are not rendered in the sidebar prior to opening the dialog.
    expect(screen.queryByText("pr_url")).not.toBeInTheDocument();
    expect(screen.queryByText("pipeline_status")).not.toBeInTheDocument();
  });

  it("opens a dialog with formatted JSON when the Metadata button is clicked", async () => {
    mockApiObj.getIssue.mockResolvedValue({
      ...mockIssue,
      metadata: {
        pr_url: "https://example.com/pr/1",
        pipeline_status: "running",
      },
    });

    renderIssueDetail();

    const button = await screen.findByRole("button", { name: /^Metadata\b/ });
    fireEvent.click(button);

    // The dialog renders a <pre> containing the formatted JSON; checking the
    // exact serialized payload also verifies the indent / structure.
    const expected = JSON.stringify(
      { pr_url: "https://example.com/pr/1", pipeline_status: "running" },
      null,
      2,
    );
    await waitFor(() => {
      const pre = document.querySelector("pre");
      expect(pre).not.toBeNull();
      expect(pre!.textContent).toBe(expected);
    });
  });

  it("hides the Metadata button entirely when the bag is empty", async () => {
    // Default fixture already has metadata: {}, asserted explicitly here.
    renderIssueDetail();

    await waitFor(() => {
      expect(screen.getByText("Details")).toBeInTheDocument();
    });

    expect(screen.queryByRole("button", { name: /^Metadata\b/ })).not.toBeInTheDocument();
  });

  it("renders Details section with Created by and dates", async () => {
    renderIssueDetail();

    await waitFor(() => {
      expect(screen.getByText("Details")).toBeInTheDocument();
    });

    expect(screen.getByText("Created by")).toBeInTheDocument();
    expect(screen.getByText("Created")).toBeInTheDocument();
    expect(screen.getByText("Updated")).toBeInTheDocument();
  });

  // Details is creator + immutable timestamps, so it ranks below the
  // execution log, which is what people actually open the sidebar for.
  it("orders the Details section after the execution log", async () => {
    mockApiObj.listTasksByIssue.mockResolvedValue([
      {
        id: "task-past",
        agent_id: "agent-1",
        runtime_id: "runtime-1",
        issue_id: "issue-1",
        status: "completed",
        priority: 0,
        dispatched_at: null,
        started_at: "2026-06-08T08:00:00Z",
        completed_at: "2026-06-08T08:05:00Z",
        result: null,
        error: null,
        created_at: "2026-06-08T08:00:00Z",
        trigger_summary: "Started from comment",
      },
    ]);

    renderIssueDetail();

    const executionLog = await screen.findByText("Execution log");
    const details = screen.getByText("Details");

    // DOCUMENT_POSITION_FOLLOWING: Details comes after the execution log.
    expect(
      executionLog.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows 'not found' message when issue does not exist", async () => {
    mockApiObj.getIssue.mockRejectedValue(new Error("Not found"));

    renderIssueDetail("nonexistent-id");

    await waitFor(() => {
      expect(
        // 2026-09-20 coder(lq): Read the copy from the bundle so a renamed
        // not-found message cannot leave this assertion stale again.
        screen.getByText(enIssues.detail.not_found),
      ).toBeInTheDocument();
    });
  });

  it("shows 'Back' button when issue is not found and no onDelete prop", async () => {
    mockApiObj.getIssue.mockRejectedValue(new Error("Not found"));

    renderIssueDetail("nonexistent-id");

    await waitFor(() => {
      expect(screen.getByText("Back")).toBeInTheDocument();
    });
  });

  it("renders Activity section header", async () => {
    renderIssueDetail();

    await waitFor(() => {
      expect(screen.getAllByText("Activity").length).toBeGreaterThanOrEqual(1);
    });
  });

  it("renders comments from timeline", async () => {
    renderIssueDetail();

    await waitFor(() => {
      expect(screen.getByText("Started working on this")).toBeInTheDocument();
    });

    expect(screen.getByText("I can help with this")).toBeInTheDocument();
  });

  it("reruns the source task from an agent failure comment", async () => {
    mockApiObj.listTimeline.mockResolvedValue([
      ...mockTimeline,
      {
        type: "comment",
        id: "comment-failed-task",
        actor_type: "agent",
        actor_id: "agent-1",
        content: "API Error: 500 Internal server error",
        parent_id: null,
        created_at: "2026-01-18T00:00:00Z",
        updated_at: "2026-01-18T00:00:00Z",
        comment_type: "system",
        source_task_id: "task-failed",
      },
    ]);

    renderIssueDetail();

    await screen.findByText("API Error: 500 Internal server error");
    fireEvent.click(screen.getByRole("button", { name: "Retry task" }));

    await waitFor(() => {
      expect(mockApiObj.rerunIssue).toHaveBeenCalledWith("issue-1", "task-failed");
    });
  });

  it("does not show retry for child-done system comments", async () => {
    mockApiObj.listTimeline.mockResolvedValue([
      ...mockTimeline,
      {
        type: "comment",
        id: "comment-child-done",
        actor_type: "system",
        actor_id: "00000000-0000-0000-0000-000000000000",
        content: "Sub-issue MUL-123 is done.",
        parent_id: null,
        created_at: "2026-01-18T00:00:00Z",
        updated_at: "2026-01-18T00:00:00Z",
        comment_type: "system",
      },
    ]);

    renderIssueDetail();

    await screen.findByText("Sub-issue MUL-123 is done.");
    expect(screen.queryByRole("button", { name: "Retry task" })).not.toBeInTheDocument();
  });

  it("does not show retry for successful agent task comments", async () => {
    mockApiObj.listTimeline.mockResolvedValue([
      ...mockTimeline,
      {
        type: "comment",
        id: "comment-successful-task",
        actor_type: "agent",
        actor_id: "agent-1",
        content: "Finished the requested work.",
        parent_id: null,
        created_at: "2026-01-18T00:00:00Z",
        updated_at: "2026-01-18T00:00:00Z",
        comment_type: "comment",
        source_task_id: "task-success",
      },
    ]);

    renderIssueDetail();

    await screen.findByText("Finished the requested work.");
    expect(screen.queryByRole("button", { name: "Retry task" })).not.toBeInTheDocument();
  });

  it("does not show retry for agent system comments without a source task", async () => {
    mockApiObj.listTimeline.mockResolvedValue([
      ...mockTimeline,
      {
        type: "comment",
        id: "comment-agent-system",
        actor_type: "agent",
        actor_id: "agent-1",
        content: "System coordination update.",
        parent_id: null,
        created_at: "2026-01-18T00:00:00Z",
        updated_at: "2026-01-18T00:00:00Z",
        comment_type: "system",
      },
    ]);

    renderIssueDetail();

    await screen.findByText("System coordination update.");
    expect(screen.queryByRole("button", { name: "Retry task" })).not.toBeInTheDocument();
  });

  it("collapses non-trailing activity blocks and expands the last one by default", async () => {
    // Timeline shape:
    //   [activities: status_changed, priority_changed] ← block A (older)
    //   [comment-1]
    //   [activities: due_date_changed]                  ← block B (latest)
    // Block A should be collapsed; block B should be expanded.
    mockApiObj.listTimeline.mockResolvedValue([
      {
        type: "activity",
        id: "act-1",
        actor_type: "member",
        actor_id: "user-1",
        action: "status_changed",
        details: { from: "todo", to: "in_progress" },
        created_at: "2026-01-16T00:00:00Z",
      },
      {
        type: "activity",
        id: "act-2",
        actor_type: "member",
        actor_id: "user-1",
        action: "priority_changed",
        details: { from: "low", to: "high" },
        created_at: "2026-01-16T01:00:00Z",
      },
      {
        type: "comment",
        id: "comment-1",
        actor_type: "member",
        actor_id: "user-1",
        content: "Talking it through",
        parent_id: null,
        created_at: "2026-01-17T00:00:00Z",
        updated_at: "2026-01-17T00:00:00Z",
        comment_type: "comment",
      },
      {
        type: "activity",
        id: "act-3",
        actor_type: "member",
        actor_id: "user-1",
        action: "due_date_changed",
        details: { to: "2026-02-01T00:00:00Z" },
        created_at: "2026-01-18T00:00:00Z",
      },
    ] as TimelineEntry[]);

    renderIssueDetail();

    // Latest block (single activity) is expanded — its rendered text is visible.
    await waitFor(() => {
      expect(screen.getByText(/set due date to/i)).toBeInTheDocument();
    });

    // Older block is collapsed: shows the summary, hides the individual entries.
    expect(screen.getByText("2 activities")).toBeInTheDocument();
    expect(screen.queryByText(/changed status/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/changed priority/i)).not.toBeInTheDocument();

    // Clicking the summary expands the older block.
    fireEvent.click(screen.getByText("2 activities"));
    await waitFor(() => {
      expect(screen.getByText(/changed status/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/changed priority/i)).toBeInTheDocument();
  });

  it("renders activity rows with unknown status values without crashing", async () => {
    mockApiObj.listTimeline.mockResolvedValue([
      {
        type: "activity",
        id: "act-unknown-status",
        actor_type: "member",
        actor_id: "user-1",
        action: "status_changed",
        details: { from: "todo", to: "mystery_status" },
        created_at: "2026-01-18T00:00:00Z",
      },
    ] as TimelineEntry[]);

    renderIssueDetail();

    await waitFor(() => {
      expect(screen.getByText(/from Todo to mystery_status/i)).toBeInTheDocument();
    });
  });

  // -------------------------------------------------------------------------
  // MUL-6413 — the activity glyph is per CATEGORY, so a move into a custom
  // status drew the icon of the built-in it sits beside: "In Review → Awaiting
  // Response" repainted identically and read as though nothing had moved.
  // Colour is what carries a custom status's own identity.
  // -------------------------------------------------------------------------

  const IN_REVIEW_BUILT_IN: IssueStatusEntry = {
    id: "in_review",
    workspace_id: "ws-1",
    key: "in_review",
    name: "In Review",
    description: "",
    category: "started",
    color: "#8b5cf6",
    is_system: true,
    position: 0,
    archived_at: null,
    created_at: "",
    updated_at: "",
  };

  const AWAITING_RESPONSE: IssueStatusEntry = {
    ...IN_REVIEW_BUILT_IN,
    id: "awaiting_response",
    key: "awaiting_response",
    name: "Awaiting Response",
    color: "#ff0000",
    is_system: false,
    position: 1,
  };

  function statusChangeIcon(to: string): SVGElement {
    const row = screen.getByText(new RegExp(`to ${to}$`, "i")).closest("div")
      ?.parentElement;
    const icon = row?.querySelector("svg");
    if (!icon) throw new Error(`no status glyph for the "${to}" activity row`);
    return icon;
  }

  it("paints a status-change activity in the custom status's own colour", async () => {
    mockApiObj.listTimeline.mockResolvedValue([
      {
        type: "activity",
        id: "act-custom-status",
        actor_type: "member",
        actor_id: "user-1",
        action: "status_changed",
        details: { from: "in_review", to: "awaiting_response" },
        created_at: "2026-01-18T00:00:00Z",
      },
    ] as TimelineEntry[]);

    renderIssueDetailWithStatusCatalog([IN_REVIEW_BUILT_IN, AWAITING_RESPONSE]);

    await waitFor(() => {
      expect(
        screen.getByText(/from In Review to Awaiting Response/i),
      ).toBeInTheDocument();
    });
    expect(statusChangeIcon("Awaiting Response").style.color).toBe("rgb(255, 0, 0)");
  });

  it("leaves a built-in status-change activity on its semantic token colour", async () => {
    // The catalog seeds a colour for the built-ins too, but those are theme
    // tokens in the UI — painting the seeded hex would hard-code one theme.
    mockApiObj.listTimeline.mockResolvedValue([
      {
        type: "activity",
        id: "act-built-in-status",
        actor_type: "member",
        actor_id: "user-1",
        action: "status_changed",
        details: { from: "in_progress", to: "in_review" },
        created_at: "2026-01-18T00:00:00Z",
      },
    ] as TimelineEntry[]);

    renderIssueDetailWithStatusCatalog([IN_REVIEW_BUILT_IN, AWAITING_RESPONSE]);

    await waitFor(() => {
      expect(screen.getByText(/from In Progress to In Review/i)).toBeInTheDocument();
    });
    const icon = statusChangeIcon("In Review");
    expect(icon.style.color).toBe("");
    expect(icon.getAttribute("class")).toContain("text-success");
  });

  it("truncates the trailing activity block to the most recent 8 entries with a show-more toggle", async () => {
    // 10 activities, all in the trailing block (no comment after them, so it's
    // the trailing block by definition). Alternating action types so the
    // 2-minute coalesce window never merges consecutive entries — we end up
    // with 10 distinct rows.
    const trailingBlock: TimelineEntry[] = [
      { type: "activity", id: "act-1", actor_type: "member", actor_id: "user-1", action: "status_changed", details: { from: "todo", to: "in_progress" }, created_at: "2026-01-18T00:00:00Z" },
      { type: "activity", id: "act-2", actor_type: "member", actor_id: "user-1", action: "priority_changed", details: { from: "low", to: "medium" }, created_at: "2026-01-18T00:01:00Z" },
      { type: "activity", id: "act-3", actor_type: "member", actor_id: "user-1", action: "status_changed", details: { from: "in_progress", to: "in_review" }, created_at: "2026-01-18T00:02:00Z" },
      { type: "activity", id: "act-4", actor_type: "member", actor_id: "user-1", action: "priority_changed", details: { from: "medium", to: "high" }, created_at: "2026-01-18T00:03:00Z" },
      { type: "activity", id: "act-5", actor_type: "member", actor_id: "user-1", action: "status_changed", details: { from: "in_review", to: "done" }, created_at: "2026-01-18T00:04:00Z" },
      { type: "activity", id: "act-6", actor_type: "member", actor_id: "user-1", action: "priority_changed", details: { from: "high", to: "urgent" }, created_at: "2026-01-18T00:05:00Z" },
      { type: "activity", id: "act-7", actor_type: "member", actor_id: "user-1", action: "status_changed", details: { from: "done", to: "blocked" }, created_at: "2026-01-18T00:06:00Z" },
      { type: "activity", id: "act-8", actor_type: "member", actor_id: "user-1", action: "priority_changed", details: { from: "urgent", to: "low" }, created_at: "2026-01-18T00:07:00Z" },
      { type: "activity", id: "act-9", actor_type: "member", actor_id: "user-1", action: "status_changed", details: { from: "blocked", to: "todo" }, created_at: "2026-01-18T00:08:00Z" },
      { type: "activity", id: "act-10", actor_type: "member", actor_id: "user-1", action: "due_date_changed", details: { to: "2026-02-01T00:00:00Z" }, created_at: "2026-01-18T00:09:00Z" },
    ] as TimelineEntry[];
    mockApiObj.listTimeline.mockResolvedValue(trailingBlock);

    renderIssueDetail();

    // In the truncated default state the "N activities" collapse header
    // stays hidden — the "Show N more" link is the only control we want
    // to expose for a glance at recent activity.
    await waitFor(() => {
      expect(screen.getByText("Show 2 more activities")).toBeInTheDocument();
    });
    expect(screen.queryByText("10 activities")).not.toBeInTheDocument();

    // Only the 8 most recent entries (act-3..act-10) are rendered by default.
    // act-1 and act-2 are folded behind the show-more line.
    expect(screen.getByText(/from In Progress to In Review/i)).toBeInTheDocument(); // act-3
    expect(screen.getByText(/set due date to/i)).toBeInTheDocument(); // act-10
    expect(screen.queryByText(/from Todo to In Progress/i)).not.toBeInTheDocument(); // act-1
    expect(screen.queryByText(/from Low to Medium/i)).not.toBeInTheDocument(); // act-2

    // Clicking the toggle reveals the older entries in place and brings the
    // full "N activities" header back (so the user can fold the block).
    fireEvent.click(screen.getByText("Show 2 more activities"));
    await waitFor(() => {
      expect(screen.getByText(/from Todo to In Progress/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/from Low to Medium/i)).toBeInTheDocument();
    expect(screen.getByText(/set due date to/i)).toBeInTheDocument();
    expect(screen.getByText("10 activities")).toBeInTheDocument();
    expect(screen.queryByText(/Show \d+ more activit/i)).not.toBeInTheDocument();
  });

  it("does not show the show-more toggle when the trailing block has 8 or fewer entries", async () => {
    const trailingBlock: TimelineEntry[] = [
      { type: "activity", id: "act-1", actor_type: "member", actor_id: "user-1", action: "status_changed", details: { from: "todo", to: "in_progress" }, created_at: "2026-01-18T00:00:00Z" },
      { type: "activity", id: "act-2", actor_type: "member", actor_id: "user-1", action: "priority_changed", details: { from: "low", to: "high" }, created_at: "2026-01-18T00:01:00Z" },
      { type: "activity", id: "act-3", actor_type: "member", actor_id: "user-1", action: "status_changed", details: { from: "in_progress", to: "in_review" }, created_at: "2026-01-18T00:02:00Z" },
      { type: "activity", id: "act-4", actor_type: "member", actor_id: "user-1", action: "priority_changed", details: { from: "high", to: "urgent" }, created_at: "2026-01-18T00:03:00Z" },
      { type: "activity", id: "act-5", actor_type: "member", actor_id: "user-1", action: "status_changed", details: { from: "in_review", to: "done" }, created_at: "2026-01-18T00:04:00Z" },
      { type: "activity", id: "act-6", actor_type: "member", actor_id: "user-1", action: "priority_changed", details: { from: "urgent", to: "low" }, created_at: "2026-01-18T00:05:00Z" },
      { type: "activity", id: "act-7", actor_type: "member", actor_id: "user-1", action: "status_changed", details: { from: "done", to: "blocked" }, created_at: "2026-01-18T00:06:00Z" },
      { type: "activity", id: "act-8", actor_type: "member", actor_id: "user-1", action: "due_date_changed", details: { to: "2026-02-01T00:00:00Z" }, created_at: "2026-01-18T00:07:00Z" },
    ] as TimelineEntry[];
    mockApiObj.listTimeline.mockResolvedValue(trailingBlock);

    renderIssueDetail();

    await waitFor(() => {
      expect(screen.getByText("8 activities")).toBeInTheDocument();
    });
    // Every one of the 8 entries should be visible — the trailing block fits
    // exactly within the limit, so no "Show N more activities" line appears.
    expect(screen.getByText(/from Todo to In Progress/i)).toBeInTheDocument();
    expect(screen.getByText(/from Low to High/i)).toBeInTheDocument();
    expect(screen.getByText(/from In Progress to In Review/i)).toBeInTheDocument();
    expect(screen.getByText(/from High to Urgent/i)).toBeInTheDocument();
    expect(screen.getByText(/from In Review to Done/i)).toBeInTheDocument();
    expect(screen.getByText(/from Urgent to Low/i)).toBeInTheDocument();
    expect(screen.getByText(/from Done to Blocked/i)).toBeInTheDocument();
    expect(screen.getByText(/set due date to/i)).toBeInTheDocument();
    expect(screen.queryByText(/Show \d+ more activit/i)).not.toBeInTheDocument();
  });

  it("expanding a non-trailing block shows every entry — only the trailing block truncates older ones", async () => {
    // Non-trailing block (10 activities) + comment + trailing block (1 activity).
    // Manually expanding the older block must reveal all 10 entries — the
    // truncate-to-8 rule applies only to the trailing block.
    const timeline: TimelineEntry[] = [
      { type: "activity", id: "old-1", actor_type: "member", actor_id: "user-1", action: "status_changed", details: { from: "backlog", to: "todo" }, created_at: "2026-01-16T00:00:00Z" },
      { type: "activity", id: "old-2", actor_type: "member", actor_id: "user-1", action: "priority_changed", details: { from: "none", to: "low" }, created_at: "2026-01-16T00:01:00Z" },
      { type: "activity", id: "old-3", actor_type: "member", actor_id: "user-1", action: "status_changed", details: { from: "todo", to: "in_progress" }, created_at: "2026-01-16T00:02:00Z" },
      { type: "activity", id: "old-4", actor_type: "member", actor_id: "user-1", action: "priority_changed", details: { from: "low", to: "medium" }, created_at: "2026-01-16T00:03:00Z" },
      { type: "activity", id: "old-5", actor_type: "member", actor_id: "user-1", action: "status_changed", details: { from: "in_progress", to: "in_review" }, created_at: "2026-01-16T00:04:00Z" },
      { type: "activity", id: "old-6", actor_type: "member", actor_id: "user-1", action: "priority_changed", details: { from: "medium", to: "high" }, created_at: "2026-01-16T00:05:00Z" },
      { type: "activity", id: "old-7", actor_type: "member", actor_id: "user-1", action: "status_changed", details: { from: "in_review", to: "done" }, created_at: "2026-01-16T00:06:00Z" },
      { type: "activity", id: "old-8", actor_type: "member", actor_id: "user-1", action: "priority_changed", details: { from: "high", to: "urgent" }, created_at: "2026-01-16T00:07:00Z" },
      { type: "activity", id: "old-9", actor_type: "member", actor_id: "user-1", action: "status_changed", details: { from: "done", to: "blocked" }, created_at: "2026-01-16T00:08:00Z" },
      { type: "activity", id: "old-10", actor_type: "member", actor_id: "user-1", action: "priority_changed", details: { from: "urgent", to: "low" }, created_at: "2026-01-16T00:09:00Z" },
      {
        type: "comment", id: "comment-mid", actor_type: "member", actor_id: "user-1",
        content: "Splitting the blocks", parent_id: null,
        created_at: "2026-01-17T00:00:00Z", updated_at: "2026-01-17T00:00:00Z",
        comment_type: "comment",
      },
      { type: "activity", id: "last-1", actor_type: "member", actor_id: "user-1", action: "due_date_changed", details: { to: "2026-02-01T00:00:00Z" }, created_at: "2026-01-18T00:00:00Z" },
    ] as TimelineEntry[];
    mockApiObj.listTimeline.mockResolvedValue(timeline);

    renderIssueDetail();

    // The older block defaults to collapsed; its summary reports 10.
    await waitFor(() => {
      expect(screen.getByText("10 activities")).toBeInTheDocument();
    });
    // None of the older entries are rendered before expansion.
    expect(screen.queryByText(/from Backlog to Todo/i)).not.toBeInTheDocument();

    // Expand the older block by clicking its summary line.
    fireEvent.click(screen.getByText("10 activities"));

    // Every one of the 10 entries should now be visible — even though the
    // block has more than 8 entries, the truncate-to-8 rule does not apply
    // to non-trailing blocks, so no "Show N more activities" line appears.
    await waitFor(() => {
      expect(screen.getByText(/from Backlog to Todo/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/from No priority to Low/i)).toBeInTheDocument();
    expect(screen.getByText(/from Todo to In Progress/i)).toBeInTheDocument();
    expect(screen.getByText(/from Low to Medium/i)).toBeInTheDocument();
    expect(screen.getByText(/from In Progress to In Review/i)).toBeInTheDocument();
    expect(screen.getByText(/from Medium to High/i)).toBeInTheDocument();
    expect(screen.getByText(/from In Review to Done/i)).toBeInTheDocument();
    expect(screen.getByText(/from High to Urgent/i)).toBeInTheDocument();
    expect(screen.getByText(/from Done to Blocked/i)).toBeInTheDocument();
    expect(screen.getByText(/from Urgent to Low/i)).toBeInTheDocument();
    expect(screen.queryByText(/Show \d+ more activit/i)).not.toBeInTheDocument();
  });

  describe("highlightCommentId scroll-to-comment", () => {
    it.each(["root", "reply"])("unfolds an assignment run with a resolved %s when a notification targets a hidden reply", async (resolved) => {
      const run: AgentTask = { id: "ba2e8d1c-7f9b-4e2a-9c1d-123456789abc", agent_id: "agent-1", runtime_id: "runtime-1", issue_id: "issue-1",
        status: "completed", priority: 0, created_at: "2026-01-16T00:00:00Z", started_at: null, dispatched_at: null,
        completed_at: "2026-01-16T00:01:00Z", result: null, error: null, delivered_comment_ids: [] };
      const root = { ...mockTimeline[1]!, id: "assigned-answer", parent_id: null, source_task_id: run.id,
        content: "Assignment answer", resolved_at: resolved === "root" ? "2026-01-17T00:00:00Z" : null };
      const target = { ...mockTimeline[0]!, id: "hidden-target", parent_id: root.id, content: "Hidden notification target" };
      const resolution = { ...target, id: "resolution", content: "Resolved reply", resolved_at: "2026-01-17T00:00:00Z" };
      mockApiObj.listTimeline.mockResolvedValue([root, target, ...(resolved === "reply" ? [resolution] : [])]);
      mockApiObj.listTasksByIssue.mockResolvedValue([run]);
      renderIssueDetailWithHighlight(target.id);
      await waitFor(() => expect(document.getElementById(`comment-${target.id}`)).not.toBeNull());
      await waitFor(() => expect(document.getElementById(`comment-${target.id}`)).toHaveClass(highlightedCommentBackgroundClass));
    });
    it("lands on the reply above a deleted one when a notification targets it", async () => {
      // A deleted reply renders nothing (#8296 keeps its row only so its own
      // replies keep a parent), so the id the notification carries has no
      // anchor left. The landing rule's matrix lives in
      // packages/core/issues/comment-deletion.test.ts.
      const root = { ...mockTimeline[0]!, id: "thread-root", parent_id: null };
      const previous = { ...mockTimeline[1]!, id: "reply-before", parent_id: root.id,
        content: "Still here", created_at: "2026-01-18T00:00:00Z" };
      const target = { ...mockTimeline[1]!, id: "deleted-reply", parent_id: root.id,
        content: "", deleted_at: "2026-01-19T00:00:00Z", created_at: "2026-01-19T00:00:00Z" };
      const kept = { ...mockTimeline[1]!, id: "reply-under-deleted", parent_id: target.id,
        content: "Kept below it", created_at: "2026-01-20T00:00:00Z" };
      mockApiObj.listTimeline.mockResolvedValue([root, previous, target, kept]);
      mockApiObj.listTasksByIssue.mockResolvedValue([]);
      renderIssueDetailWithHighlight(target.id);

      await waitFor(() => expect(
        hasHighlightedCommentBackground(document.getElementById(`comment-${previous.id}`)),
      ).toBe(true));
      // The tombstone itself never renders, so nothing waits on its anchor.
      expect(document.getElementById(`comment-${target.id}`)).toBeNull();
    });

    it("scrolls to the highlighted comment after both issue and timeline finish loading", async () => {
      renderIssueDetailWithHighlight("comment-2");

      // Wait for the comment row to mount. With initialItemCount in
      // production, items[0..targetIdx] are force-mounted on first commit;
      // the mock unconditionally inline-renders every item, so this just
      // waits for the regular render pass.
      await waitFor(() => {
        expect(
          document.getElementById("comment-comment-2"),
        ).not.toBeNull();
      });

      // The deep-link effect lands on AND highlights the target comment: it
      // drives the timeline container's scrollTop directly (jsdom has no
      // layout, so the scroll itself isn't observable here) and applies the
      // brand highlight background. Assert the user-facing highlight.
      await waitFor(() => {
        expect(
          hasHighlightedCommentBackground(document.getElementById("comment-comment-2")),
        ).toBe(true);
      });
    });

    it("highlights only the target root comment, not the whole thread", async () => {
      mockApiObj.listTimeline.mockResolvedValue([
        {
          type: "comment",
          id: "comment-root",
          actor_type: "member",
          actor_id: "user-1",
          content: "Root target",
          parent_id: null,
          created_at: "2026-01-18T00:00:00Z",
          updated_at: "2026-01-18T00:00:00Z",
          comment_type: "comment",
        } as TimelineEntry,
        {
          type: "comment",
          id: "reply-under-root",
          actor_type: "member",
          actor_id: "user-1",
          content: "Reply should stay neutral",
          parent_id: "comment-root",
          created_at: "2026-01-18T01:00:00Z",
          updated_at: "2026-01-18T01:00:00Z",
          comment_type: "comment",
        } as TimelineEntry,
      ]);

      renderIssueDetailWithHighlight("comment-root");

      await waitFor(() => {
        expect(document.getElementById("comment-comment-root")).not.toBeNull();
      });
      await waitFor(() => {
        expect(
          hasHighlightedCommentBackground(document.getElementById("comment-comment-root")),
        ).toBe(true);
      });

      const reply = document.getElementById("comment-reply-under-root");
      expect(reply).not.toBeNull();
      expect(hasHighlightedCommentBackground(reply)).toBe(false);
    });

    it("still scrolls when the timeline is ready before the issue (regression for inbox click)", async () => {
      // Reproduces the inbox-click race: timeline data is in the cache
      // before the issue resolves. While loading is true, IssueDetail
      // renders the loading skeleton (the timeline never mounts), so no
      // scroll/highlight can fire. After the issue resolves, the timeline
      // mounts and the deep-link effect lands on + highlights the comment.
      let resolveIssue: (value: Issue) => void = () => {};
      const issuePromise = new Promise<Issue>((resolve) => {
        resolveIssue = resolve;
      });
      mockApiObj.getIssue.mockReturnValue(issuePromise);

      renderIssueDetailWithHighlight("comment-2", "issue-1", { seedTimeline: true });

      expect(
        document.getElementById("comment-comment-2"),
      ).toBeNull();
      // Nothing highlighted while the loading skeleton is up.
      expect(hasHighlightedCommentBackground(document)).toBe(false);

      resolveIssue(mockIssue);

      await waitFor(() => {
        expect(
          document.getElementById("comment-comment-2"),
        ).not.toBeNull();
      });
      await waitFor(() => {
        expect(
          hasHighlightedCommentBackground(document.getElementById("comment-comment-2")),
        ).toBe(true);
      });
    });

    it("auto-expands a folded resolved thread when deep-link target is a reply inside it", async () => {
      // Seed a timeline where comment-3 is resolved (so it renders as a
      // resolved-bar by default) and has a reply, reply-1, whose id is the
      // deep-link target. The reply is not in the flat items array — only
      // the resolved-bar root is. The effect must detect this, expand the
      // thread, then on re-run scroll to the reply's id="comment-reply-1" node.
      const timelineWithResolvedThread: TimelineEntry[] = [
        ...mockTimeline,
        {
          type: "comment",
          id: "comment-3",
          actor_type: "member",
          actor_id: "user-1",
          content: "Resolved root",
          parent_id: null,
          created_at: "2026-01-18T00:00:00Z",
          updated_at: "2026-01-18T00:00:00Z",
          comment_type: "comment",
          resolved_at: "2026-01-19T00:00:00Z",
        } as TimelineEntry,
        {
          type: "comment",
          id: "reply-1",
          actor_type: "member",
          actor_id: "user-1",
          content: "Reply inside resolved thread",
          parent_id: "comment-3",
          created_at: "2026-01-18T01:00:00Z",
          updated_at: "2026-01-18T01:00:00Z",
          comment_type: "comment",
        } as TimelineEntry,
      ];
      mockApiObj.listTimeline.mockResolvedValue(timelineWithResolvedThread);

      const queryClient = createTestQueryClient();
      render(
        <I18nProvider locale="en" resources={TEST_RESOURCES}>
          <QueryClientProvider client={queryClient}>
            <IssueDetail issueId="issue-1" highlightCommentId="reply-1" />
          </QueryClientProvider>
        </I18nProvider>,
      );

      // After expansion, the reply must appear in the DOM (inside the now
      // -unfolded CommentCard) and the deep-link effect must land on + highlight
      // it. The reply highlight renders as a computed bg tint on its row (see
      // CommentCard's reply branch), so assert the row carries the brand tint.
      await waitFor(() => {
        expect(
          document.getElementById("comment-reply-1"),
        ).not.toBeNull();
      });
      await waitFor(() => {
        expect(
          document.getElementById("comment-reply-1")?.className,
        ).toContain("bg-[color-mix(in_srgb,var(--card)_95%,var(--brand)_5%)]");
      });
    });
  });

  it("marks a reply-resolved thread as resolved on the quick-jump rail", async () => {
    // A resolution on a REPLY leaves the thread expanded, so it flattens to a
    // plain `comment` item, not a `resolved-bar`. The rail must still read it
    // as resolved — proof the flag comes from deriveThreadResolution and not
    // from the fold state.
    mockApiObj.listTimeline.mockResolvedValue([
      ...mockTimeline,
      {
        type: "comment",
        id: "reply-1",
        actor_type: "member",
        actor_id: "user-1",
        content: "That fixed it",
        parent_id: "comment-1",
        created_at: "2026-01-18T00:00:00Z",
        updated_at: "2026-01-18T00:00:00Z",
        comment_type: "comment",
        resolved_at: "2026-01-19T00:00:00Z",
      } as TimelineEntry,
    ]);

    renderIssueDetail();

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Started working on this (resolved)" }),
      ).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "I can help with this" })).toBeInTheDocument();
  });

  it("sends empty description when editor is cleared", async () => {
    renderIssueDetail();

    const editor = await screen.findByDisplayValue("Add JWT auth to the backend");
    fireEvent.change(editor, { target: { value: "" } });

    await waitFor(() => {
      expect(mockApiObj.updateIssue).toHaveBeenCalledWith(
        "issue-1",
        expect.objectContaining({
          description: "",
          description_base: "Add JWT auth to the backend",
        }),
      );
    });
  });

  it("keeps a description draft visible when its captured content conflicts", async () => {
    mockApiObj.updateIssue.mockRejectedValueOnce({
      body: { code: "revision_conflict" },
    });
    renderIssueDetail();

    const editor = await screen.findByDisplayValue("Add JWT auth to the backend");
    fireEvent.focus(editor);
    fireEvent.change(editor, { target: { value: "My local description" } });

    await waitFor(() =>
      expect(mockApiObj.updateIssue).toHaveBeenCalledWith(
        "issue-1",
        expect.objectContaining({
          description: "My local description",
          description_base: "Add JWT auth to the backend",
        }),
      ),
    );
    expect(
      await screen.findByText("The description was changed concurrently. Compare both versions."),
    ).toBeVisible();
    expect(screen.getAllByText("My local description").length).toBeGreaterThan(0);
    expect(screen.getByDisplayValue("My local description")).toBeVisible();
  });

  it("restores the server description when the user takes the latest version", async () => {
    mockApiObj.updateIssue.mockRejectedValueOnce({
      body: { code: "revision_conflict" },
    });
    renderIssueDetail();

    const editor = await screen.findByDisplayValue("Add JWT auth to the backend");
    fireEvent.focus(editor);
    fireEvent.change(editor, { target: { value: "My local description" } });

    expect(
      await screen.findByText("The description was changed concurrently. Compare both versions."),
    ).toBeVisible();
    const callsBeforeDiscard = mockApiObj.updateIssue.mock.calls.length;

    fireEvent.click(screen.getByRole("button", { name: "Use the latest version" }));

    await waitFor(() =>
      expect(
        screen.queryByText("The description was changed concurrently. Compare both versions."),
      ).not.toBeInTheDocument(),
    );
    // A dirty editor ignores prop-driven content, so seeing the server text
    // back in the editor proves the imperative adopt path ran.
    expect(screen.getByDisplayValue("Add JWT auth to the backend")).toBeVisible();
    // Taking the server version is local-only: the server already holds it.
    expect(mockApiObj.updateIssue).toHaveBeenCalledTimes(callsBeforeDiscard);
  });

  it("serializes description saves and rebases the queued draft on submitted content", async () => {
    let resolveFirst!: (issue: Issue) => void;
    const firstSave = new Promise<Issue>((resolve) => {
      resolveFirst = resolve;
    });
    mockApiObj.updateIssue
      .mockReturnValueOnce(firstSave)
      .mockResolvedValueOnce({
        ...mockIssue,
        description: "Second local description",
        revision: 5,
      });
    renderIssueDetail();

    const editor = await screen.findByDisplayValue("Add JWT auth to the backend");
    fireEvent.focus(editor);
    fireEvent.change(editor, { target: { value: "First local description" } });
    await waitFor(() => expect(mockApiObj.updateIssue).toHaveBeenCalledTimes(1));
    fireEvent.change(editor, { target: { value: "Second local description" } });
    expect(mockApiObj.updateIssue).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst({ ...mockIssue, description: "First local description", revision: 4 });
      await firstSave;
    });

    await waitFor(() => expect(mockApiObj.updateIssue).toHaveBeenCalledTimes(2));
    expect(mockApiObj.updateIssue).toHaveBeenNthCalledWith(
      2,
      "issue-1",
      expect.objectContaining({
        description: "Second local description",
        description_base: "First local description",
      }),
    );
  });

  it("keeps the newest queued description when the in-flight save conflicts", async () => {
    let rejectFirst!: (error: unknown) => void;
    const firstSave = new Promise<Issue>((_resolve, reject) => {
      rejectFirst = reject;
    });
    mockApiObj.updateIssue.mockReturnValueOnce(firstSave);
    renderIssueDetail();

    const editor = await screen.findByDisplayValue("Add JWT auth to the backend");
    fireEvent.focus(editor);
    fireEvent.change(editor, { target: { value: "First local description" } });
    await waitFor(() => expect(mockApiObj.updateIssue).toHaveBeenCalledTimes(1));
    fireEvent.change(editor, { target: { value: "Newest local description" } });

    await act(async () => {
      rejectFirst({ body: { code: "revision_conflict" } });
      await firstSave.catch(() => undefined);
    });

    expect(mockApiObj.updateIssue).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByText("The description was changed concurrently. Compare both versions."),
    ).toBeVisible();
    expect(screen.getByDisplayValue("Newest local description")).toBeVisible();
  });

  it("ignores a late description callback after switching issues", async () => {
    const queryClient = createTestQueryClient();
    const issue2: Issue = {
      ...mockIssue,
      id: "issue-2",
      identifier: "TES-2",
      description: "Second issue description",
      revision: 8,
    };
    queryClient.setQueryData(["issues", "ws-1", "detail", "issue-2"], issue2);
    mockApiObj.getIssue.mockImplementation((issueId: string) =>
      Promise.resolve(issueId === "issue-2" ? issue2 : mockIssue),
    );

    let resolveFirst!: (issue: Issue) => void;
    const firstSave = new Promise<Issue>((resolve) => {
      resolveFirst = resolve;
    });
    mockApiObj.updateIssue
      .mockReturnValueOnce(firstSave)
      .mockResolvedValueOnce({ ...issue2, description: "Issue two draft", revision: 9 });

    const ui = (issueId: string) => (
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <QueryClientProvider client={queryClient}>
          <IssueDetail issueId={issueId} />
        </QueryClientProvider>
      </I18nProvider>
    );
    const { rerender } = render(ui("issue-1"));

    const issueOneEditor = await screen.findByDisplayValue("Add JWT auth to the backend");
    fireEvent.focus(issueOneEditor);
    fireEvent.change(issueOneEditor, {
      target: { value: "Issue one draft" },
    });
    await waitFor(() => expect(mockApiObj.updateIssue).toHaveBeenCalledTimes(1));

    rerender(ui("issue-2"));
    const issueTwoEditor = await screen.findByDisplayValue("Second issue description");
    fireEvent.focus(issueTwoEditor);
    fireEvent.change(issueTwoEditor, {
      target: { value: "Issue two draft" },
    });
    await waitFor(() => expect(mockApiObj.updateIssue).toHaveBeenCalledTimes(2));
    expect(mockApiObj.updateIssue).toHaveBeenNthCalledWith(
      2,
      "issue-2",
      expect.objectContaining({ description_base: "Second issue description" }),
    );

    await act(async () => {
      resolveFirst({ ...mockIssue, description: "Issue one draft", revision: 4 });
      await firstSave;
    });

    expect(mockApiObj.updateIssue).toHaveBeenCalledTimes(2);
    expect(screen.getByDisplayValue("Issue two draft")).toBeVisible();
  });

  it("keeps a title draft visible when its captured content conflicts", async () => {
    mockApiObj.updateIssue.mockRejectedValueOnce({
      body: { code: "revision_conflict" },
    });
    renderIssueDetail();

    fireEvent.click(await screen.findByRole("button", { name: "Implement authentication" }));
    const editor = await screen.findByTestId("title-editor");
    fireEvent.change(editor, { target: { value: "My local title" } });
    fireEvent.blur(editor);

    await waitFor(() =>
      expect(mockApiObj.updateIssue).toHaveBeenCalledWith(
        "issue-1",
        expect.objectContaining({
          title: "My local title",
          title_base: "Implement authentication",
        }),
      ),
    );
    expect(
      await screen.findByText("The title was changed concurrently. Compare both versions."),
    ).toBeVisible();
    expect(screen.getAllByText("My local title").length).toBeGreaterThan(0);
    expect(screen.getByDisplayValue("My local title")).toBeVisible();
  });

  it("restores the server title when the user takes the latest version", async () => {
    mockApiObj.updateIssue.mockRejectedValueOnce({
      body: { code: "revision_conflict" },
    });
    renderIssueDetail();

    fireEvent.click(await screen.findByRole("button", { name: "Implement authentication" }));
    const editor = await screen.findByTestId("title-editor");
    fireEvent.change(editor, { target: { value: "My local title" } });
    fireEvent.blur(editor);

    expect(
      await screen.findByText("The title was changed concurrently. Compare both versions."),
    ).toBeVisible();
    const callsBeforeDiscard = mockApiObj.updateIssue.mock.calls.length;

    fireEvent.click(screen.getByRole("button", { name: "Use the latest version" }));

    await waitFor(() =>
      expect(
        screen.queryByText("The title was changed concurrently. Compare both versions."),
      ).not.toBeInTheDocument(),
    );
    // TitleEditor takes its text at mount, so the remount is what puts the
    // server title back — see titleResetToken.
    expect(await screen.findByDisplayValue("Implement authentication")).toBeVisible();
    // Taking the server version is local-only: the server already holds it.
    expect(mockApiObj.updateIssue).toHaveBeenCalledTimes(callsBeforeDiscard);
  });

  describe("sub-issues list", () => {
    beforeEach(() => {
      useSubIssueDisplayStore.setState({
        rowProperties: { ...DEFAULT_SUB_ISSUE_ROW_PROPERTIES },
        rowPropertyIds: [],
      });
    });

    const label = (id: string, name: string): Label => ({
      id,
      workspace_id: "ws-1",
      resource_type: "issue",
      name,
      color: "#3b82f6",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    });

    const subIssue = (overrides: Partial<Issue>): Issue => ({
      ...mockIssue,
      parent_issue_id: "issue-1",
      assignee_type: null,
      assignee_id: null,
      due_date: null,
      priority: "none",
      ...overrides,
    });

    it("renders priority, labels, due date and nested progress on rows", async () => {
      mockApiObj.listChildIssues.mockResolvedValue({
        issues: [
          subIssue({
            id: "child-1",
            number: 11,
            identifier: "TES-11",
            title: "Fix login flow",
            priority: "urgent",
            labels: [label("l1", "backend"), label("l2", "auth")],
            // Past date-only value → overdue styling on an open issue.
            due_date: "2020-01-01",
          }),
          subIssue({
            id: "child-2",
            number: 12,
            identifier: "TES-12",
            title: "Ship dashboards",
          }),
        ],
      });
      mockApiObj.getChildIssueProgress.mockResolvedValue({
        progress: [{ parent_issue_id: "child-1", done: 1, total: 3 }],
      });

      renderIssueDetail();

      await screen.findByText("Fix login flow");
      // Label chips ride inside the row link.
      expect(screen.getByText("backend")).toBeInTheDocument();
      expect(screen.getByText("auth")).toBeInTheDocument();
      // Nested own-children progress for child-1 only (header shows 0/2).
      expect(await screen.findByText("1/3")).toBeInTheDocument();
      // Overdue open issue renders its due date in the destructive tone.
      const due = screen.getByText("Jan 1");
      expect(due.closest("span")?.className).toContain("text-destructive");
      // Bare row shows no due date / no progress chip of its own.
      const bareRow = screen.getByText("Ship dashboards").closest("a");
      expect(bareRow?.textContent).not.toContain("/");
    });

    it("hides fields the user toggled off in the display preference", async () => {
      useSubIssueDisplayStore.setState({
        rowProperties: {
          ...DEFAULT_SUB_ISSUE_ROW_PROPERTIES,
          labels: false,
          dueDate: false,
        },
      });
      mockApiObj.listChildIssues.mockResolvedValue({
        issues: [
          subIssue({
            id: "child-1",
            number: 11,
            identifier: "TES-11",
            title: "Fix login flow",
            labels: [label("l1", "backend")],
            due_date: "2020-01-01",
          }),
        ],
      });

      renderIssueDetail();

      await screen.findByText("Fix login flow");
      expect(screen.queryByText("backend")).not.toBeInTheDocument();
      expect(screen.queryByText("Jan 1")).not.toBeInTheDocument();
    });

    it("renders opted-in custom property chips on rows that carry a value", async () => {
      const estimate = {
        id: "prop-1",
        workspace_id: "ws-1",
        name: "Estimate",
        type: "text",
        config: {},
        position: 0,
        archived: false,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      };
      mockApiObj.listProperties.mockResolvedValue({
        properties: [estimate],
        total: 1,
      });
      useSubIssueDisplayStore.setState({ rowPropertyIds: ["prop-1"] });
      mockApiObj.listChildIssues.mockResolvedValue({
        issues: [
          subIssue({
            id: "child-1",
            number: 11,
            identifier: "TES-11",
            title: "Fix login flow",
            properties: { "prop-1": "Sprint 3" },
          }),
          subIssue({
            id: "child-2",
            number: 12,
            identifier: "TES-12",
            title: "Ship dashboards",
          }),
        ],
      });

      renderIssueDetail();

      await screen.findByText("Fix login flow");
      // Chip renders only on the row that has a value for the property.
      expect(await screen.findByText("Sprint 3")).toBeInTheDocument();
      expect(screen.getAllByText("Sprint 3")).toHaveLength(1);
    });

    it("mutes the due date on done sub-issues even when past", async () => {
      mockApiObj.listChildIssues.mockResolvedValue({
        issues: [
          subIssue({
            id: "child-1",
            number: 11,
            identifier: "TES-11",
            title: "Wrapped up",
            status: "done",
            due_date: "2020-01-01",
          }),
        ],
      });

      renderIssueDetail();

      await screen.findByText("Wrapped up");
      const due = screen.getByText("Jan 1");
      expect(due.closest("span")?.className).not.toContain("text-destructive");
      expect(due.closest("span")?.className).toContain("text-muted-foreground");
    });
  });

  // Deliberately drives the real Base UI DropdownMenu rather than a stub: the
  // bug these tests pin (MUL-5710) was a handler wired to `onSelect`, which
  // typechecks because Menu.Item's props extend the whole div attribute set,
  // then lands on the DOM as the native text-selection event and never fires.
  // Only the real menu reproduces that; any hand-rolled mock hides it.
  describe("unsubscribe menu", () => {
    const subscribedAsMember = [
      {
        issue_id: "issue-1",
        user_type: "member" as const,
        user_id: "user-1",
        reason: "manual" as const,
        created_at: "2026-01-01T00:00:00Z",
      },
    ];

    beforeEach(() => {
      mockApiObj.listIssueSubscribers.mockResolvedValue(subscribedAsMember);
      // The menu only exists when there is a sub-tree for its second item to
      // act on. A childless issue renders a direct button instead — covered
      // by the "no sub-issues" tests below (MUL-5714).
      mockApiObj.listChildIssues.mockResolvedValue({
        issues: [{ ...mockIssue, id: "child-1", parent_issue_id: "issue-1" }],
      });
    });

    // Base UI portals the popup onto document.body; RTL unmounts it, but wipe
    // the body too so a leftover portal can't duplicate menu item names.
    afterEach(() => {
      document.body.innerHTML = "";
    });

    async function openUnsubscribeMenu() {
      renderIssueDetail();
      fireEvent.click(await screen.findByText("Unsubscribe"));
      return screen.findByRole("menu");
    }

    it("unsubscribes the current member when the single-issue item is clicked", async () => {
      await openUnsubscribeMenu();

      fireEvent.click(
        screen.getByRole("menuitem", { name: "Unsubscribe from this issue" }),
      );

      await waitFor(() =>
        expect(mockApiObj.unsubscribeFromIssue).toHaveBeenCalledWith(
          "issue-1",
          "user-1",
          "member",
        ),
      );
      expect(mockApiObj.unsubscribeFromIssueSubtree).not.toHaveBeenCalled();
    });

    it("unsubscribes from the whole subtree when the subtree item is clicked", async () => {
      await openUnsubscribeMenu();

      fireEvent.click(
        screen.getByRole("menuitem", {
          name: "Unsubscribe from this issue and its sub-issues",
        }),
      );

      await waitFor(() =>
        expect(mockApiObj.unsubscribeFromIssueSubtree).toHaveBeenCalledWith(
          "issue-1",
          "user-1",
          "member",
        ),
      );
      expect(mockApiObj.unsubscribeFromIssue).not.toHaveBeenCalled();
    });

    it("still offers the menu while the child count is unknown", async () => {
      // Children never resolve, so the component cannot yet tell a childless
      // issue from one with a sub-tree. The menu is the safe answer: unlike
      // the direct button it never picks an opt-out scope for the user.
      mockApiObj.listChildIssues.mockReturnValue(new Promise(() => {}));
      renderIssueDetail();

      const control = await screen.findByText("Unsubscribe");

      expect(control.getAttribute("aria-haspopup")).toBe("menu");
    });
  });

  // The reported bug: on an issue with no sub-issues the only way to leave was
  // a menu whose second item pointed at a sub-tree that does not exist
  // (MUL-5714).
  describe("unsubscribe without sub-issues", () => {
    const subscribedAsMember = [
      {
        issue_id: "issue-1",
        user_type: "member" as const,
        user_id: "user-1",
        reason: "manual" as const,
        created_at: "2026-01-01T00:00:00Z",
      },
    ];

    beforeEach(() => {
      mockApiObj.listIssueSubscribers.mockResolvedValue(subscribedAsMember);
      mockApiObj.listChildIssues.mockResolvedValue({ issues: [] });
    });

    afterEach(() => {
      document.body.innerHTML = "";
    });

    // The label is the same either way, so aria-haspopup is what separates the
    // menu trigger from the plain button. The subscribers query resolves first,
    // so the control is briefly the trigger before the child count settles —
    // wait for the collapsed form rather than grabbing the first match.
    async function findDirectUnsubscribeButton() {
      return waitFor(() => {
        const el = screen.getByText("Unsubscribe");
        expect(el.getAttribute("aria-haspopup")).toBeNull();
        return el;
      });
    }

    it("unsubscribes in one click, with no menu", async () => {
      renderIssueDetail();

      fireEvent.click(await findDirectUnsubscribeButton());

      await waitFor(() =>
        expect(mockApiObj.unsubscribeFromIssue).toHaveBeenCalledWith(
          "issue-1",
          "user-1",
          "member",
        ),
      );
      expect(screen.queryByRole("menu")).toBeNull();
    });

    // The scope choice, pinned. RemoveIssueSubscriber writes
    // opt_out_scope='issue'; the subtree route writes 'subtree', which also
    // blocks FUTURE children from re-subscribing the user. Collapsing the menu
    // must not quietly upgrade a one-issue opt-out into a whole-tree one
    // (server/pkg/db/queries/subscriber.sql).
    it("uses the root-only route, never the subtree one", async () => {
      renderIssueDetail();

      fireEvent.click(await findDirectUnsubscribeButton());

      await waitFor(() =>
        expect(mockApiObj.unsubscribeFromIssue).toHaveBeenCalled(),
      );
      expect(mockApiObj.unsubscribeFromIssueSubtree).not.toHaveBeenCalled();
    });

    it("sends one request for a rapid double-click", async () => {
      let release: (() => void) | undefined;
      mockApiObj.unsubscribeFromIssue.mockReturnValue(
        new Promise<void>((resolve) => {
          release = () => resolve();
        }),
      );
      renderIssueDetail();
      const button = await findDirectUnsubscribeButton();

      // Same tick, no await between. React Query flushes isPending in a
      // microtask, so `disabled` has not landed yet and the second click still
      // reaches an enabled button — the in-flight guard is what stops it. Two
      // overlapping toggles is the one case the mutation's whole-list snapshot
      // cannot survive: the second snapshots the first one's optimistic patch
      // and rolls back to it (MUL-5714).
      fireEvent.click(button);
      fireEvent.click(button);

      // Both handlers already ran synchronously; only the request dispatch is
      // async. So once any call has landed, the count is final.
      await waitFor(() =>
        expect(mockApiObj.unsubscribeFromIssue).toHaveBeenCalled(),
      );
      expect(mockApiObj.unsubscribeFromIssue).toHaveBeenCalledTimes(1);
      release?.();
    });

    it("disables the button while the toggle is in flight, then reports failure", async () => {
      let reject: ((err: Error) => void) | undefined;
      mockApiObj.unsubscribeFromIssue.mockReturnValue(
        new Promise<void>((_resolve, rej) => {
          reject = (err) => rej(err);
        }),
      );
      renderIssueDetail();
      const button = await findDirectUnsubscribeButton();

      fireEvent.click(button);

      await waitFor(() =>
        expect((button as HTMLButtonElement).disabled).toBe(true),
      );

      reject?.(new Error("boom"));

      // The optimistic patch rolls itself back, restoring the exact row the
      // user started from — without this message that is indistinguishable
      // from a button that never fired.
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          enIssues.detail.subscription_update_failed,
        ),
      );
      await waitFor(() =>
        expect((button as HTMLButtonElement).disabled).toBe(false),
      );
    });
  });

  // Before the subscribers query resolves the hook's list defaults to empty,
  // which reads as "not subscribed" for everyone. Rendering that default
  // showed a Subscribe button to people who were already subscribed, and a
  // click landing in that window sent a subscribe instead of the unsubscribe
  // they meant (MUL-5714).
  describe("subscription state before the query resolves", () => {
    afterEach(() => {
      document.body.innerHTML = "";
    });

    it("renders no subscribe control while subscribers are loading", async () => {
      mockApiObj.listIssueSubscribers.mockReturnValue(new Promise(() => {}));
      renderIssueDetail();

      // Wait for the issue itself, so this asserts on a rendered page rather
      // than on the loading skeleton.
      await screen.findByText("Implement authentication");

      expect(screen.queryByText("Subscribe")).toBeNull();
      expect(screen.queryByText("Unsubscribe")).toBeNull();
    });

    it("renders Subscribe once the query says the user is not subscribed", async () => {
      mockApiObj.listIssueSubscribers.mockResolvedValue([]);
      renderIssueDetail();

      expect(await screen.findByText("Subscribe")).toBeTruthy();
    });
  });

  // Same cold-cache hazard as the Subscribe button, but worse to act on. Every
  // checkbox here is drawn from the subscribers list, so an unresolved query
  // renders everyone — including people who ARE subscribed — as unchecked.
  // Clicking one of those rows sends an explicit subscribe, which rewrites the
  // target's reason to 'manual' and clears any opt-out scope
  // (server/pkg/db/queries/subscriber.sql), discarding a delegated
  // subscription or a deliberate opt-out (MUL-5714).
  describe("subscriber picker before the query resolves", () => {
    // The picker sits next to the subscribe control in the Activity header.
    // Anchor on the heading, not on that control — the whole point of these
    // cases is that it is not rendered yet.
    async function openSubscriberPicker() {
      const heading = await screen.findByText("Activity");
      const header = heading.parentElement?.parentElement;
      const trigger = header?.querySelector('[data-slot="popover-trigger"]');
      if (!trigger) throw new Error("subscriber picker trigger not found");
      fireEvent.click(trigger);
      return waitFor(() => {
        const content = document.querySelector('[data-slot="popover-content"]');
        if (!content) throw new Error("picker did not open");
        return content;
      });
    }

    function memberRow(content: Element) {
      const row = Array.from(
        content.querySelectorAll('[data-slot="command-item"]'),
      ).find((el) => el.textContent?.includes("Test User"));
      if (!row) throw new Error("member row not found");
      return row;
    }

    it("disables the rows while subscribers are loading", async () => {
      mockApiObj.listIssueSubscribers.mockReturnValue(new Promise(() => {}));
      renderIssueDetail();

      const row = memberRow(await openSubscriberPicker());

      expect(row.getAttribute("data-disabled")).toBe("true");

      fireEvent.click(row);

      expect(mockApiObj.subscribeToIssue).not.toHaveBeenCalled();
      expect(mockApiObj.unsubscribeFromIssue).not.toHaveBeenCalled();
    });

    it("disables the rows when the subscribers query failed", async () => {
      mockApiObj.listIssueSubscribers.mockRejectedValue(new Error("boom"));
      renderIssueDetail();

      const row = memberRow(await openSubscriberPicker());

      expect(row.getAttribute("data-disabled")).toBe("true");

      fireEvent.click(row);

      expect(mockApiObj.subscribeToIssue).not.toHaveBeenCalled();
      expect(mockApiObj.unsubscribeFromIssue).not.toHaveBeenCalled();
    });

    it("enables the rows once the query has a real answer", async () => {
      mockApiObj.listIssueSubscribers.mockResolvedValue([]);
      renderIssueDetail();
      // Wait for the resolved state before opening, so this is not just the
      // pending case passing by accident.
      await screen.findByText("Subscribe");

      const row = memberRow(await openSubscriberPicker());

      expect(row.getAttribute("data-disabled")).not.toBe("true");

      fireEvent.click(row);

      await waitFor(() =>
        expect(mockApiObj.subscribeToIssue).toHaveBeenCalledWith(
          "issue-1",
          "user-1",
          "member",
        ),
      );
    });
  });

  // MUL-7211 regression: a standalone run's published reply belongs at the
  // reply's own time. It used to render in the run's ENQUEUE slot while the
  // card showed the reply time, pushing it above every comment written while
  // the run worked. Ordering matrix lives in comment-runs.test.ts.
  it("renders an assignment run's reply after the comments it followed", async () => {
    mockApiObj.listTimeline.mockResolvedValue([
      {
        type: "comment", id: "midway", actor_type: "member", actor_id: "user-1",
        content: "Remember the E2E pass", parent_id: null,
        created_at: "2026-01-17T00:00:00Z", updated_at: "2026-01-17T00:00:00Z", comment_type: "comment",
      },
      {
        type: "comment", id: "run-reply", actor_type: "agent", actor_id: "agent-1",
        content: "step1 done", parent_id: null, source_task_id: "task-early",
        created_at: "2026-01-18T00:00:00Z", updated_at: "2026-01-18T00:00:00Z", comment_type: "comment",
      },
    ]);
    mockApiObj.listTasksByIssue.mockResolvedValue([{
      id: "task-early", agent_id: "agent-1", runtime_id: "rt-1", issue_id: "issue-1",
      kind: "issue", status: "completed", priority: 0,
      dispatched_at: "2026-01-16T00:00:00Z", started_at: "2026-01-16T00:00:00Z",
      completed_at: "2026-01-18T00:00:00Z", result: { comment: "step1 done" }, error: null,
      created_at: "2026-01-16T00:00:00Z", delivered_comment_ids: [],
    }]);

    const { container } = renderIssueDetail();
    await screen.findByText("Remember the E2E pass");
    await screen.findByText("step1 done");

    const rendered = Array.from(container.querySelectorAll("[id^='comment-']")).map((el) => el.id);
    expect(rendered.indexOf("comment-midway")).toBeLessThan(rendered.indexOf("comment-run-reply"));
  });

  // MUL-7548 regression: a comment-triggered run that posts several comments
  // used to render its latest one first — the run slot after the trigger held
  // only the latest, and the earlier ones followed it (or stayed top-level).
  it.each([
    { placement: "top-level", parentId: null },
    { placement: "in the trigger's thread", parentId: "confirm" },
  ])("renders every comment of a run in posting order when posted $placement", async ({ parentId }) => {
    const agentComment = (id: string, content: string, created_at: string): TimelineEntry => ({
      type: "comment", id, actor_type: "agent", actor_id: "agent-1", content, parent_id: parentId,
      source_task_id: "task-steps", created_at, updated_at: created_at, comment_type: "comment",
    });
    mockApiObj.listTimeline.mockResolvedValue([
      {
        type: "comment", id: "confirm", actor_type: "member", actor_id: "user-1",
        content: "Confirmed", parent_id: null,
        created_at: "2026-01-17T00:00:00Z", updated_at: "2026-01-17T00:00:00Z", comment_type: "comment",
      },
      agentComment("step2", "Step 2 done", "2026-01-17T00:10:00Z"),
      agentComment("step3", "Step 3 done", "2026-01-17T00:20:00Z"),
    ]);
    mockApiObj.listTasksByIssue.mockResolvedValue([{
      id: "task-steps", agent_id: "agent-1", runtime_id: "rt-1", issue_id: "issue-1",
      kind: "issue", status: "running", priority: 0,
      dispatched_at: "2026-01-17T00:00:01Z", started_at: "2026-01-17T00:00:01Z",
      completed_at: null, result: null, error: null,
      created_at: "2026-01-17T00:00:01Z", trigger_comment_id: "confirm", delivered_comment_ids: ["confirm"],
    }]);

    const { container } = renderIssueDetail();
    await screen.findByText("Step 2 done");
    await screen.findByText("Step 3 done");

    const rendered = Array.from(container.querySelectorAll("[id^='comment-']")).map((el) => el.id)
      .filter((id) => ["comment-confirm", "comment-step2", "comment-step3"].includes(id));
    expect(rendered).toEqual(["comment-confirm", "comment-step2", "comment-step3"]);
  });

  it.each([null, "2026-12-10T00:00:00Z"])("uses projected actor names in detail with archived_at=%s", async (archived_at) => {
    mockApiObj.getIssue.mockResolvedValue({ ...mockIssue, archived_at,
      assignee_type: "agent", assignee_id: "outside-directory", assignee_name: "Projected assignee",
      creator_type: "agent", creator_id: "outside-directory", creator_name: "Projected creator",
    });
    const { queryClient, unmount } = renderIssueDetail();
    expect(await screen.findByText("Projected assignee")).toBeInTheDocument();
    expect(screen.getByText("Projected creator")).toBeInTheDocument();
    unmount();
    queryClient.clear();
  });
});

describe("groupSubIssuesByStage", () => {
  const child = (id: string, stage: number | null): Issue => ({
    ...mockIssue,
    id,
    parent_issue_id: "parent-1",
    stage,
  });

  it("returns a single null-stage group when nothing is staged", () => {
    const groups = groupSubIssuesByStage([child("a", null), child("b", null)]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.stage).toBeNull();
    expect(groups[0]?.items.map((i) => i.id)).toEqual(["a", "b"]);
  });

  it("orders staged groups ascending with the unstaged group last", () => {
    const groups = groupSubIssuesByStage([
      child("s2", 2),
      child("u", null),
      child("s1a", 1),
      child("s1b", 1),
    ]);
    expect(groups.map((g) => g.stage)).toEqual([1, 2, null]);
    expect(groups[0]?.items.map((i) => i.id)).toEqual(["s1a", "s1b"]);
    expect(groups[2]?.items.map((i) => i.id)).toEqual(["u"]);
  });

  it("omits the unstaged group when every child is staged", () => {
    const groups = groupSubIssuesByStage([child("s1", 1), child("s2", 2)]);
    expect(groups.map((g) => g.stage)).toEqual([1, 2]);
  });
});
