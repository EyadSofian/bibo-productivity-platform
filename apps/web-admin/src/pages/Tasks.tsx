import { useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { cancelTask, createTask, getTaskAnalysis, getTaskTimeline, listBusinessEmployees, listTasks } from "../api/endpoints";
import { ApiError, type TaskPriority, type TaskStatus, type WorkTask } from "../api/types";
import { usePageHeader } from "../app/AppShell";
import { useBusinesses } from "../app/useBusinesses";
import { fmtDateTime, fmtDuration } from "../lib/format";
import { useAsync } from "../lib/useAsync";
import { Icon } from "../ui/Icon";
import { Avatar, Badge, Card, Dialog, Empty, ErrorNote, LoadingRows, Segmented, UsageList, type Tone } from "../ui/kit";
import { PageMotion } from "../ui/motion";

type Filter = "open" | "done" | "all";

const STATUS_TONE: Record<TaskStatus, Tone> = {
  assigned: "slate",
  in_progress: "blue",
  paused: "orange",
  completed: "emerald",
  cancelled: "slate",
};

const PRIORITY_TONE: Record<TaskPriority, Tone> = {
  low: "slate",
  normal: "slate",
  high: "orange",
  urgent: "rose",
};

export default function Tasks() {
  const { t } = useTranslation("app");
  const { selectedId } = useBusinesses();
  const [filter, setFilter] = useState<Filter>("open");
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<WorkTask | null>(null);

  const tasks = useAsync(
    () => (selectedId ? listTasks(selectedId) : Promise.resolve({ tasks: [] as WorkTask[] })),
    [selectedId],
    30_000,
  );
  const employees = useAsync(
    () => (selectedId ? listBusinessEmployees(selectedId) : Promise.resolve({ employees: [] })),
    [selectedId],
  );

  const all = tasks.data?.tasks ?? [];
  const list = useMemo(
    () =>
      all
        .filter((task) =>
          filter === "all"
            ? true
            : filter === "done"
              ? task.status === "completed" || task.status === "cancelled"
              : task.status !== "completed" && task.status !== "cancelled",
        )
        .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at)),
    [all, filter],
  );
  const running = all.filter((task) => task.status === "in_progress").length;

  usePageHeader(t("tasks.title"), t("tasks.subtitle", { count: all.length, running }));

  return (
    <PageMotion>
      <Card
        title={t("tasks.listTitle")}
        icon="tasks"
        iconTone="blue"
        actions={
          <div className="flex flex-wrap items-center gap-2.5">
            <Segmented<Filter>
              value={filter}
              onChange={setFilter}
              label={t("tasks.filter")}
              options={[
                { value: "open", label: t("tasks.open") },
                { value: "done", label: t("tasks.done") },
                { value: "all", label: t("tasks.all") },
              ]}
            />
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setCreating(true)}>
              <Icon name="plus" size={16} />
              <span className="hidden sm:inline">{t("tasks.new")}</span>
            </button>
          </div>
        }
      >
        <ErrorNote error={tasks.error} onRetry={tasks.reload} />
        {tasks.loading && !tasks.data ? (
          <LoadingRows rows={5} />
        ) : list.length === 0 ? (
          <Empty
            icon="tasks"
            title={t("tasks.none")}
            action={
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setCreating(true)}>
                <Icon name="plus" size={15} />
                {t("tasks.new")}
              </button>
            }
          >
            {t("tasks.noneHint")}
          </Empty>
        ) : (
          <div className="overflow-x-auto -mx-2 px-2">
            <table className="w-full border-collapse text-start">
              <thead>
                <tr className="border-b border-[var(--border)] text-xs font-bold text-[var(--ink-3)]">
                  <th className="py-3 px-3 text-start">{t("tasks.task")}</th>
                  <th className="py-3 px-3 text-start">{t("tasks.assignee")}</th>
                  <th className="py-3 px-3 text-start">{t("table.status")}</th>
                  <th className="py-3 px-3 text-end">{t("tasks.tracked")}</th>
                  <th className="py-3 px-3 text-end hidden sm:table-cell">{t("tasks.due")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)] text-sm">
                {list.map((task) => (
                  <tr
                    key={task.id}
                    className="group cursor-pointer hover:bg-[var(--surface-subtle)] transition-colors"
                    onClick={() => setSelected(task)}
                  >
                    <td className="py-3.5 px-3">
                      <div className="flex flex-col gap-1.5">
                        <span className="font-bold text-[var(--ink)] group-hover:text-[var(--brand)] transition-colors">
                          {task.title}
                        </span>
                        {task.priority !== "normal" || task.work_type ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {task.priority !== "normal" ? (
                              <Badge tone={PRIORITY_TONE[task.priority]}>{t(`tasks.priority.${task.priority}`)}</Badge>
                            ) : null}
                            {task.work_type ? <Badge tone="slate">{task.work_type}</Badge> : null}
                          </div>
                        ) : null}
                      </div>
                    </td>
                    <td className="py-3.5 px-3">
                      <span className="inline-flex items-center gap-2.5">
                        <Avatar name={task.assignee_name || "?"} size="sm" />
                        <span className="font-semibold text-[var(--ink)]">{task.assignee_name}</span>
                      </span>
                    </td>
                    <td className="py-3.5 px-3">
                      <Badge tone={STATUS_TONE[task.status]}>
                        {task.status === "in_progress" ? <span className="dot dot-active dot-pulse-ok" /> : null}
                        {t(`tasks.status.${task.status}`)}
                      </Badge>
                    </td>
                    <td className="py-3.5 px-3 text-end font-extrabold text-[var(--ink)] num">
                      {fmtDuration(task.tracked_seconds)}
                      {task.estimated_minutes ? (
                        <span className="font-semibold text-[var(--ink-3)]"> / {fmtDuration(task.estimated_minutes * 60)}</span>
                      ) : null}
                    </td>
                    <td className="py-3.5 px-3 text-end text-xs font-medium text-[var(--ink-3)] hidden sm:table-cell">
                      {task.due_at ? fmtDateTime(Date.parse(task.due_at) / 1000) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <NewTask
        open={creating}
        businessId={selectedId}
        employees={employees.data?.employees ?? []}
        onClose={() => setCreating(false)}
        onCreated={() => {
          setCreating(false);
          tasks.reload();
        }}
      />
      <TaskDetail
        task={selected}
        onClose={() => setSelected(null)}
        onChanged={() => {
          setSelected(null);
          tasks.reload();
        }}
      />
    </PageMotion>
  );
}

function NewTask({
  open,
  businessId,
  employees,
  onClose,
  onCreated,
}: {
  open: boolean;
  businessId: string | null;
  employees: Array<{ id: string; display_name: string }>;
  onClose: () => void;
  onCreated: () => void;
}) {
  const { t } = useTranslation("app");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [assignee, setAssignee] = useState("");
  const [priority, setPriority] = useState<TaskPriority>("normal");
  const [estimate, setEstimate] = useState("");
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!businessId) return;
    setBusy(true);
    setError(null);
    try {
      await createTask({
        business_id: businessId,
        assignee_user_id: assignee,
        title: title.trim(),
        description: description.trim(),
        priority,
        estimated_minutes: estimate ? Math.max(1, Math.round(Number(estimate) * 60)) : null,
        due_at: due ? new Date(due).toISOString() : null,
      });
      setTitle("");
      setDescription("");
      setEstimate("");
      setDue("");
      onCreated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t("errors.network", { ns: "common" }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title={t("tasks.newTitle")}>
      <form className="flex flex-col gap-4" onSubmit={submit}>
        {error ? <div className="alert alert-danger">{error}</div> : null}
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-bold text-[var(--ink)]">{t("tasks.titleField")}</span>
          <input className="wf-input" required dir="auto" value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-bold text-[var(--ink)]">{t("tasks.assignee")}</span>
          <select className="wf-select" required value={assignee} onChange={(e) => setAssignee(e.target.value)}>
            <option value="" disabled>
              {t("tasks.pickAssignee")}
            </option>
            {employees.map((emp) => (
              <option key={emp.id} value={emp.id}>
                {emp.display_name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-bold text-[var(--ink)]">{t("tasks.description")}</span>
          <textarea className="wf-textarea" dir="auto" value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <div className="grid sm:grid-cols-2 gap-4">
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-bold text-[var(--ink)]">{t("tasks.priorityLabel")}</span>
            <select className="wf-select" value={priority} onChange={(e) => setPriority(e.target.value as TaskPriority)}>
              {(["low", "normal", "high", "urgent"] as const).map((p) => (
                <option key={p} value={p}>
                  {t(`tasks.priority.${p}`)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-bold text-[var(--ink)]">{t("tasks.estimate")}</span>
            <input
              className="wf-input"
              type="number"
              min="0.25"
              step="0.25"
              inputMode="decimal"
              value={estimate}
              onChange={(e) => setEstimate(e.target.value)}
            />
          </label>
        </div>
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-bold text-[var(--ink)]">{t("tasks.due")}</span>
          <input className="wf-input" type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} />
        </label>
        <div className="flex items-center justify-end gap-2 pt-2">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            {t("actions.cancel", { ns: "common" })}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || !assignee}>
            {busy ? t("actions.saving", { ns: "common" }) : t("tasks.create")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function TaskDetail({ task, onClose, onChanged }: { task: WorkTask | null; onClose: () => void; onChanged: () => void }) {
  const { t } = useTranslation("app");
  const [cancelling, setCancelling] = useState(false);
  const detail = useAsync(
    async () => {
      if (!task) return null;
      const [timeline, analysis] = await Promise.all([
        getTaskTimeline(task.id).catch(() => null),
        getTaskAnalysis(task.id).catch(() => null),
      ]);
      return { timeline, analysis };
    },
    [task?.id],
  );
  if (!task) return <Dialog open={false} onClose={onClose} title="">{null}</Dialog>;

  const apps = detail.data?.timeline?.applications ?? [];
  const analysis = detail.data?.analysis;
  const closed = task.status === "completed" || task.status === "cancelled";

  return (
    <Dialog open onClose={onClose} title={task.title} wide>
      <div className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={STATUS_TONE[task.status]}>{t(`tasks.status.${task.status}`)}</Badge>
          <Badge tone={PRIORITY_TONE[task.priority]}>{t(`tasks.priority.${task.priority}`)}</Badge>
          <Badge tone="slate">
            <Icon name="user" size={13} />
            {task.assignee_name}
          </Badge>
          <Badge tone="blue" className="num">
            <Icon name="clock" size={13} />
            {fmtDuration(task.tracked_seconds)}
          </Badge>
        </div>

        {task.description ? (
          <p className="text-sm text-[var(--ink-2)] whitespace-pre-wrap leading-relaxed bg-[var(--surface-subtle)] p-4 rounded-2xl border border-[var(--border)]">
            {task.description}
          </p>
        ) : null}

        {detail.loading ? (
          <LoadingRows rows={3} />
        ) : (
          <>
            {analysis && analysis.insights.length > 0 ? (
              <div className="flex flex-col gap-2.5">
                {analysis.insights.map((i) => (
                  <div
                    key={i.code}
                    className={`alert ${i.tone === "positive" ? "alert-ok" : i.tone === "watch" ? "alert-warn" : ""}`}
                  >
                    <Icon name={i.tone === "watch" ? "alert" : i.tone === "positive" ? "checkCircle" : "info"} size={18} />
                    <span className="leading-relaxed">
                      <strong className="block font-bold">{i.title}</strong>
                      {i.detail}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            <div className="flex flex-col gap-3">
              <h3 className="text-sm font-extrabold text-[var(--ink)]">{t("tasks.appsUsed")}</h3>
              <UsageList
                items={apps.map((a) => ({ key: a.app_name, name: a.app_name, seconds: a.seconds }))}
                total={apps.reduce((s, a) => s + a.seconds, 0)}
                format={fmtDuration}
                emptyTitle={t("tasks.noEvidence")}
              />
            </div>
          </>
        )}

        {!closed ? (
          <div className="flex justify-end pt-2 border-t border-[var(--border)]">
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={cancelling}
              onClick={async () => {
                setCancelling(true);
                try {
                  await cancelTask(task.id);
                  onChanged();
                } finally {
                  setCancelling(false);
                }
              }}
            >
              <Icon name="x" size={15} />
              {t("tasks.cancel")}
            </button>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
