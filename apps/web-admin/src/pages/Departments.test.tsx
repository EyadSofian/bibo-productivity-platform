import { fireEvent, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BUSINESS, renderPage } from "../test/render";
import type { OdooDepartment, OdooDepartmentDetail, ReportEmployee } from "../api/types";

vi.mock("../api/endpoints", () => ({
  listMyBusinesses: vi.fn(),
  reportEmployees: vi.fn(),
  reportDepartments: vi.fn(),
  reportDepartment: vi.fn(),
}));

import * as api from "../api/endpoints";
import Departments from "./Departments";
import DepartmentDetail from "./DepartmentDetail";
import { ApiError } from "../api/types";

function roster(id: string, over: Partial<ReportEmployee>): ReportEmployee {
  return {
    id,
    email: `${id}@engosoft.com`,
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

const SALES: OdooDepartment = {
  id: 7,
  business_id: BUSINESS.id,
  name: "Sales",
  path: "Board / Sales",
  parent_id: 1,
  manager: { name: "Karim Fathy", user_id: "u-karim" },
  employees_total: 3,
  tracked_user_ids: ["u-karim", "u-sara"],
};
const BOARD: OdooDepartment = {
  id: 1,
  business_id: BUSINESS.id,
  name: "Board",
  path: "Board",
  parent_id: null,
  manager: { name: "Mona Adel", user_id: null },
  employees_total: 1,
  tracked_user_ids: [],
};
const FOREIGN: OdooDepartment = { ...BOARD, id: 99, business_id: "another-business", name: "Elsewhere" };

const SALES_DETAIL: OdooDepartmentDetail = {
  department: SALES,
  children: [{ id: 8, name: "Inside Sales", employees_total: 2 }],
  employees: [
    { odoo_id: 101, name: "Karim Fathy", name_ar: "كريم فتحي", job: "Sales Manager", email: "karim@engosoft.com", manager: "Mona Adel", user_id: "u-karim" },
    { odoo_id: 102, name: "Sara Nabil", name_ar: "سارة نبيل", job: "Sales Rep", email: "sara@engosoft.com", manager: "Karim Fathy", user_id: "u-sara" },
    { odoo_id: 103, name: "Omar Said", name_ar: "", job: "Sales Rep", email: "omar@engosoft.com", manager: "Karim Fathy", user_id: null },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.listMyBusinesses).mockResolvedValue({ businesses: [BUSINESS] });
  vi.mocked(api.reportEmployees).mockResolvedValue({
    employees: [
      roster("u-karim", { presence_state: "active", active_today_s: 3 * 3600, idle_today_s: 3600 }),
      roster("u-sara", { presence_state: "offline", active_today_s: 3600, idle_today_s: 3600 }),
    ],
  });
  vi.mocked(api.reportDepartments).mockResolvedValue({ departments: [SALES, BOARD, FOREIGN] });
  vi.mocked(api.reportDepartment).mockResolvedValue(SALES_DETAIL);
});

describe("Departments", () => {
  it("renders a card per department of the selected company with links and today's figures", async () => {
    await renderPage(<Departments />);
    const sales = (await screen.findByRole("link", { name: "Sales" })).closest("article")!;
    expect(screen.getByRole("link", { name: "Sales" }).getAttribute("href")).toBe("/departments/7");
    expect(screen.getByRole("link", { name: "Board" }).getAttribute("href")).toBe("/departments/1");
    expect(screen.queryByText("Elsewhere")).toBeNull();

    const card = within(sales as HTMLElement);
    // A linked head links to their employee page.
    expect(card.getByRole("link", { name: /Karim Fathy/ }).getAttribute("href")).toBe("/employees/u-karim");
    expect(card.getByText("2 of 3")).toBeTruthy();
    expect(await card.findByText("4h")).toBeTruthy(); // worked today, once the roster lands
    expect(card.getByText("1")).toBeTruthy(); // online now
    expect(card.getByText("38%")).toBeTruthy(); // (25% + 50%) / 2

    // A head without a tracking account is plain text.
    const board = within(screen.getByRole("link", { name: "Board" }).closest("article") as HTMLElement);
    expect(board.queryByRole("link", { name: /Mona Adel/ })).toBeNull();
    expect(board.getByText("Mona Adel")).toBeTruthy();
  });

  it("shows an empty state without Odoo data", async () => {
    vi.mocked(api.reportDepartments).mockResolvedValue({ departments: [] });
    await renderPage(<Departments />);
    expect(await screen.findByText("No departments yet")).toBeTruthy();
  });
});

describe("DepartmentDetail", () => {
  const open = () => renderPage(<DepartmentDetail />, { path: "/departments/7", route: "/departments/:id" });

  it("splits tracked employees from the ones not tracked yet", async () => {
    await open();
    const tracked = (await screen.findByRole("table")) as HTMLElement;
    expect(within(tracked).getByRole("link", { name: /Karim Fathy/ }).getAttribute("href")).toBe("/employees/u-karim");
    expect(within(tracked).getByRole("link", { name: /Sara Nabil/ }).getAttribute("href")).toBe("/employees/u-sara");
    expect(within(tracked).queryByText("Omar Said")).toBeNull();

    const untracked = screen.getByRole("heading", { name: "Not tracked yet" }).closest("section") as HTMLElement;
    expect(within(untracked).getByText("Omar Said")).toBeTruthy();
    expect(within(untracked).queryByText("Sara Nabil")).toBeNull();

    expect(screen.getByRole("link", { name: /Inside Sales/ }).getAttribute("href")).toBe("/departments/8");
    expect(api.reportDepartment).toHaveBeenCalledWith("7", BUSINESS.id);
  });

  it("filters both lists by name", async () => {
    await open();
    await screen.findByRole("table");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "sara" } });
    expect(screen.queryByRole("link", { name: /Karim Fathy/ })).toBeTruthy(); // the head link in the header stays
    expect(within(screen.getByRole("table")).queryByText("Karim Fathy")).toBeNull();
    expect(within(screen.getByRole("table")).getByText("Sara Nabil")).toBeTruthy();
    expect(screen.queryByText("Omar Said")).toBeNull();

    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "omar" } });
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText("No one matches this search.")).toBeTruthy();
    expect(screen.getByText("Omar Said")).toBeTruthy();
  });

  it("matches Arabic names and shows them in Arabic", async () => {
    await renderPage(<DepartmentDetail />, { path: "/departments/7", route: "/departments/:id", lang: "ar" });
    await screen.findByRole("table");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "سارة" } });
    expect(within(screen.getByRole("table")).getByText("سارة نبيل")).toBeTruthy();
    expect(within(screen.getByRole("table")).queryByText("كريم فتحي")).toBeNull();
  });

  it("says when the department does not exist", async () => {
    vi.mocked(api.reportDepartment).mockRejectedValue(new ApiError(404, "not found", null));
    await open();
    expect(await screen.findByText("This department was not found.")).toBeTruthy();
  });
});
