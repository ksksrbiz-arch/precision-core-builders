/**
 * GanttChart Component — Task scheduling visualization with drag-and-drop
 *
 * Features:
 * - Horizontal task bars with date ranges (stacked bar chart: spacer + duration)
 * - Drag-and-drop task rescheduling via onTaskUpdate callback
 * - Weather-sensitive task highlighting
 * - Finish-to-start dependency connectors (red when a task starts too early)
 * - Real-time updates via Supabase
 * - Mobile responsive
 */

import { useEffect, useState, useRef } from "react";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Cell,
  Rectangle,
} from "recharts";
import { CloudRain, Trash2 } from "lucide-react";
import { ConfirmDelete } from "@/components/ConfirmDelete";
import { trpc } from "@/lib/trpc";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useIsMobile } from "@/hooks/useMobile";
import {
  findDependencyProblem,
  formatDependsOn,
  parseDependsOn,
} from "@shared/scheduleDeps";
import {
  BAR_CATEGORY_GAP,
  STATUS_COLORS,
  barTaskId,
  dateToISO,
  dependencyConnector,
  dragDaysFromPixels,
  getBarColor as barColorFor,
  getDateNum,
  shiftTaskDates,
  toBarOffsets,
} from "@/lib/ganttMath";

// ScheduleItem matches the Supabase schedule_items column names returned by
// the scheduleRouter.list query.
export interface ScheduleItem {
  id: number;
  project_id: number;
  title: string;
  status: "pending" | "in_progress" | "complete" | "blocked" | "deferred";
  weather_sensitive: boolean;
  planned_start?: string | null;
  planned_end?: string | null;
  assigned_to?: string | null;
  notes?: string | null;
  /** Comma-separated predecessor task ids (finish-to-start). */
  depends_on?: string | null;
}

/** Partial updates accepted by the task edit modal / save callback. */
export type ScheduleTaskPatch = {
  title?: string;
  status?: ScheduleItem["status"];
  plannedStart?: string;
  plannedEnd?: string;
  assignedTo?: string | null;
  notes?: string | null;
  weatherSensitive?: boolean;
  /** Predecessor ids as stored; `null` clears them. Omitted = unchanged. */
  dependsOn?: string | null;
};

export interface GanttChartProps {
  projectId: number;
  items?: ScheduleItem[];
  /** Called when a task bar is drag-rescheduled (dates only). */
  onTaskUpdate?: (taskId: number, startDate: Date, endDate: Date) => void;
  /** Called when the edit modal saves field changes. */
  onTaskSave?: (taskId: number, updates: ScheduleTaskPatch) => void;
  /** Called after the user confirms deleting a task from the edit modal. */
  onTaskDelete?: (taskId: number) => void;
  readOnly?: boolean;
}

interface GanttBarData {
  id: number;
  name: string;
  /** Days offset from the earliest task start (spacer). */
  start: number;
  /** Duration in days (the colored portion). */
  duration: number;
  status: string;
  weatherSensitive: boolean;
  startDate: string;
  endDate: string;
  /** Predecessor task ids that exist in this project. */
  deps: number[];
}

function getBarColor(bar: GanttBarData): string {
  return barColorFor(bar.status, bar.weatherSensitive);
}

/**
 * Stable default for `items`. A fresh `[]` default would be a new reference on
 * every render, re-firing the sync effect below (which depends on `items`) and
 * looping setTasks → render → setTasks once the schedule query resolves.
 */
const NO_ITEMS: ScheduleItem[] = [];

