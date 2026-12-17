import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { motion, AnimatePresence } from "framer-motion";
import { useAuth } from "../auth/AuthContext";
import { BrandLockup } from "../ui/Brand";
import { Icon, type IconName } from "../ui/Icon";
import { Avatar } from "../ui/kit";
import { useBusinesses } from "./useBusinesses";
import { useTheme } from "./theme";
import { LOCALES } from "../i18n";

const ASSET_BASE = import.meta.env.BASE_URL;

/* ---------- page header context ---------- */

type PageHeader = { title: string; subtitle?: ReactNode; actions?: ReactNode };
const HeaderCtx = createContext<(h: PageHeader) => void>(() => {});

/** Pages call this to fill the topbar. Re-runs when any part changes. */
export function usePageHeader(title: string, subtitle?: ReactNode, actions?: ReactNode) {
  const set = useContext(HeaderCtx);
  useEffect(() => {
    set({ title, subtitle, actions });
  }, [set, title, subtitle, actions]);
  useEffect(() => {
    document.title = `${title} · Engosoft Workforce`;
  }, [title]);
}

const NAV: Array<{ to: string; key: string; icon: IconName; end?: boolean; liveDot?: boolean }> = [
  { to: "/", key: "overview", icon: "overview", end: true },
  { to: "/employees", key: "employees", icon: "users" },
  { to: "/departments", key: "departments", icon: "layers" },
  { to: "/live", key: "live", icon: "live", liveDot: true },
  { to: "/tasks", key: "tasks", icon: "tasks" },
];

const NAV_ADMIN: Array<{ to: string; key: string; icon: IconName }> = [
  { to: "/devices", key: "devices", icon: "monitor" },
  { to: "/directory", key: "directory", icon: "building" },
  { to: "/settings", key: "settings", icon: "settings" },
];

export function LanguageToggle({ className = "" }: { className?: string }) {
  const { i18n, t } = useTranslation();
  const current = i18n.resolvedLanguage === "en" ? "en" : "ar";
  const next = LOCALES.find((l) => l.code !== current)!;
  return (
    <button
      type="button"
      className={`h-10 px-3 rounded-xl inline-flex items-center justify-center gap-1.5 bg-[var(--surface-subtle)] hover:bg-[var(--surface-hover)] border border-[var(--border)] text-[var(--ink)] text-xs font-bold transition-colors ${className}`.trim()}
      onClick={() => void i18n.changeLanguage(next.code)}
      aria-label={t("shell.switchLanguage", { language: next.label })}
      title={next.label}
    >
      <Icon name="language" size={15} className="text-[var(--brand)]" />
      <span lang={next.code}>{next.short}</span>
    </button>
  );
}

function ThemeToggle() {
  const { resolved, setMode } = useTheme();
  const { t } = useTranslation();
  const dark = resolved === "dark";
  return (
    <button
      type="button"
      className="w-10 h-10 rounded-xl inline-flex items-center justify-center bg-[var(--surface-subtle)] hover:bg-[var(--surface-hover)] border border-[var(--border)] text-[var(--ink-2)] hover:text-[var(--ink)] transition-colors"
      onClick={() => setMode(dark ? "light" : "dark")}
      aria-label={dark ? t("shell.lightMode") : t("shell.darkMode")}
      title={dark ? t("shell.lightMode") : t("shell.darkMode")}
    >
      <Icon name={dark ? "sun" : "moon"} size={18} />
    </button>
  );
}

