"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { createWorkspaceAwareStorage, registerForWorkspaceRehydration } from "../../platform/workspace-storage";
import { defaultStorage } from "../../platform/storage";

// Projects has two layouts: a table and a board. Sort, filters, search and
// grouping feed both; hiddenColumns only applies to the table. In the table
// grouping splits the rows into sections; on the board it picks the columns,
// so the board always has one (status unless another is chosen). No scope
// axis (lead is optional and often an agent); status is better expressed as a
// filter. Search stays session-local.
//
// `viewMode` is the private fork's legacy name for the same axis: "compact"
// is the table, "comfortable" the board. Both fields move together so older
// persisted state and newer components agree.
export type ProjectLayout = "table" | "board";

export type ProjectGroupBy = "none" | "status" | "priority" | "lead" | "folder";

export type ProjectViewMode = "compact" | "comfortable";

export type ProjectSortField =
  | "name"
  | "priority"
  | "status"
  | "progress"
  | "start_date"
  | "due_date"
  | "last_activity"
  | "created";

export type ProjectSortDirection = "asc" | "desc";

export const PROJECT_SORT_DEFAULT_DIRECTION: Record<
  ProjectSortField,
  ProjectSortDirection
> = {
  name: "asc",
  priority: "desc",
  status: "asc",
  progress: "desc",
  start_date: "asc",
  due_date: "asc",
  last_activity: "desc",
  created: "desc",
};

/** Multi-select filters. Empty array per dimension = inactive. */
export interface ProjectListFilters {
  /** ProjectStatus values. */
  statuses: string[];
  /** ProjectPriority values. */
  priorities: string[];
  /** Composite "type:id" lead refs (member or agent). */
  leads: string[];
}

export const EMPTY_PROJECT_FILTERS: ProjectListFilters = {
  statuses: [],
  priorities: [],
  leads: [],
};

// Hideable table columns. Name + status are the always-visible core (status
// is the project's defining lifecycle field), so they're not in this set.
export type ProjectColumnKey =
  | "priority"
  | "progress"
  | "lead"
  | "role"
  | "start_date"
  | "due_date"
  | "last_activity"
  | "issues"
  | "creator"
  | "created";

export const PROJECT_COLUMN_KEYS: readonly ProjectColumnKey[] = [
  "priority",
  "progress",
  "lead",
  "role",
  "start_date",
  "due_date",
  "last_activity",
  "issues",
  "creator",
  "created",
];

export const PROJECT_GROUP_BY_VALUES: readonly ProjectGroupBy[] = ["none", "status", "priority", "lead", "folder"];

/** Issues count and start date are opt-in; the rest show by default. */
export const PROJECT_DEFAULT_HIDDEN_COLUMNS: ProjectColumnKey[] = ["issues", "start_date"];

/** The grouping the board shows: it has no ungrouped form. */
export function boardGroupBy(groupBy: ProjectGroupBy): Exclude<ProjectGroupBy, "none"> {
  return groupBy === "none" ? "status" : groupBy;
}

export interface ProjectViewState {
  viewMode: ProjectViewMode;
  layout: ProjectLayout;
  groupBy: ProjectGroupBy;
  sortField: ProjectSortField;
  sortDirection: ProjectSortDirection;
  hiddenColumns: ProjectColumnKey[];
  filters: ProjectListFilters;
  /** 2026-09-04 coder(lq): Legacy field retained for persisted-state compatibility. */
  showWorkspaceOwnedItems: boolean;
  setViewMode: (mode: ProjectViewMode) => void;
  setLayout: (layout: ProjectLayout) => void;
  setGroupBy: (groupBy: ProjectGroupBy) => void;
  toggleSort: (field: ProjectSortField) => void;
  setSortField: (field: ProjectSortField) => void;
  setSortDirection: (direction: ProjectSortDirection) => void;
  toggleColumn: (key: ProjectColumnKey) => void;
  toggleFilter: (key: keyof ProjectListFilters, value: string) => void;
  clearFilters: () => void;
  setShowWorkspaceOwnedItems: (show: boolean) => void;
}

const DEFAULTS = {
  viewMode: "compact" as ProjectViewMode,
  layout: "table" as ProjectLayout,
  groupBy: "none" as ProjectGroupBy,
  sortField: "created" as ProjectSortField,
  sortDirection: PROJECT_SORT_DEFAULT_DIRECTION.created,
  hiddenColumns: PROJECT_DEFAULT_HIDDEN_COLUMNS,
  filters: EMPTY_PROJECT_FILTERS,
  // 2026-09-04 coder(lq): Retained for persisted-state compatibility only;
  // owner visibility is controlled by the backend deployment policy.
  showWorkspaceOwnedItems: false,
};

