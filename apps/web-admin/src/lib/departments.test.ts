import { describe, expect, it } from "vitest";
import type { ReportEmployee } from "../api/types";
import { departmentToday, idleShareOf } from "./departments";

function person(id: string, over: Partial<ReportEmployee>): ReportEmployee {
  return {
    id,
    email: "",
    display_name: id,
    last_seen: null,
    device_id: null,
    presence_state: "offline",
    current_app: null,
    current_window_title: null,
    presence_since: null,
    presence_seen_at: null,
    session_started_at: null,
    active_today_s: 0,
    active_yesterday_s: 0,
    screenshots_today: 0,
    screenshots_yesterday: 0,
    focus_pct_today: null,
    ...over,
  };
}

describe("departmentToday", () => {
  const roster = new Map(
    [
      person("a", { presence_state: "active", active_today_s: 3000, idle_today_s: 1000 }),
      person("b", { presence_state: "idle", active_today_s: 1000, idle_today_s: 1000 }),
      person("c", { presence_state: "offline", active_today_s: 0, idle_today_s: 0 }),
      person("other", { presence_state: "active", active_today_s: 9999, idle_today_s: 0 }),
    ].map((p) => [p.id, p]),
  );

  it("counts only the department's people", () => {
    const today = departmentToday(["a", "b", "c", "missing"], roster);
    expect(today.online).toBe(2);
    expect(today.workedS).toBe(4000);
    // (0.25 + 0.5) / 2: the person with no time today is left out.
    expect(today.idleShare).toBeCloseTo(0.375);
  });

  it("has no idle share without idle data", () => {
    const old = new Map([["a", person("a", { active_today_s: 100 })]]);
    expect(departmentToday(["a"], old).idleShare).toBeNull();
    expect(departmentToday([], roster)).toEqual({ online: 0, workedS: 0, idleShare: null });
  });

  it("gives one person's idle share", () => {
    expect(idleShareOf(roster.get("b"))).toBe(0.5);
    expect(idleShareOf(roster.get("c"))).toBeNull();
    expect(idleShareOf(undefined)).toBeNull();
  });
});
