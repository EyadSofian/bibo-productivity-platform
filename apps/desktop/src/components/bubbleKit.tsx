import type { ReactNode } from "react";

/** Same units as My day, without seconds: it is read at a glance. */
export function hm(secs: number) {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

const ICONS = {
  day: <><path d="M12 7v5l3 2" /><circle cx="12" cy="12" r="9" /></>,
  attendance: <><path d="M12 10.5v3a7 7 0 0 1-1.6 4.5" /><path d="M8.5 13v-2.5a3.5 3.5 0 0 1 7 0V14a11 11 0 0 1-1.3 5.2" /><path d="M5.5 15.5c.2-.8.3-1.6.3-2.5v-2.5a6.2 6.2 0 0 1 9.8-5" /><path d="M18 8.3c.2.7.3 1.4.3 2.2V14c0 .9-.1 1.8-.3 2.7" /></>,
  leads: <><path d="M16 20v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1" /><circle cx="9.5" cy="8" r="3.5" /><path d="M19 8v6M22 11h-6" /></>,
  calls: <path d="M21 16.5v2.6a2 2 0 0 1-2.2 2 18.4 18.4 0 0 1-8-2.9 18 18 0 0 1-5.6-5.5A18.4 18.4 0 0 1 2.3 4.6 2 2 0 0 1 4.3 2.5h2.6a2 2 0 0 1 2 1.7c.1.9.4 1.7.7 2.5a2 2 0 0 1-.5 2.1L8 9.9a15 15 0 0 0 5.6 5.6l1.1-1.1a2 2 0 0 1 2.1-.5c.8.3 1.6.6 2.5.7a2 2 0 0 1 1.7 1.9Z" />,
  messages: <path d="M21 12a8 8 0 0 1-8 8H4l1.6-3A8 8 0 1 1 21 12Z" />,
  close: <path d="m6 9 6 6 6-6" />,
  open: <path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  x: <path d="M17 7 7 17M7 7l10 10" />,
  pause: <path d="M9 6v12M15 6v12" />,
  moon: <path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z" />,
  task: <><rect x="4" y="4" width="16" height="16" rx="5" /><path d="m8.5 12.2 2.4 2.4 4.6-5" /></>,
  bolt: <path d="M13 3 5 13.5h6L10 21l8-10.5h-6L13 3Z" />,
  dial: <><path d="M12 3a9 9 0 1 0 9 9" /><path d="M17 3v4h4M21 3l-4.5 4.5" /><circle cx="12" cy="12" r="2.5" /></>,
  send: <path d="M12 19V5M6 11l6-6 6 6" />,
} satisfies Record<string, ReactNode>;
export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {ICONS[name]}
    </svg>
  );
}

export function Empty({ icon, title, body }: { icon: IconName; title: string; body: string }) {
  return (
    <div className="bb-empty">
      <Icon name={icon} size={28} />
      <h3>{title}</h3>
      <p>{body}</p>
    </div>
  );
}