export function GanttChart({
  projectId,
  items = NO_ITEMS,
  onTaskUpdate,
  onTaskSave,
  onTaskDelete,
  readOnly = false,
}: GanttChartProps) {
  const [tasks, setTasks] = useState<ScheduleItem[]>(items);
  const [chartData, setChartData] = useState<GanttBarData[]>([]);
  const [draggingTaskId, setDraggingTaskId] = useState<number | null>(null);
  const [dragStartPos, setDragStartPos] = useState<number>(0);
  const [editingTask, setEditingTask] = useState<ScheduleItem | null>(null);
  const [editForm, setEditForm] = useState<{
    title: string;
    status: ScheduleItem["status"];
    plannedStart: string;
    plannedEnd: string;
    assignedTo: string;
    notes: string;
    weatherSensitive: boolean;
    dependsOn: number[];
  }>({
    title: "",
    status: "pending",
    plannedStart: "",
    plannedEnd: "",
    assignedTo: "",
    notes: "",
    weatherSensitive: false,
    dependsOn: [],
  });
  const [saving, setSaving] = useState(false);
  const isMobile = useIsMobile();
  const dragRef = useRef<HTMLDivElement>(null);
  /** Tracks whether the pointer moved enough to count as a drag (vs click). */
  const movedRef = useRef(false);

  // Fetch schedule items from database (overrides prop items when available)
  const { data: dbItems, isLoading } = trpc.schedule.list.useQuery({
    projectId,
  });

  // Prefer live query results; fall back to prop items (tests / parent-driven)
  useEffect(() => {
    if (dbItems) {
      // Map Supabase row fields to the ScheduleItem interface.
      const mapped: ScheduleItem[] = (dbItems as any[]).map(row => ({
        id: row.id,
        project_id: row.project_id,
        title: row.title ?? "",
        status: row.status ?? "pending",
        weather_sensitive: !!row.weather_sensitive,
        planned_start: row.planned_start ?? null,
        planned_end: row.planned_end ?? null,
        assigned_to: row.assigned_to ?? null,
        notes: row.notes ?? null,
        depends_on: row.depends_on ?? null,
      }));
      setTasks(mapped);
    } else if (items.length > 0) {
      setTasks(items);
    }
  }, [dbItems, items]);

  // Rebuild chart data whenever tasks change
  useEffect(() => {
    const withDates = tasks.filter(t => t.planned_start && t.planned_end);
    if (withDates.length === 0) {
      setChartData([]);
      return;
    }

    const timestamps = withDates.flatMap(t => [
      getDateNum(t.planned_start!),
      getDateNum(t.planned_end!),
    ]);
    const min = Math.min(...timestamps);

    const data: GanttBarData[] = withDates.map(task => {
      const { start, duration } = toBarOffsets(
        task.planned_start!,
        task.planned_end!,
        min
      );

      return {
        id: task.id,
        name: task.title,
        start,
        duration,
        status: task.status,
        weatherSensitive: task.weather_sensitive,
        startDate: task.planned_start!,
        endDate: task.planned_end!,
        deps: parseDependsOn(task.depends_on).filter(id => id !== task.id),
      };
    });

    setChartData(data);
  }, [tasks]);

  const openTaskEditor = (taskId: number) => {
    const task = tasks.find(t => t.id === taskId);
    if (!task) return;
    setEditingTask(task);
    setEditForm({
      title: task.title,
      status: task.status,
      plannedStart: task.planned_start ? task.planned_start.slice(0, 10) : "",
      plannedEnd: task.planned_end ? task.planned_end.slice(0, 10) : "",
      assignedTo: task.assigned_to ?? "",
      notes: task.notes ?? "",
      weatherSensitive: !!task.weather_sensitive,
      dependsOn: parseDependsOn(task.depends_on),
    });
  };

  // Drag-and-drop reschedule, or click-to-edit when pointer barely moved
  const handleBarMouseDown = (e: React.MouseEvent, taskId: number) => {
    setDraggingTaskId(taskId);
    setDragStartPos(e.clientX);
    movedRef.current = false;
  };

  useEffect(() => {
    if (draggingTaskId === null) return;

    const handleMouseMove = (e: MouseEvent) => {
      if (Math.abs(e.clientX - dragStartPos) > 4) {
        movedRef.current = true;
      }
    };

    const handleMouseUp = (e: MouseEvent) => {
      if (draggingTaskId === null) return;

      const task = tasks.find(t => t.id === draggingTaskId);
      const moved = e.clientX - dragStartPos;
      const wasClick = !movedRef.current && Math.abs(moved) <= 4;

      if (wasClick) {
        openTaskEditor(draggingTaskId);
      } else if (!readOnly && task?.planned_start && task?.planned_end) {
        const dragDays = dragDaysFromPixels(moved);
        const shifted = shiftTaskDates(
          task.planned_start,
          task.planned_end,
          dragDays
        );
        if (shifted) {
          if (onTaskUpdate) {
            onTaskUpdate(task.id, shifted.start, shifted.end);
          }

          // Optimistic update
          setTasks(prev =>
            prev.map(t =>
              t.id === draggingTaskId
                ? {
                    ...t,
                    planned_start: shifted.startISO,
                    planned_end: shifted.endISO,
                  }
                : t
            )
          );
        }
      }

      setDraggingTaskId(null);
      movedRef.current = false;
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };
  }, [draggingTaskId, dragStartPos, tasks, onTaskUpdate, readOnly]);

  // Custom tooltip
  const CustomTooltip = ({ active, payload }: any) => {
    if (!active || !payload?.length) return null;
    const bar = payload[0].payload as GanttBarData;
    return (
      <div className="bg-popover border border-border p-2 text-xs rounded shadow-lg">
        <p className="font-semibold text-foreground">{bar.name}</p>
        <p className="text-muted-foreground">
          {new Date(bar.startDate).toLocaleDateString()}
        </p>
        <p className="text-muted-foreground">
          {new Date(bar.endDate).toLocaleDateString()}
        </p>
        <p className="text-muted-foreground capitalize">
          {bar.status.replace("_", " ")}
        </p>
        {bar.weatherSensitive && (
          <p className="text-yellow-500 text-[10px] flex items-center gap-1 mt-1">
            <CloudRain className="h-3 w-3" />
            Weather-sensitive
          </p>
        )}
        {bar.deps.length > 0 && (
          <p className="text-muted-foreground text-[10px] mt-1">
            After: {predecessorNames(bar.deps).join(", ")}
          </p>
        )}
      </div>
    );
  };

  const closeEditor = () => {
    setEditingTask(null);
    setSaving(false);
  };

  const handleDelete = () => {
    if (!editingTask || readOnly || !onTaskDelete) return;
    const id = editingTask.id;
    // Optimistic: drop the bar immediately; the parent refetches on success.
    setTasks(prev => prev.filter(t => t.id !== id));
    onTaskDelete(id);
    closeEditor();
  };

  const handleSave = () => {
    if (!editingTask || readOnly) return;
    if (!editForm.title.trim()) return;

    const updates: ScheduleTaskPatch = {
      title: editForm.title.trim(),
      status: editForm.status,
      plannedStart: editForm.plannedStart
        ? new Date(editForm.plannedStart).toISOString()
        : undefined,
      plannedEnd: editForm.plannedEnd
        ? new Date(editForm.plannedEnd).toISOString()
        : undefined,
      assignedTo: editForm.assignedTo.trim() || null,
      notes: editForm.notes.trim() || null,
      weatherSensitive: editForm.weatherSensitive,
    };
    // Send predecessors only when they changed (undefined = leave as is).
    const originalDeps = formatDependsOn(
      parseDependsOn(editingTask.depends_on)
    );
    const nextDeps = formatDependsOn(editForm.dependsOn);
    if (nextDeps !== originalDeps) updates.dependsOn = nextDeps;

    setSaving(true);

    // Optimistic local update so the chart/list reflect immediately
    setTasks(prev =>
      prev.map(t =>
        t.id === editingTask.id
          ? {
              ...t,
              title: updates.title ?? t.title,
              status: updates.status ?? t.status,
              planned_start: updates.plannedStart ?? t.planned_start,
              planned_end: updates.plannedEnd ?? t.planned_end,
              // `null` means "cleared" — `??` would resurrect the old value.
              assigned_to:
                updates.assignedTo !== undefined
                  ? updates.assignedTo
                  : t.assigned_to,
              notes: updates.notes !== undefined ? updates.notes : t.notes,
              weather_sensitive:
                updates.weatherSensitive ?? t.weather_sensitive,
              depends_on:
                updates.dependsOn !== undefined
                  ? updates.dependsOn
                  : t.depends_on,
            }
          : t
      )
    );

    if (onTaskSave) {
      onTaskSave(editingTask.id, updates);
    }
    closeEditor();
  };

  if (isLoading) {
    return (
      <Card>
        <CardContent className="pt-6 flex items-center justify-center h-64">
          <div className="text-muted-foreground">Loading schedule…</div>
        </CardContent>
      </Card>
    );
  }

  if (chartData.length === 0) {
    return (
      <Card>
        <CardContent className="pt-6 flex items-center justify-center h-64">
          <div className="text-center">
            <p className="text-muted-foreground mb-2">No dated tasks</p>
            <p className="text-xs text-muted-foreground/70">
              Set planned start and end dates on tasks to see the Gantt chart.
            </p>
          </div>
        </CardContent>
      </Card>
    );
  }

  const chartHeight = Math.max(300, chartData.length * 44);

  // Dependency lookups for the connector lines, tooltip and mobile list.
  const barById = new Map(chartData.map(b => [b.id, b]));
  const rowById = new Map(chartData.map((b, i) => [b.id, i]));
  const titleById = new Map(tasks.map(t => [t.id, t.title]));
  const predecessorNames = (ids: number[]) =>
    ids.map(id => titleById.get(id)).filter((t): t is string => !!t);
  const hasConnectors = chartData.some(b => b.deps.some(d => barById.has(d)));

  /**
   * Duration bar with its incoming dependency connectors. The chart only gives
   * a bar its own rect, so each successor draws the line back to its
   * predecessors (see dependencyConnector). Red = it starts before a
   * predecessor finishes.
   */
  const renderBar = (props: any) => {
    const { x, y, width, height } = props;
    const id = barTaskId(props);
    const bar = id === null ? undefined : barById.get(id);
    const connectors = !bar
      ? []
      : bar.deps.flatMap(depId => {
          const pred = barById.get(depId);
          if (!pred) return [];
          const c = dependencyConnector(
            { x, y, width, height },
            {
              start: bar.start,
              duration: bar.duration,
              index: rowById.get(bar.id)!,
            },
            {
              start: pred.start,
              duration: pred.duration,
              index: rowById.get(depId)!,
            }
          );
          return c ? [{ depId, ...c }] : [];
        });
    return (
      <g>
        {connectors.map(c => (
          <g
            key={c.depId}
            data-testid="dependency-link"
            data-conflict={c.conflict ? "true" : "false"}
            pointerEvents="none"
          >
            <path
              d={c.path}
              fill="none"
              stroke={c.conflict ? "#ef4444" : "var(--muted-foreground)"}
              strokeWidth={1.25}
              strokeOpacity={c.conflict ? 0.95 : 0.75}
            />
            <path
              d={c.arrow}
              fill={c.conflict ? "#ef4444" : "var(--muted-foreground)"}
              fillOpacity={c.conflict ? 0.95 : 0.75}
            />
          </g>
        ))}
        <Rectangle {...props} />
      </g>
    );
  };

  return (
    <Card ref={dragRef}>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-lg">Project Schedule</CardTitle>
          <div className="flex items-center gap-4 text-xs text-muted-foreground">
            <div className="flex items-center gap-2">
              <div className="w-3 h-3 bg-yellow-500 rounded-sm" />
              <span>Weather-sensitive</span>
            </div>
            {!isMobile && (
              <span className="text-[10px]">
                {readOnly
                  ? "Click a bar to view details"
                  : "Click to edit · Drag to reschedule"}
              </span>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent>
        {isMobile ? (
          <ol className="space-y-3">
            {chartData.map(bar => (
              <li
                key={bar.id}
                role="button"
                tabIndex={0}
                onClick={() => openTaskEditor(bar.id)}
                onKeyDown={e => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    openTaskEditor(bar.id);
                  }
                }}
                className="border border-border/60 rounded p-3 flex gap-3 cursor-pointer hover:border-primary/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 transition-colors"
              >
                <span
                  className="mt-1 inline-block h-3 w-3 rounded-sm flex-shrink-0"
                  style={{ backgroundColor: getBarColor(bar) }}
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-foreground break-words">
                    {bar.name}
                  </p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {new Date(bar.startDate).toLocaleDateString()} –{" "}
                    {new Date(bar.endDate).toLocaleDateString()}
                  </p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1.5">
                    <span className="text-[11px] uppercase tracking-wider text-muted-foreground capitalize">
                      {bar.status.replace("_", " ")}
                    </span>
                    {bar.weatherSensitive && (
                      <span className="text-[11px] text-yellow-600 dark:text-yellow-500 flex items-center gap-1">
                        <CloudRain className="h-3 w-3" /> Weather
                      </span>
                    )}
                  </div>
                  {bar.deps.length > 0 && (
                    <p className="text-[11px] text-muted-foreground mt-1.5">
                      After: {predecessorNames(bar.deps).join(", ")}
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <div className="overflow-x-auto">
            <ResponsiveContainer width="100%" height={chartHeight}>
              <BarChart
                data={chartData}
                layout="vertical"
                margin={{ top: 10, right: 30, left: 180, bottom: 10 }}
                barCategoryGap={`${BAR_CATEGORY_GAP * 100}%`}
              >
                <CartesianGrid
                  strokeDasharray="3 3"
                  stroke="var(--border)"
                  horizontal={false}
                />
                <XAxis
                  type="number"
                  stroke="var(--muted-foreground)"
                  tick={{ fontSize: 11 }}
                  tickFormatter={v => `Day ${Math.round(Math.max(0, v))}`}
                />
                <YAxis
                  type="category"
                  dataKey="name"
                  width={170}
                  tick={{ fontSize: 11 }}
                  stroke="var(--muted-foreground)"
                />
                <Tooltip content={<CustomTooltip />} cursor={false} />

                {/* Transparent spacer pushes each bar to its start offset */}
                <Bar dataKey="start" stackId="gantt" fill="transparent" />

                {/* Colored duration bar */}
                <Bar
                  dataKey="duration"
                  stackId="gantt"
                  radius={[2, 2, 2, 2]}
                  shape={renderBar}
                  // Connector geometry reads the bar's final width, so no
                  // grow-in animation (it would also lag drag updates).
                  isAnimationActive={false}
                  style={{
                    cursor: readOnly
                      ? "pointer"
                      : draggingTaskId
                        ? "grabbing"
                        : "grab",
                  }}
                  onMouseDown={(
                    data: unknown,
                    _idx: number,
                    e: React.MouseEvent
                  ) => {
                    const id = barTaskId(data);
                    if (id !== null) handleBarMouseDown(e, id);
                  }}
                >
                  {chartData.map((entry, index) => (
                    <Cell
                      key={`cell-${index}`}
                      fill={getBarColor(entry)}
                      opacity={draggingTaskId === entry.id ? 0.6 : 0.85}
                    />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}

        {/* Legend */}
        <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs border-t border-border pt-4">
          <div className="space-y-2">
            <p className="font-semibold text-foreground">Status</p>
            {Object.entries(STATUS_COLORS).map(([status, color]) => (
              <div key={status} className="flex items-center gap-2">
                <div
                  className="w-3 h-3 rounded-sm"
                  style={{ backgroundColor: color }}
                />
                <span className="text-muted-foreground capitalize">
                  {status.replace("_", " ")}
                </span>
              </div>
            ))}
          </div>
          <div className="space-y-2">
            <p className="font-semibold text-foreground">Notes</p>
            <ul className="text-muted-foreground space-y-1">
              <li>• Yellow bars: Weather-sensitive tasks</li>
              <li>• Click a bar to {readOnly ? "view" : "edit"} details</li>
              {hasConnectors && (
                <li>
                  • Lines link a task to the one it follows;{" "}
                  <span className="text-red-500">red</span> means it starts
                  before that task ends
                </li>
              )}
              {!readOnly && <li>• Drag bars horizontally to reschedule</li>}
              <li>• Only tasks with dates are shown</li>
            </ul>
          </div>
        </div>
      </CardContent>

      {/* Task edit / view dialog (BOT-2) */}
      <Dialog
        open={!!editingTask}
        onOpenChange={open => {
          if (!open) closeEditor();
        }}
      >
        <DialogContent className="sm:max-w-md max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{readOnly ? "Task details" : "Edit task"}</DialogTitle>
            <DialogDescription>
              {readOnly
                ? "View-only schedule item details."
                : "Update title, status, dates, what it follows, assignee, or notes."}
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 py-2">
            <div className="grid gap-1.5">
              <label
                htmlFor="gantt-task-title"
                className="text-[11px] font-bold tracking-widest uppercase text-muted-foreground"
                style={{ fontFamily: "var(--font-condensed)" }}
              >
                Title
              </label>
              <input
                id="gantt-task-title"
                value={editForm.title}
                onChange={e =>
                  setEditForm(f => ({ ...f, title: e.target.value }))
                }
                disabled={readOnly}
                className="px-3 py-2 bg-input border border-border text-sm placeholder:text-muted-foreground/40 focus:outline-none focus:border-primary/60 disabled:opacity-60"
              />
            </div>

            <div className="grid gap-1.5">
              <label
                htmlFor="gantt-task-status"
                className="text-[11px] font-bold tracking-widest uppercase text-muted-foreground"
                style={{ fontFamily: "var(--font-condensed)" }}
              >
                Status
              </label>
              <select
                id="gantt-task-status"
                value={editForm.status}
                onChange={e =>
                  setEditForm(f => ({
                    ...f,
                    status: e.target.value as ScheduleItem["status"],
                  }))
                }
                disabled={readOnly}
                className="px-3 py-2 bg-input border border-border text-sm text-foreground focus:outline-none focus:border-primary/60 disabled:opacity-60"
              >
                <option value="pending">Pending</option>
                <option value="in_progress">In progress</option>
                <option value="complete">Complete</option>
                <option value="blocked">Blocked</option>
                <option value="deferred">Deferred</option>
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="grid gap-1.5">
                <label
                  htmlFor="gantt-task-start"
                  className="text-[11px] font-bold tracking-widest uppercase text-muted-foreground"
                  style={{ fontFamily: "var(--font-condensed)" }}
                >
                  Start
                </label>
                <input
                  id="gantt-task-start"
                  type="date"
                  value={editForm.plannedStart}
                  onChange={e =>
                    setEditForm(f => ({ ...f, plannedStart: e.target.value }))
                  }
                  disabled={readOnly}
                  className="px-3 py-2 bg-input border border-border text-sm text-foreground focus:outline-none focus:border-primary/60 disabled:opacity-60"
                />
              </div>
              <div className="grid gap-1.5">
                <label
                  htmlFor="gantt-task-end"
                  className="text-[11px] font-bold tracking-widest uppercase text-muted-foreground"
                  style={{ fontFamily: "var(--font-condensed)" }}
                >
                  End
                </label>
                <input
                  id="gantt-task-end"
                  type="date"
                  value={editForm.plannedEnd}
                  onChange={e =>
                    setEditForm(f => ({ ...f, plannedEnd: e.target.value }))
                  }
                  disabled={readOnly}
                  className="px-3 py-2 bg-input border border-border text-sm text-foreground focus:outline-none focus:border-primary/60 disabled:opacity-60"
                />
              </div>
            </div>

            <div className="grid gap-1.5">
              <label
                htmlFor="gantt-task-assignee"
                className="text-[11px] font-bold tracking-widest uppercase text-muted-foreground"
                style={{ fontFamily: "var(--font-condensed)" }}
              >
                Assignee
              </label>
              <input
                id="gantt-task-assignee"
                value={editForm.assignedTo}
                onChange={e =>
                  setEditForm(f => ({ ...f, assignedTo: e.target.value }))
                }
                disabled={readOnly}
                placeholder="Name or role"
                className="px-3 py-2 bg-input border border-border text-sm placeholder:text-muted-foreground/40 focus:outline-none focus:border-primary/60 disabled:opacity-60"
              />
            </div>

            {tasks.length > 1 && (
              <fieldset className="grid gap-1.5">
                <legend
                  className="text-[11px] font-bold tracking-widest uppercase text-muted-foreground mb-1.5"
                  style={{ fontFamily: "var(--font-condensed)" }}
                >
                  Starts after
                </legend>
                <div className="max-h-36 overflow-y-auto border border-border divide-y divide-border/50">
                  {tasks
                    .filter(t => t.id !== editingTask?.id)
                    .map(t => {
                      const checked = editForm.dependsOn.includes(t.id);
                      const loops =
                        !checked &&
                        editingTask !== null &&
                        findDependencyProblem(
                          editingTask.id,
                          [...editForm.dependsOn, t.id],
                          tasks.map(x => ({
                            id: x.id,
                            dependsOn: x.depends_on,
                          }))
                        ) !== null;
                      return (
                        <label
                          key={t.id}
                          className={`flex items-center gap-2 px-3 py-2 text-sm ${
                            readOnly || loops
                              ? "opacity-60"
                              : "cursor-pointer hover:bg-muted/30"
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={readOnly || loops}
                            onChange={e =>
                              setEditForm(f => ({
                                ...f,
                                dependsOn: e.target.checked
                                  ? [...f.dependsOn, t.id]
                                  : f.dependsOn.filter(id => id !== t.id),
                              }))
                            }
                            className="h-4 w-4 accent-primary"
                          />
                          <span className="min-w-0 flex-1 truncate">
                            {t.title}
                          </span>
                          {loops && (
                            <span className="text-[10px] text-muted-foreground">
                              would loop
                            </span>
                          )}
                        </label>
                      );
                    })}
                </div>
              </fieldset>
            )}

            <div className="grid gap-1.5">
              <label
                htmlFor="gantt-task-notes"
                className="text-[11px] font-bold tracking-widest uppercase text-muted-foreground"
                style={{ fontFamily: "var(--font-condensed)" }}
              >
                Notes
              </label>
              <textarea
                id="gantt-task-notes"
                value={editForm.notes}
                onChange={e =>
                  setEditForm(f => ({ ...f, notes: e.target.value }))
                }
                disabled={readOnly}
                rows={3}
                placeholder="Optional notes…"
                className="px-3 py-2 bg-input border border-border text-sm placeholder:text-muted-foreground/40 focus:outline-none focus:border-primary/60 resize-y disabled:opacity-60"
              />
            </div>

            <label className="flex items-center gap-2 text-sm text-foreground cursor-pointer select-none">
              <input
                type="checkbox"
                checked={editForm.weatherSensitive}
                onChange={e =>
                  setEditForm(f => ({
                    ...f,
                    weatherSensitive: e.target.checked,
                  }))
                }
                disabled={readOnly}
                className="h-4 w-4 accent-primary"
              />
              <span>Weather-sensitive</span>
            </label>
          </div>

          <DialogFooter className="gap-2 sm:gap-0">
            {!readOnly && onTaskDelete && (
              <ConfirmDelete
                trigger={
                  <button
                    type="button"
                    aria-label="Delete task"
                    className="mr-auto inline-flex items-center gap-1.5 px-3 py-2 border border-destructive/40 text-[11px] font-bold tracking-widest uppercase text-destructive hover:bg-destructive/10 transition-colors"
                    style={{ fontFamily: "var(--font-condensed)" }}
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Delete
                  </button>
                }
                title="Delete this task?"
                description="This removes the task from the project schedule. This can't be undone."
                confirmLabel="Delete task"
                onConfirm={handleDelete}
              />
            )}
            <button
              type="button"
              onClick={closeEditor}
              className="px-4 py-2 border border-border text-[11px] font-bold tracking-widest uppercase text-muted-foreground hover:text-foreground transition-colors"
              style={{ fontFamily: "var(--font-condensed)" }}
            >
              {readOnly ? "Close" : "Cancel"}
            </button>
            {!readOnly && (
              <button
                type="button"
                onClick={handleSave}
                disabled={saving || !editForm.title.trim()}
                className="px-5 py-2 bg-primary text-primary-foreground text-[11px] font-bold tracking-widest uppercase hover:bg-primary/85 disabled:opacity-50 transition-colors"
                style={{ fontFamily: "var(--font-condensed)" }}
              >
                {saving ? "Saving…" : "Save"}
              </button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