function NavItem({
  to,
  label,
  icon,
  end,
  liveDot,
}: {
  to: string;
  label: string;
  icon: IconName;
  end?: boolean;
  liveDot?: boolean;
}) {
  return (
    <NavLink
      to={to}
      end={end}
      className={({ isActive }) =>
        `relative flex items-center gap-2.5 px-3 py-2 rounded-xl text-[13.5px] font-semibold transition-all duration-150 ${
          isActive
            ? "bg-gradient-to-r from-[#3B5BFF] to-[#2563EB] text-white shadow-[0_6px_16px_-4px_rgba(37,99,235,0.5)]"
            : "text-[var(--ink-2)] hover:text-[var(--ink)] hover:bg-[var(--surface-subtle)]"
        }`
      }
    >
      {({ isActive }) => (
        <>
          <span className="flex items-center gap-2.5 flex-1 min-w-0">
            <Icon
              name={icon}
              size={18}
              className={isActive ? "text-white" : "text-[var(--ink-3)]"}
            />
            <span className="truncate">{label}</span>
          </span>
          {liveDot ? (
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${isActive ? "bg-white" : "bg-rose-500 dot-pulse-red"}`}
              aria-hidden
            />
          ) : null}
        </>
      )}
    </NavLink>
  );
}

export function AppShell() {
  const { t } = useTranslation();
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const { businesses, selectedId, setSelectedId, selected } = useBusinesses();
  const [header, setHeader] = useState<PageHeader>({ title: "" });
  const [navOpen, setNavOpen] = useState(false);

  useEffect(() => {
    setNavOpen(false);
    if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
      window.scrollTo(0, 0);
    }
  }, [location.pathname]);

  const signOut = () => {
    logout();
    navigate("/login", { replace: true });
  };

  const name = user?.display_name || user?.email || user?.username || "";
  const setHeaderStable = useMemo(() => setHeader, []);

  const sidebarContent = (
    <div className="flex flex-col h-full bg-[var(--surface)] overflow-hidden">
      {/* Brand header — exact 64px height matching the docked topbar seamlessly */}
      <div className="h-16 px-4 flex items-center justify-between border-b border-[var(--border)] shrink-0">
        <Link to="/" className="no-underline hover:no-underline">
          <BrandLockup product="Workforce" />
        </Link>
        <button
          type="button"
          className="lg:hidden w-8 h-8 rounded-xl inline-flex items-center justify-center text-[var(--ink-3)] hover:bg-[var(--surface-subtle)]"
          onClick={() => setNavOpen(false)}
          aria-label={t("actions.close")}
        >
          <Icon name="x" size={18} />
        </button>
      </div>

      {/* Scrollable Navigation Region */}
      <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-4 px-3 py-4">
        <div>
          <p className="px-3 mb-1.5 text-[11px] font-bold uppercase tracking-wider text-[var(--ink-4)]">
            {t("shell.main")}
          </p>
          <nav className="flex flex-col gap-1" aria-label={t("shell.main")}>
            {NAV.map((item) => (
              <NavItem
                key={item.to}
                to={item.to}
                end={item.end}
                icon={item.icon}
                liveDot={item.liveDot}
                label={t(`nav.${item.key}`)}
              />
            ))}
          </nav>
        </div>

        <div>
          <p className="px-3 mb-1.5 text-[11px] font-bold uppercase tracking-wider text-[var(--ink-4)]">
            {t("shell.administration")}
          </p>
          <nav className="flex flex-col gap-1" aria-label={t("shell.administration")}>
            {NAV_ADMIN.map((item) => (
              <NavItem
                key={item.to}
                to={item.to}
                icon={item.icon}
                label={t(`nav.${item.key}`)}
              />
            ))}
          </nav>
        </div>
      </div>

      {/* Compact Floating AI Insights Card */}
      <div className="relative pt-5 px-3 pb-3 shrink-0">
        <div className="relative rounded-2xl bg-gradient-to-b from-[#EEF2FF] to-[#E0E7FF]/70 dark:from-[#1B2541] dark:to-[#131C31] border border-indigo-200/80 dark:border-indigo-400/25 px-3.5 pt-6 pb-3 text-center">
          <div className="absolute -top-5 inset-x-0 flex justify-center">
            <div className="w-10 h-10 rounded-full overflow-hidden ring-2 ring-indigo-300/70 dark:ring-indigo-400/50 shadow-[0_6px_16px_-3px_rgba(79,70,229,0.55)] bg-indigo-950">
              <img
                src={`${ASSET_BASE}assets/ai-orb.jpg`}
                alt=""
                aria-hidden
                className="w-full h-full object-cover scale-[1.82]"
              />
            </div>
          </div>
          <p className="text-[13px] font-bold text-[var(--ink)] leading-snug">
            {t("shell.aiCardTitle")}
          </p>
          <p className="text-[11px] text-[var(--ink-3)] mt-0.5 leading-snug line-clamp-2">
            {t("shell.aiCardBody")}
          </p>
          <Link
            to="/employees"
            className="mt-2.5 w-full inline-flex items-center justify-center gap-1.5 py-1.5 px-3 rounded-xl bg-gradient-to-r from-[#3B5BFF] to-[#2563EB] text-white text-xs font-bold shadow-[0_6px_14px_-4px_rgba(37,99,235,0.5)] hover:brightness-105 transition-all no-underline hover:no-underline"
          >
            <Icon name="sparkle" size={13} />
            {t("shell.aiCardAction")}
          </Link>
        </div>
      </div>

      {/* Footer: Company Switcher + User Profile */}
      <div className="flex flex-col gap-2 px-3 py-3 border-t border-[var(--border)] shrink-0 bg-[var(--surface-subtle)]/50">
        {businesses.length > 1 ? (
          <label className="flex flex-col gap-1">
            <span className="text-[10.5px] font-bold text-[var(--ink-4)] px-1">{t("shell.company")}</span>
            <select
              className="wf-select min-h-[34px] py-1 text-xs font-bold"
              value={selectedId ?? ""}
              onChange={(e) => setSelectedId(e.target.value)}
            >
              {businesses.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
        ) : selected ? (
          <div className="flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl bg-[var(--surface)] border border-[var(--border)]">
            <span className="w-7 h-7 rounded-lg bg-blue-50 dark:bg-blue-500/15 text-[var(--brand)] flex items-center justify-center shrink-0">
              <Icon name="building" size={14} />
            </span>
            <div className="min-w-0 flex-1 text-start">
              <span className="block text-[10px] font-bold text-[var(--ink-4)] leading-none">{t("shell.company")}</span>
              <span className="block text-xs font-bold text-[var(--ink)] truncate mt-0.5"><bdi>{selected.name}</bdi></span>
            </div>
          </div>
        ) : null}

        <div className="flex items-center gap-2.5 px-1 py-0.5 rounded-xl">
          <Avatar name={name || "?"} size="sm" />
          <div className="min-w-0 flex-1 text-start">
            <span className="block text-[13px] font-bold text-[var(--ink)] truncate leading-tight"><bdi>{name}</bdi></span>
            <span className="block text-[11px] font-medium text-[var(--ink-3)] truncate">{t("shell.manager")}</span>
          </div>
          <button
            type="button"
            className="w-8 h-8 rounded-xl inline-flex items-center justify-center text-[var(--ink-3)] hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/15 transition-colors shrink-0"
            onClick={signOut}
            aria-label={t("shell.signOut")}
            title={t("shell.signOut")}
          >
            <Icon name="logout" size={16} className="flip-rtl" />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <HeaderCtx.Provider value={setHeaderStable}>
      <div className="min-h-dvh flex bg-[var(--canvas)] text-[var(--ink)]">
        {/* Seamless Full-Height Docked Sidebar */}
        <aside
          className="hidden lg:block w-[256px] shrink-0 sticky top-0 h-dvh border-e border-[var(--border)] bg-[var(--surface)] z-30"
          aria-label={t("shell.navigation")}
        >
          {sidebarContent}
        </aside>

        {/* Mobile Drawer Sidebar */}
        <AnimatePresence>
          {navOpen ? (
            <>
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                onClick={() => setNavOpen(false)}
                className="fixed inset-0 bg-slate-950/50 backdrop-blur-xs z-40 lg:hidden"
                aria-hidden
              />
              <motion.aside
                initial={{ x: "var(--drawer-offset, -100%)" }}
                animate={{ x: 0 }}
                exit={{ x: "var(--drawer-offset, -100%)" }}
                transition={{ type: "spring", stiffness: 360, damping: 34 }}
                className="fixed inset-y-0 start-0 w-[280px] max-w-[85vw] border-e border-[var(--border)] bg-[var(--surface)] shadow-2xl z-50 lg:hidden"
                aria-label={t("shell.navigation")}
              >
                {sidebarContent}
              </motion.aside>
            </>
          ) : null}
        </AnimatePresence>

        {/* Main Content Column — Unified Seamless Topbar + Canvas */}
        <div className="flex-1 min-w-0 flex flex-col">
          {/* Seamless Docked 64px Topbar aligned pixel-for-pixel with sidebar brand bar */}
          <header className="sticky top-0 z-20 h-16 px-4 sm:px-6 lg:px-7 flex items-center justify-between gap-4 bg-[var(--surface)]/95 backdrop-blur-md border-b border-[var(--border)]">
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                className="lg:hidden w-9 h-9 rounded-xl inline-flex items-center justify-center bg-[var(--surface-subtle)] border border-[var(--border)] text-[var(--ink)]"
                onClick={() => setNavOpen(true)}
                aria-label={t("shell.openMenu")}
              >
                <Icon name="menu" size={19} />
              </button>
              <div className="min-w-0 flex items-baseline gap-3">
                <h1 className="text-base sm:text-lg font-extrabold text-[var(--ink)] truncate leading-tight">
                  <bdi>{header.title}</bdi>
                </h1>
                {header.subtitle ? (
                  <p className="hidden md:block text-xs font-medium text-[var(--ink-3)] truncate">
                    <bdi>{header.subtitle}</bdi>
                  </p>
                ) : null}
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {header.actions}
              <LanguageToggle />
              <ThemeToggle />
              <div className="hidden sm:flex items-center gap-2.5 ps-2.5 ms-1 border-s border-[var(--border)]">
                <Avatar name={name || "?"} size="sm" status="online" />
                <div className="hidden xl:block leading-tight text-start">
                  <bdi className="block text-xs font-bold text-[var(--ink)] max-w-[140px] truncate">{name}</bdi>
                  <bdi className="block text-[11px] font-medium text-[var(--ink-3)]">{selected?.name || t("shell.manager")}</bdi>
                </div>
              </div>
            </div>
          </header>

          <main id="content" className="flex-1 min-w-0 w-full max-w-[1520px] mx-auto px-4 sm:px-6 lg:px-7 py-5 pb-12">
            <Outlet />
          </main>
        </div>
      </div>
    </HeaderCtx.Provider>
  );
}
