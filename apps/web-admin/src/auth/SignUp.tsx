import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { createBusiness, listPublicBusinesses, register, registerEmployee } from "../api/endpoints";
import { ApiError, type PublicBusiness } from "../api/types";
import { useAuth } from "./AuthContext";
import { AuthLayout } from "./AuthLayout";
import { Icon } from "../ui/Icon";

export function SignUp() {
  const { t } = useTranslation("auth");
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { setSession } = useAuth();
  const [name, setName] = useState("");
  const [company, setCompany] = useState("");
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<"employee" | "manager">("employee");
  const [businesses, setBusinesses] = useState<PublicBusiness[]>([]);
  const [businessId, setBusinessId] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [joined, setJoined] = useState(false);
  const presetCompany = businesses.find((business) => business.business_id === searchParams.get("company"));

  useEffect(() => {
    void listPublicBusinesses().then((res) => setBusinesses(res.businesses)).catch(() => setError(t("errors.network")));
  }, [t]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (password.length < 8) {
      setError(t("errors.passwordShort"));
      return;
    }
    setBusy(true);
    try {
      if (mode === "employee") {
        await registerEmployee({
          business_id: presetCompany?.business_id ?? businessId,
          join_code: joinCode.trim(),
          email: identifier.trim(),
          password,
          display_name: name.trim(),
        });
        setJoined(true);
        return;
      }
      const res = await register(identifier.trim(), password, name.trim(), "manager");
      setSession(res.user);
      if (company.trim()) await createBusiness(company.trim());
      navigate("/employees?welcome=1", { replace: true });
    } catch (err) {
      if (err instanceof ApiError) setError(err.status === 409 ? t("errors.taken") : err.status === 403 ? t("errors.joinCode") : err.message);
      else setError(t("errors.network"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthLayout>
      {joined ? (
        <div className="flex flex-col items-center text-center gap-3 py-4">
          <span className="w-14 h-14 rounded-2xl bg-emerald-50 dark:bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 flex items-center justify-center">
            <Icon name="checkCircle" size={28} />
          </span>
          <h1 className="text-2xl font-extrabold text-[var(--ink)]">{t("signUp.joinedTitle")}</h1>
          <p className="text-sm text-[var(--ink-3)] leading-relaxed">{t("signUp.joinedBody")}</p>
        </div>
      ) : (
        <>
          {!presetCompany && (
            <div
              className="grid grid-cols-2 gap-1.5 p-1.5 rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)]"
              role="group"
              aria-label={t("signUp.accountType")}
            >
              <button
                type="button"
                className={`py-2.5 px-3 rounded-xl text-sm font-bold transition-all ${
                  mode === "employee"
                    ? "bg-gradient-to-r from-[#3B5BFF] to-[#2563EB] text-white shadow-sm"
                    : "text-[var(--ink-2)] hover:text-[var(--ink)]"
                }`}
                onClick={() => { setMode("employee"); setError(null); }}
              >
                {t("signUp.employee")}
              </button>
              <button
                type="button"
                className={`py-2.5 px-3 rounded-xl text-sm font-bold transition-all ${
                  mode === "manager"
                    ? "bg-gradient-to-r from-[#3B5BFF] to-[#2563EB] text-white shadow-sm"
                    : "text-[var(--ink-2)] hover:text-[var(--ink)]"
                }`}
                onClick={() => { setMode("manager"); setError(null); }}
              >
                {t("signUp.manager")}
              </button>
            </div>
          )}

          <div className="flex flex-col gap-1">
            <h1 className="text-2xl font-extrabold text-[var(--ink)]">
              {t(mode === "employee" ? "signUp.employeeTitle" : "signUp.title")}
            </h1>
            <p className="text-sm text-[var(--ink-3)]">
              {t(mode === "employee" ? "signUp.employeeSubtitle" : "signUp.subtitle")}
            </p>
          </div>

          {error ? (
            <div className="alert alert-danger" role="alert">
              <Icon name="alert" size={18} />
              <span>{error}</span>
            </div>
          ) : null}

          <form className="flex flex-col gap-3.5" onSubmit={submit}>
            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-bold text-[var(--ink)]">{t("signUp.name")}</span>
              <input className="wf-input" required dir="auto" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
            </label>

            {mode === "manager" ? (
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-bold text-[var(--ink)]">{t("signUp.company")}</span>
                <input className="wf-input" required dir="auto" autoComplete="organization" value={company} onChange={(e) => setCompany(e.target.value)} />
              </label>
            ) : (
              <>
                <label className="flex flex-col gap-1.5">
                  <span className="text-sm font-bold text-[var(--ink)]">{t("signUp.selectCompany")}</span>
                  {presetCompany ? (
                    <span className="px-3.5 py-2.5 rounded-xl bg-[var(--surface-subtle)] border border-[var(--border)] font-bold text-[var(--ink)]">
                      {presetCompany.name}
                    </span>
                  ) : (
                    <select className="wf-select" required value={businessId} onChange={(e) => setBusinessId(e.target.value)}>
                      <option value="">{t("signUp.selectCompanyPlaceholder")}</option>
                      {businesses.map((b) => (
                        <option key={b.business_id} value={b.business_id}>
                          {b.name} — {b.owner_name}
                        </option>
                      ))}
                    </select>
                  )}
                </label>

                <label className="flex flex-col gap-1.5">
                  <span className="text-sm font-bold text-[var(--ink)]">{t("signUp.joinCode")}</span>
                  <input className="wf-input ltr" required autoComplete="off" value={joinCode} onChange={(e) => setJoinCode(e.target.value)} />
                  <span className="text-xs text-[var(--ink-3)]">{t("signUp.joinCodeHint")}</span>
                </label>
              </>
            )}

            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-bold text-[var(--ink)]">
                {mode === "employee" ? t("signUp.email") : t("signIn.identifier")}
              </span>
              <input
                className="wf-input"
                type={mode === "employee" ? "email" : "text"}
                required
                dir="auto"
                autoComplete="username"
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                placeholder={t("signIn.identifierPlaceholder")}
              />
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-bold text-[var(--ink)]">{t("signIn.password")}</span>
              <input
                className="wf-input"
                type="password"
                required
                minLength={8}
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <span className="text-xs text-[var(--ink-3)]">{t("signUp.passwordHint")}</span>
            </label>

            <button type="submit" className="btn btn-primary btn-lg btn-block mt-1" disabled={busy}>
              {busy ? t("signUp.submitting") : t(mode === "employee" ? "signUp.joinSubmit" : "signUp.submit")}
            </button>
          </form>

          <p className="text-sm text-[var(--ink-3)] text-center">
            {t("signUp.haveAccount")}{" "}
            <Link to="/login" className="font-bold text-[var(--brand)] hover:underline">
              {t("signUp.signIn")}
            </Link>
          </p>
        </>
      )}
    </AuthLayout>
  );
}
