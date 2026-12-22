import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { call as invoke } from "../api";
import { BrandMark } from "../ui";
import { Dashboard } from "../screens/Dashboard";
import { Permissions } from "../screens/Permissions";
import type { Session } from "../screens/Login";
import { AuthTitleBar } from "./AuthTitleBar";
import { VideoMonitoringStatus } from "./VideoMonitoringStatus";

type Props = {
  status: "tracking" | "paused" | "idle";
  session: Session;
  needsPermissions: boolean;
  onToggleTracking: () => Promise<void>;
};

export function EmployeeStatus({ status, session, needsPermissions, onToggleTracking }: Props) {
  const { t } = useTranslation();

  useEffect(() => {
    let alive = true;
    void invoke<{ required: boolean; state: string }[]>("permissions_status")
      .then((permissions) => {
        if (alive && !permissions.some((item) => item.required && item.state !== "granted")) {
          return getCurrentWindow().hide();
        }
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [session]);

  return (
    <main className="login welcome employee-status">
      <AuthTitleBar />
      <VideoMonitoringStatus />
      <BrandMark />
      <section className="login-card">
        <h1>{t("appLabel")}</h1>
        <p>{session.email}</p>
        <p role="status" aria-live="polite">{t(`status.${status}`)}</p>
        <p>{t("employeeStatus.description")}</p>
        {needsPermissions ? <Permissions /> : (
          <button className="auth-btn" type="button" onClick={() => void getCurrentWindow().hide().catch(() => {})}>
            {t("employeeStatus.background")}
          </button>
        )}
        <button className="btn" type="button" onClick={() => void onToggleTracking()}>
          {t(status === "paused" ? "media:liveResume" : "media:liveStop")}
        </button>
      </section>
      {!needsPermissions && <section className="employee-day"><Dashboard signedIn /></section>}
    </main>
  );
}