/**
 * Version 0 stored `viewMode` ("compact" table, "comfortable" cards). The
 * board replaced the cards, so a saved card view opens as the board. Start
 * date became a column after those preferences were saved; it starts hidden
 * for them too, as it does for everyone else. The legacy owner-visibility
 * preference is dropped so a stale "on" value cannot come back.
 */
export function migrateProjectViewState(persisted: unknown, version: number): unknown {
  if (version >= 1 || !persisted || typeof persisted !== "object") return persisted;
  const {
    viewMode,
    showWorkspaceOwnedItems: _showWorkspaceOwnedItems,
    ...rest
  } = persisted as {
    viewMode?: unknown;
    hiddenColumns?: unknown;
    showWorkspaceOwnedItems?: unknown;
  };
  const { hiddenColumns } = rest as { hiddenColumns?: unknown };
  const hidden = Array.isArray(hiddenColumns) ? (hiddenColumns as string[]) : null;
  const layout: ProjectLayout = viewMode === "comfortable" ? "board" : "table";
  return {
    ...rest,
    layout,
    viewMode: viewMode === "comfortable" ? "comfortable" : "compact",
    ...(hidden ? { hiddenColumns: hidden.includes("start_date") ? hidden : [...hidden, "start_date"] } : {}),
  };
}

export const useProjectViewStore = create<ProjectViewState>()(
  persist(
    (set) => ({
      ...DEFAULTS,
      setShowWorkspaceOwnedItems: (show) => set({ showWorkspaceOwnedItems: show }),
      setViewMode: (mode) =>
        set({ viewMode: mode, layout: mode === "comfortable" ? "board" : "table" }),
      setLayout: (layout) =>
        set({ layout, viewMode: layout === "board" ? "comfortable" : "compact" }),
      setGroupBy: (groupBy) => set({ groupBy }),
      toggleSort: (field) =>
        set((state) =>
          state.sortField === field
            ? { sortDirection: state.sortDirection === "asc" ? "desc" : "asc" }
            : {
                sortField: field,
                sortDirection: PROJECT_SORT_DEFAULT_DIRECTION[field],
              },
        ),
      setSortField: (field) =>
        set((state) =>
          state.sortField === field
            ? {}
            : {
                sortField: field,
                sortDirection: PROJECT_SORT_DEFAULT_DIRECTION[field],
              },
        ),
      setSortDirection: (direction) => set({ sortDirection: direction }),
      toggleColumn: (key) =>
        set((state) => ({
          hiddenColumns: state.hiddenColumns.includes(key)
            ? state.hiddenColumns.filter((k) => k !== key)
            : [...state.hiddenColumns, key],
        })),
      toggleFilter: (key, value) =>
        set((state) => {
          const list = state.filters[key] as string[];
          const next = list.includes(value)
            ? list.filter((v) => v !== value)
            : [...list, value];
          return { filters: { ...state.filters, [key]: next } };
        }),
      clearFilters: () => set({ filters: EMPTY_PROJECT_FILTERS }),
    }),
    {
      name: "multica_projects_view",
      version: 1,
      migrate: migrateProjectViewState,
      storage: createJSONStorage(() => createWorkspaceAwareStorage(defaultStorage)),
      partialize: (state) => ({
        viewMode: state.viewMode,
        layout: state.layout,
        groupBy: state.groupBy,
        sortField: state.sortField,
        sortDirection: state.sortDirection,
        hiddenColumns: state.hiddenColumns,
        filters: state.filters,
        showWorkspaceOwnedItems: state.showWorkspaceOwnedItems,
      }),
      // Deep-merge filters so a payload persisted before a filter dimension
      // existed still gets that key's default (avoids `.length` on
      // undefined). Same hardening as the other view stores.
      merge: (persisted, current) => {
        if (!persisted) return { ...current, ...DEFAULTS };
        const p = persisted as Partial<ProjectViewState>;
        return {
          ...current,
          ...p,
          filters: { ...EMPTY_PROJECT_FILTERS, ...(p.filters ?? {}) },
          // 2026-09-04 coder(lq): Ignore a legacy cached value so hiding the
          // preference cannot leave an old "on" state behind.
          showWorkspaceOwnedItems: false,
        };
      },
    }
  )
);

registerForWorkspaceRehydration(() => useProjectViewStore.persist.rehydrate());
