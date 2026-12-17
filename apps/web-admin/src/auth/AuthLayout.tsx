import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { motion } from "framer-motion";
import { BrandLockup } from "../ui/Brand";
import { Icon } from "../ui/Icon";
import { LanguageToggle } from "../app/AppShell";

const ASSET_BASE = import.meta.env.BASE_URL;

/** Split enterprise auth shell: vibrant royal blue showcase with custom 3D art + crisp white form card. */
export function AuthLayout({ children }: { children: ReactNode }) {
  const { t } = useTranslation("auth");
  return (
    <div className="min-h-dvh grid lg:grid-cols-12 bg-[var(--canvas)]">
      {/* Brand Visual Showcase */}
      <section
        className="hidden lg:flex lg:col-span-6 xl:col-span-7 relative flex-col justify-between p-10 xl:p-14 text-white overflow-hidden bg-gradient-to-br from-[#1E3A8A] via-[#2563EB] to-[#3B5BFF]"
        aria-hidden
      >
        {/* Subtle luminous glows */}
        <div className="pointer-events-none absolute -top-24 -end-24 w-96 h-96 rounded-full bg-indigo-400/25 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-24 -start-24 w-96 h-96 rounded-full bg-orange-400/15 blur-3xl" />

        <div className="relative z-10">
          <BrandLockup product="Workforce" inverse />
        </div>

        <motion.div
          initial={{ opacity: 0, y: 18 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
          className="relative z-10 my-auto py-8 flex flex-col gap-7 max-w-xl"
        >
          {/* Bespoke 3D SaaS Hero Artwork */}
          <div className="rounded-[28px] overflow-hidden border border-white/20 shadow-[0_24px_60px_-16px_rgba(15,23,42,0.45)] bg-[#1D4ED8]/40">
            <img
              src={`${ASSET_BASE}assets/auth-hero.jpg`}
              alt=""
              className="w-full h-60 xl:h-72 object-cover"
            />
          </div>

          <div className="flex flex-col gap-3">
            <h2 className="text-2xl xl:text-3xl font-extrabold text-white leading-snug">
              {t("art.title")}
            </h2>
            <p className="text-blue-100 text-base leading-relaxed">{t("art.body")}</p>
          </div>

          <ul className="grid gap-3 list-none p-0 m-0">
            {[
              { icon: "app" as const, text: t("art.point1") },
              { icon: "link" as const, text: t("art.point2") },
              { icon: "sparkle" as const, text: t("art.point3") },
            ].map((item, idx) => (
              <li
                key={idx}
                className="flex items-center gap-3 px-4 py-3 rounded-2xl bg-white/10 backdrop-blur-md border border-white/15 text-sm font-semibold text-white"
              >
                <span className="w-8 h-8 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
                  <Icon name={item.icon} size={17} />
                </span>
                <span>{item.text}</span>
              </li>
            ))}
          </ul>
        </motion.div>

        <p className="relative z-10 text-xs font-semibold text-blue-100/80 tracking-wide">
          Engosoft Workforce · Empowering Educational & Enterprise Excellence
        </p>
      </section>

      {/* Crisp Elevated Form Side */}
      <section className="lg:col-span-6 xl:col-span-5 flex flex-col items-center justify-center p-5 sm:p-8 lg:p-12">
        <motion.div
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
          className="w-full max-w-[440px] surface-card p-6 sm:p-8 flex flex-col gap-6"
        >
          <div className="flex items-center justify-between gap-3">
            <BrandLockup product="Workforce" />
            <LanguageToggle />
          </div>
          {children}
        </motion.div>
      </section>
    </div>
  );
}
