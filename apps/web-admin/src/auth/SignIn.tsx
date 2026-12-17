import { useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { login } from "../api/endpoints";
import { ApiError } from "../api/types";
import { useAuth } from "./AuthContext";
import { AuthLayout } from "./AuthLayout";
import { Icon } from "../ui/Icon";

export function SignIn() {
  const { t } = useTranslation("auth");
  const navigate = useNavigate();
  const location = useLocation();
  const { setSession } = useAuth();
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await login(identifier.trim(), password);
      setSession(res.user);
      const from = (location.state as { from?: string } | null)?.from;
      navigate(from && from !== "/login" ? from : "/", { replace: true });
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.status === 401 ? t("errors.invalid") : err.status === 429 ? t("errors.tooMany") : err.message);
      } else {
        setError(t("errors.network"));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthLayout>
      <div className="flex flex-col gap-1.5">
        <h1 className="text-2xl font-extrabold text-[var(--ink)]">{t("signIn.title")}</h1>
        <p className="text-sm text-[var(--ink-3)]">{t("signIn.subtitle")}</p>
      </div>

      {error ? (
        <div className="alert alert-danger" role="alert">
          <Icon name="alert" size={18} />
          <span>{error}</span>
        </div>
      ) : null}

      <form className="flex flex-col gap-4" onSubmit={submit}>
        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-bold text-[var(--ink)]">{t("signIn.identifier")}</span>
          <span className="relative flex items-center">
            <Icon name="at" size={17} className="absolute start-3.5 text-[var(--ink-4)] pointer-events-none" />
            <input
              className="wf-input ps-10"
              autoComplete="username"
              required
              dir="auto"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              placeholder={t("signIn.identifierPlaceholder")}
            />
          </span>
        </label>

        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-bold text-[var(--ink)]">{t("signIn.password")}</span>
          <span className="relative flex items-center">
            <Icon name="lock" size={17} className="absolute start-3.5 text-[var(--ink-4)] pointer-events-none" />
            <input
              className="wf-input ps-10"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </span>
        </label>

        <button type="submit" className="btn btn-primary btn-lg btn-block mt-1" disabled={busy}>
          {busy ? <span className="spinner !w-4 !h-4 !border-white/30 !border-t-white" /> : null}
          {busy ? t("signIn.submitting") : t("signIn.submit")}
        </button>
      </form>

      <p className="text-sm text-[var(--ink-3)] text-center">
        {t("signIn.noAccount")}{" "}
        <Link to="/signup" className="font-bold text-[var(--brand)] hover:underline">
          {t("signIn.createAccount")}
        </Link>
      </p>
    </AuthLayout>
  );
}
