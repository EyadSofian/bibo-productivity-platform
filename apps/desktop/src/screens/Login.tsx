import { useEffect, useState } from "react";
import { call as invoke } from "../api";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useTranslation } from "react-i18next";
import { BrandMark } from "../ui";
import { AuthTitleBar } from "../components/AuthTitleBar";
import { LanguageSwitcher } from "../components/LanguageSwitcher";

export type Session = {
  email: string;
  business_id?: string | null;
  auth_method?: string | null;
};

type PublicBusiness = { business_id: string; name: string; owner_name: string };
type AuthOptions = {
  business_id: string;
  name: string;
  auth_mode: string;
  ldap_available: boolean;
  local_available: boolean;
};
export type ManagedConfig = { organization_id?: string | null; auth_provider?: string | null };
type Mode = "company" | "bibo";

/* Inline icons (no icon dependency — matches the inline-mark style used elsewhere). */
const AtSignIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <circle cx="12" cy="12" r="4" />
    <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94" />
  </svg>
);
const LockIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
);
const AlertIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <circle cx="12" cy="12" r="10" />
    <line x1="12" y1="8" x2="12" y2="12" />
    <line x1="12" y1="16" x2="12.01" y2="16" />
  </svg>
);
const BackIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="m12 19-7-7 7-7" />
    <path d="M19 12H5" />
  </svg>
);

/// Shown when the user picks "I have an account" on the welcome screen. The
/// employee signs in with their pre-created account — the backend resolves their
/// company from their membership, so there's nothing to pick.
export function Login({
  config,
  onLoggedIn,
  onBack,
  expiredEmail,
}: {
  config: ManagedConfig;
  /** Set when the server ended this person's session: explain and prefill. */
  expiredEmail?: string;
  onLoggedIn: (s: Session) => void;
  onBack?: () => void;
}) {
  const { t } = useTranslation("auth");
  const [email, setEmail] = useState(expiredEmail ?? "");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // "company" signs in with the organization's directory (LDAP) account;
  // "bibo" is the original BiBo email/username + password sign-in.
  const presetOrg = config.organization_id ?? null;
  const managedLocal = !!presetOrg && config.auth_provider === "local";
  const [mode, setMode] = useState<Mode>(presetOrg && !managedLocal ? "company" : "bibo");
  const [businesses, setBusinesses] = useState<PublicBusiness[]>([]);
  const [businessId, setBusinessId] = useState(presetOrg ?? "");
  const [options, setOptions] = useState<AuthOptions | null>(null);

  // An IT-provided managed.json pins the company and makes the directory
  // sign-in the default, so employees never pick a company or see join codes.
  // On a managed, enrolled device the org may also allow passwordless sign-in:
  // try it silently first, and only fall back to the form if it doesn't apply.
  useEffect(() => {
    if (managedLocal) return;
    let cancelled = false;
    invoke<Session | null>("managed_auto_login")
      .then((session) => {
        if (!cancelled && session) onLoggedIn(session);
      })
      .catch(() => {});
    if (!presetOrg) {
      invoke<PublicBusiness[]>("list_businesses").then(setBusinesses).catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [managedLocal, onLoggedIn, presetOrg]);

  useEffect(() => {
    setOptions(null);
    if (!businessId || managedLocal) return;
    invoke<AuthOptions>("auth_options", { businessId })
      .then(setOptions)
      .catch(() => setOptions(null));
  }, [businessId, managedLocal]);

  const ldapUnavailable = mode === "company" && options !== null && !options.ldap_available;

  // Open the web signup wizard in the system browser (same as the Welcome screen).
  async function openSignup() {
    try {
      const url = new URL(await invoke<string>("signup_url"));
      if (managedLocal && presetOrg) url.searchParams.set("company", presetOrg);
      await openUrl(url.href);
    } catch {
      /* ignore — user can still sign in */
    }
  }

  async function signIn(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      if (mode === "company") {
        if (!businessId) {
          setError(t("login.pickCompany"));
          return;
        }
        const session = await invoke<Session>("ldap_login", {
          businessId,
          username: email.trim(),
          password,
        });
        onLoggedIn(session);
        return;
      }
      const session = await invoke<Session>("login", {
        email: email.trim(),
        password,
        businessId: managedLocal ? presetOrg : null,
      });
      onLoggedIn(session);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login welcome">
      <AuthTitleBar />
      {onBack && (
        <button type="button" className="welcome-back" onClick={onBack}>
          <BackIcon />
          {t("login.back")}
        </button>
      )}
      <div className="welcome-lang">
        <LanguageSwitcher compact />
      </div>

      <BrandMark />
      <form className="login-card" onSubmit={signIn}>
        <h1 className="login-title">{t("login.title")}</h1>
        <p className="login-sub">
          {mode === "company"
            ? options?.name
              ? t("login.companySubtitleNamed", { name: options.name })
              : t("login.companySubtitle")
            : t("login.subtitle")}
        </p>

        <div className="auth-form">
          {!presetOrg && (
            <div className="auth-mode" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={mode === "company"}
                className={mode === "company" ? "auth-mode-btn on" : "auth-mode-btn"}
                onClick={() => setMode("company")}
              >
                {t("login.modeCompany")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "bibo"}
                className={mode === "bibo" ? "auth-mode-btn on" : "auth-mode-btn"}
                onClick={() => setMode("bibo")}
              >
                {t("login.modeBibo")}
              </button>
            </div>
          )}

          {mode === "company" && !presetOrg && (
            <label className="auth-field">
              <span className="auth-field-lbl">{t("login.company")}</span>
              <div className="auth-input">
                <select
                  className="auth-select"
                  value={businessId}
                  onChange={(e) => setBusinessId(e.target.value)}
                >
                  <option value="">{t("login.pickCompany")}</option>
                  {businesses.map((b) => (
                    <option key={b.business_id} value={b.business_id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>
            </label>
          )}

          {expiredEmail !== undefined && (
            <div className="auth-err" role="status">
              <AlertIcon />
              {t("login.expired")}
            </div>
          )}

          {ldapUnavailable && (
            <div className="auth-err" role="status">
              <AlertIcon />
              {t("login.ldapUnavailable")}
            </div>
          )}

          {error && (
            <div className="auth-err" role="alert">
              <AlertIcon />
              {error}
            </div>
          )}

          <label className="auth-field">
            <span className="auth-field-lbl">
              {mode === "company" ? t("login.companyUsername") : t("login.identifier")}
            </span>
            <div className="auth-input">
              <span className="auth-input-ic">
                <AtSignIcon />
              </span>
              <input
                type="text"
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder={mode === "company" ? "username" : "you@example.com"}
                autoFocus
              />
            </div>
          </label>

          <label className="auth-field">
            <span className="auth-field-lbl">{t("login.password")}</span>
            <div className="auth-input">
              <span className="auth-input-ic">
                <LockIcon />
              </span>
              <input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
              />
            </div>
          </label>

          {mode === "company" && (
            <p className="auth-hint">{t("login.companyHint")}</p>
          )}

          {/* "Sign up on the web" link, right-aligned just under the password */}
          {mode === "bibo" && (
          <div className="auth-forgot-row">
            <button type="button" className="auth-signup" onClick={openSignup}>
              {t("login.signupLink")}
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden
              >
                <path d="M5 12h14" />
                <path d="m12 5 7 7-7 7" />
              </svg>
            </button>
          </div>
          )}

          <button
            className="auth-btn"
            type="submit"
            disabled={busy || ldapUnavailable}
          >
            {busy ? t("login.submitting") : t("login.submit")}
          </button>
        </div>
      </form>
    </div>
  );
}
