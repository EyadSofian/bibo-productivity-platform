import { useState } from "react";
import { useTranslation } from "react-i18next";
import { resetEmployeePassword } from "../api/endpoints";
import { ApiError } from "../api/types";
import { Icon } from "../ui/Icon";
import { Dialog } from "../ui/kit";

const REASONS: Record<string, string> = {
  DIRECTORY_ACCOUNT: "resetPassword.directory",
  SHARED_ACCOUNT: "resetPassword.shared",
  ACCOUNT_INACTIVE: "resetPassword.inactive",
};

/** Owner-only: replaces an employee's password and shows the new one once.
 *  Mount it when it opens, so the password does not outlive the dialog. */
export function ResetPasswordDialog({
  businessId,
  employee,
  onClose,
}: {
  businessId: string;
  employee: { id: string; name: string; login: string };
  onClose: () => void;
}) {
  const { t } = useTranslation("app");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const reset = async () => {
    setBusy(true);
    setError(null);
    try {
      setPassword((await resetEmployeePassword(businessId, employee.id)).password);
    } catch (err) {
      const code = err instanceof ApiError ? (err.body as { code?: string } | null)?.code : undefined;
      if (code && REASONS[code]) setError(t(REASONS[code]));
      else setError(err instanceof ApiError ? err.message : t("errors.network", { ns: "common" }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onClose={onClose} title={password ? t("resetPassword.doneTitle") : t("resetPassword.title")}>
      {password ? (
        <div className="flex flex-col gap-4">
          <p className="text-sm text-[var(--ink-2)] leading-relaxed">{t("resetPassword.doneBody", { name: employee.name })}</p>
          <div className="rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)] p-4 flex flex-col gap-3">
            <div>
              <span className="block text-xs font-bold text-[var(--ink-3)]">{t("employees.login")}</span>
              <code className="ltr text-sm font-bold text-[var(--ink)] break-all">{employee.login}</code>
            </div>
            <div className="border-t border-[var(--border)] pt-3">
              <span className="block text-xs font-bold text-[var(--ink-3)]">{t("employees.password")}</span>
              <code className="ltr text-lg font-bold text-[var(--ink)]">{password}</code>
            </div>
          </div>
          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              className="btn"
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(`${employee.login}\n${password}`)
                  .then(() => setCopied(true))
                  .catch(() => {});
              }}
            >
              <Icon name={copied ? "check" : "copy"} size={15} />
              {copied ? t("employees.copied") : t("employees.copy")}
            </button>
            <button type="button" className="btn btn-primary" onClick={onClose}>
              {t("actions.done", { ns: "common" })}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {error ? (
            <div className="alert alert-danger" role="alert">
              <Icon name="alert" size={18} />
              <span>{error}</span>
            </div>
          ) : null}
          <p className="text-sm text-[var(--ink-2)] leading-relaxed">{t("resetPassword.body", { name: employee.name })}</p>
          <div className="flex items-center justify-end gap-2 pt-2">
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              {t("actions.cancel", { ns: "common" })}
            </button>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={reset}>
              {busy ? t("actions.saving", { ns: "common" }) : t("resetPassword.confirm")}
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
