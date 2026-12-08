import type { ReportEmployee } from "../api/types";

export interface DepartmentToday {
  /** Tracked people whose device reports them present (working, idle or online). */
  online: number;
  /** Sum of today's worked seconds. */
  workedS: number;
  /**
   * Mean of each person's idle share today, idle ÷ (worked + idle), over the
   * people with any time today. Null when nobody has time or the backend does
   * not report idle time yet.
   */
  idleShare: number | null;
}

/** Today's live figures for a department, from the roster the Employees page already loads. */
export function departmentToday(userIds: readonly string[], roster: ReadonlyMap<string, ReportEmployee>): DepartmentToday {
  let online = 0;
  let workedS = 0;
  let shares = 0;
  let counted = 0;
  for (const id of userIds) {
    const r = roster.get(id);
    if (!r) continue;
    if (r.presence_state && r.presence_state !== "offline") online += 1;
    workedS += r.active_today_s;
    if (typeof r.idle_today_s === "number") {
      const total = r.active_today_s + r.idle_today_s;
      if (total > 0) {
        shares += r.idle_today_s / total;
        counted += 1;
      }
    }
  }
  return { online, workedS, idleShare: counted > 0 ? shares / counted : null };
}

/** Idle share of one person today, or null when there is nothing to divide. */
export function idleShareOf(r: ReportEmployee | undefined): number | null {
  if (!r || typeof r.idle_today_s !== "number") return null;
  const total = r.active_today_s + r.idle_today_s;
  return total > 0 ? r.idle_today_s / total : null;
}
