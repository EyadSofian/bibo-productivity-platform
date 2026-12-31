import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { getWidgetOverview, listBusinessEmployees, markReplyRead, sendEmployeeMessage, updateBusinessSettings } from "../api/endpoints";
import type { BusinessSettingsPatch, EmployeeReply, WidgetSection } from "../api/types";
import { useBusinesses } from "../app/useBusinesses";
import { fmtDateTime } from "../lib/format";
import { useAsync } from "../lib/useAsync";
import { Icon } from "../ui/Icon";
import { Badge, Empty, ErrorNote, LoadingRows, Toggle } from "../ui/kit";

const SECTIONS: WidgetSection[] = ["hours", "idle", "task", "tasks", "summary", "attendance", "messages"];
const IDLE_ALERT_MINUTES = [0, 5, 10, 15, 30, 60];
const MAX_MESSAGE = 1000;
const PANEL = "rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)] p-5 flex flex-col gap-4";

/** What employees see in the desktop widget, its alerts, and messages to them. */
export function WidgetSettings() {
  const { t } = useTranslation("app");
  const { selected, selectedId, reload } = useBusinesses();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const overview = useAsync(
    () => (selectedId ? getWidgetOverview(selectedId) : Promise.resolve(null)),
    [selectedId],
    30_000,
  );

  const patch = async (p: BusinessSettingsPatch) => {
    if (!selected) return;
    setSaving(true);
    setError(null);
    try {
      await updateBusinessSettings(selected.id, p);
      await reload();
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const enabled = selected?.widget_enabled ?? true;
  const shown = selected?.widget_sections ?? SECTIONS;
  const locked = !selected || saving;
  const hint = (key: WidgetSection) =>
    key === "tasks" && overview.data
      ? t(overview.data.qodo_linked ? "widget.section.tasksLinked" : "widget.section.tasksNotLinked")
      : t(`widget.section.${key}Hint`);

  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <div className={PANEL}>
        <div>
          <h3 className="text-base font-extrabold text-[var(--ink)]">{t("widget.title")}</h3>
          <p className="text-xs sm:text-sm text-[var(--ink-3)] mt-0.5">{t("widget.sub")}</p>
        </div>
        <ErrorNote error={error} />
        <Setting
          label={t("widget.enabled")}
          hint={t("widget.enabledHint")}
          checked={enabled}
          disabled={locked}
          onChange={(v) => void patch({ widget_enabled: v })}
        />
        <fieldset className="flex flex-col gap-3 border-0 border-t border-[var(--border)] m-0 p-0 pt-4" disabled={!enabled}>
          <legend className="sr-only">{t("widget.shows")}</legend>
          <span aria-hidden className="text-sm font-bold text-[var(--ink)]">{t("widget.shows")}</span>
          {SECTIONS.map((key) => (
            <Setting
              key={key}
              label={t(`widget.section.${key}`)}
              hint={hint(key)}
              checked={shown.includes(key)}
              disabled={locked || !enabled}
              onChange={(v) =>
                void patch({ widget_sections: SECTIONS.filter((s) => (s === key ? v : shown.includes(s))) })
              }
            />
          ))}
        </fieldset>
      </div>

      <div className="flex flex-col gap-5">
        <div className={PANEL}>
          <div>
            <h3 className="text-base font-extrabold text-[var(--ink)]">{t("widget.alerts")}</h3>
            <p className="text-xs sm:text-sm text-[var(--ink-3)] mt-0.5">{t("widget.alertsSub")}</p>
          </div>
          <Setting
            label={t("widget.newTask")}
            hint={t("widget.newTaskHint")}
            checked={selected?.notify_new_tasks ?? true}
            disabled={locked}
            onChange={(v) => void patch({ notify_new_tasks: v })}
          />
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-bold text-[var(--ink)]">{t("widget.idleAlert")}</span>
            <select
              className="wf-select"
              disabled={locked}
              value={selected?.idle_alert_minutes ?? 10}
              onChange={(e) => void patch({ idle_alert_minutes: Number(e.target.value) })}
            >
              {IDLE_ALERT_MINUTES.map((m) => (
                <option key={m} value={m}>
                  {m === 0 ? t("widget.idleOff") : t("settings.minutes", { count: m })}
                </option>
              ))}
            </select>
            <span className="text-xs text-[var(--ink-3)]">{t("widget.idleAlertHint")}</span>
          </label>
        </div>
        {selectedId ? <Composer businessId={selectedId} onSent={overview.reload} /> : null}
      </div>

      {selectedId ? <Inbox businessId={selectedId} replies={overview.data?.replies ?? []} onRead={overview.reload} /> : null}

      <div className={`${PANEL} lg:col-span-2`}>
        <h3 className="text-base font-extrabold text-[var(--ink)]">{t("widget.sent")}</h3>
        <ErrorNote error={overview.error} onRetry={overview.reload} />
        {overview.loading && !overview.data ? (
          <LoadingRows rows={2} />
        ) : !overview.data?.messages.length ? (
          <Empty icon="bell" title={t("widget.noneSent")} />
        ) : (
          <ul className="list-none m-0 p-0 divide-y divide-[var(--border)]">
            {overview.data.messages.map((m) => (
              <li key={m.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1.5 py-3">
                <p dir="auto" className="m-0 min-w-0 flex-1 basis-64 text-sm text-[var(--ink)] whitespace-pre-wrap break-words">{m.body}</p>
                <span className="flex items-center gap-2.5 text-xs text-[var(--ink-3)]">
                  {fmtDateTime(Date.parse(m.created_at) / 1000)}
                  <Badge tone={m.read_count === m.recipients.length ? "emerald" : "slate"}>
                    {t("widget.readBy", { read: m.read_count, total: m.recipients.length })}
                  </Badge>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** What employees wrote to management. */
function Inbox({ businessId, replies, onRead }: { businessId: string; replies: EmployeeReply[]; onRead: () => void }) {
  const { t } = useTranslation("app");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const read = async (id: string) => {
    setBusy(id);
    setError(null);
    try {
      await markReplyRead(businessId, id);
      onRead();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className={`${PANEL} lg:col-span-2`}>
      <h3 className="text-base font-extrabold text-[var(--ink)]">{t("widget.inbox")}</h3>
      <ErrorNote error={error} />
      {replies.length === 0 ? (
        <Empty icon="bell" title={t("widget.inboxNone")} />
      ) : (
        <ul className="list-none m-0 p-0 divide-y divide-[var(--border)]">
          {replies.map((r) => (
            <li key={r.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1.5 py-3">
              <div className="min-w-0 flex-1 basis-64">
                <span className="text-sm font-bold text-[var(--ink)]"><bdi>{r.name}</bdi></span>
                <p dir="auto" className="m-0 text-sm text-[var(--ink)] whitespace-pre-wrap break-words">{r.body}</p>
              </div>
              <span className="flex items-center gap-2.5 text-xs text-[var(--ink-3)]">
                {fmtDateTime(Date.parse(r.created_at) / 1000)}
                {r.read ? (
                  <Badge tone="slate">{t("widget.inboxRead")}</Badge>
                ) : (
                  <button type="button" className="btn btn-sm" disabled={busy === r.id} onClick={() => void read(r.id)}>{t("widget.inboxMark")}</button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Setting({ label, hint, ...toggle }: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <Toggle
      {...toggle}
      label={
        <span className="flex flex-col">
          <span className="font-bold text-sm text-[var(--ink)]">{label}</span>
          <span className="text-xs text-[var(--ink-3)] font-normal">{hint}</span>
        </span>
      }
    />
  );
}

function Composer({ businessId, onSent }: { businessId: string; onSent: () => void }) {
  const { t } = useTranslation("app");
  const [body, setBody] = useState("");
  const [picked, setPicked] = useState<string[] | null>(null); // null = everyone
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [sentTo, setSentTo] = useState<number | null>(null);
  const employees = useAsync(() => listBusinessEmployees(businessId), [businessId]);
  const list = employees.data?.employees ?? [];

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSending(true);
    setError(null);
    setSentTo(null);
    try {
      const res = await sendEmployeeMessage(
        businessId,
        picked ? { body: body.trim(), user_ids: picked } : { body: body.trim(), all: true },
      );
      setSentTo(res.recipients);
      setBody("");
      onSent();
    } catch (err) {
      setError(err);
    } finally {
      setSending(false);
    }
  };

  return (
    <form className={PANEL} onSubmit={(e) => void submit(e)}>
      <div>
        <h3 className="text-base font-extrabold text-[var(--ink)]">{t("widget.message")}</h3>
        <p className="text-xs sm:text-sm text-[var(--ink-3)] mt-0.5">{t("widget.messageSub")}</p>
      </div>
      <ErrorNote error={error ?? employees.error} />
      {sentTo !== null ? (
        <div className="alert alert-ok" role="status">
          <Icon name="checkCircle" size={17} />
          <span>{t("widget.sentTo", { count: sentTo })}</span>
        </div>
      ) : null}
      <label className="flex flex-col gap-1.5">
        <span className="text-sm font-bold text-[var(--ink)]">{t("widget.to")}</span>
        <select
          className="wf-select"
          value={picked ? "some" : "all"}
          onChange={(e) => setPicked(e.target.value === "all" ? null : [])}
        >
          <option value="all">{t("widget.everyone", { count: list.length })}</option>
          <option value="some">{t("widget.chosen")}</option>
        </select>
      </label>
      {picked ? (
        <div className="max-h-44 overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--surface)] p-1.5">
          {list.map((person) => (
            <label key={person.id} className="flex items-center gap-2.5 px-2.5 py-1.5 text-sm text-[var(--ink)] cursor-pointer">
              <input
                type="checkbox"
                checked={picked.includes(person.id)}
                onChange={(e) =>
                  setPicked(e.target.checked ? [...picked, person.id] : picked.filter((id) => id !== person.id))
                }
              />
              <bdi>{person.display_name || person.email || person.username}</bdi>
            </label>
          ))}
        </div>
      ) : null}
      <label className="flex flex-col gap-1.5">
        <span className="text-sm font-bold text-[var(--ink)]">{t("widget.text")}</span>
        <textarea
          className="wf-textarea"
          dir="auto"
          rows={3}
          maxLength={MAX_MESSAGE}
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
      </label>
      <div>
        <button type="submit" className="btn btn-primary" disabled={sending || !body.trim() || picked?.length === 0}>
          {t(sending ? "widget.sending" : "widget.send")}
        </button>
      </div>
    </form>
  );
}
