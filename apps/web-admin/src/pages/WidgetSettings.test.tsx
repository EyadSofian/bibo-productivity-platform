import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BUSINESS, renderPage } from "../test/render";

vi.mock("../api/endpoints", () => ({
  listMyBusinesses: vi.fn(),
  listBusinessEmployees: vi.fn(),
  getWidgetOverview: vi.fn(),
  sendEmployeeMessage: vi.fn(),
  markReplyRead: vi.fn(),
  updateBusinessSettings: vi.fn(),
}));

import * as api from "../api/endpoints";
import { WidgetSettings } from "./WidgetSettings";

const person = (id: string, name: string) => ({
  id, email: "", display_name: name, department_id: null, department_name: "", job_role_id: null, job_role_name: "",
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.listMyBusinesses).mockResolvedValue({ businesses: [BUSINESS] });
  vi.mocked(api.listBusinessEmployees).mockResolvedValue({ employees: [person("e1", "Omar"), person("e2", "Sara")] });
  vi.mocked(api.getWidgetOverview).mockResolvedValue({
    qodo_linked: false,
    messages: [{ id: "m1", body: "Meeting at 3", created_at: "2026-12-24T10:00:00Z", recipients: ["e1", "e2"], read_count: 1 }],
  });
  vi.mocked(api.updateBusinessSettings).mockResolvedValue({ status: "ok" });
  vi.mocked(api.sendEmployeeMessage).mockResolvedValue({ id: "m2", recipients: 1 });
});

describe("WidgetSettings", () => {
  it("turns the widget off and hides one section without touching the others", async () => {
    await renderPage(<WidgetSettings />);
    const summary = await screen.findByRole("switch", { name: /Day summary/ });
    await waitFor(() => expect((summary as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(summary);
    await waitFor(() =>
      expect(api.updateBusinessSettings).toHaveBeenCalledWith(BUSINESS.id, {
        widget_sections: ["hours", "idle", "task", "tasks", "attendance", "messages"],
      }),
    );
    const enabled = screen.getByRole("switch", { name: /Show the bubble/ });
    await waitFor(() => expect((enabled as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(enabled);
    await waitFor(() => expect(api.updateBusinessSettings).toHaveBeenCalledWith(BUSINESS.id, { widget_enabled: false }));
  });

  it("says when Qodo is not linked, and who read a message", async () => {
    await renderPage(<WidgetSettings />);
    expect(await screen.findByText(/Qodo isn't linked yet/)).toBeTruthy();
    expect(screen.getByText("Read by 1 of 2")).toBeTruthy();
  });

  it("shows what employees wrote and marks it read", async () => {
    const reply = { id: "r1", body: "Can I leave early?", created_at: "2026-12-24T10:00:00Z", read: false, user_id: "e2", name: "Sara" };
    vi.mocked(api.getWidgetOverview).mockResolvedValue({ qodo_linked: false, messages: [], replies: [reply] });
    vi.mocked(api.markReplyRead).mockResolvedValue({ status: "ok" });
    await renderPage(<WidgetSettings />);
    expect(await screen.findByText("Can I leave early?")).toBeTruthy();
    vi.mocked(api.getWidgetOverview).mockResolvedValue({ qodo_linked: false, messages: [], replies: [{ ...reply, read: true }] });
    fireEvent.click(screen.getByRole("button", { name: "Mark as read" }));
    await waitFor(() => expect(api.markReplyRead).toHaveBeenCalledWith(BUSINESS.id, "r1"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Mark as read" })).toBeNull());
  });

  it("never sends to everyone when no chosen employee is ticked", async () => {
    await renderPage(<WidgetSettings />);
    fireEvent.change(await screen.findByLabelText("Message"), { target: { value: " Call me " } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "some" } });
    const send = screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(await screen.findByLabelText("Sara"));
    fireEvent.click(send);
    await waitFor(() => expect(api.sendEmployeeMessage).toHaveBeenCalledWith(BUSINESS.id, { body: "Call me", user_ids: ["e2"] }));
    expect(await screen.findByText("Sent to 1 employee.")).toBeTruthy();
  });
});
