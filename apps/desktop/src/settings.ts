export type AppSettings = {
  theme: string;
  idle_threshold_s: number;
  screenshot_interval_s: number;
  screenshot_retention_days: number;
  domain_only: boolean;
  capture_browser_urls: boolean;
  hide_dock: boolean;
  remote_assist_preapproved: boolean;
  capture_screenshots: boolean;
  screenshot_mode: string;
  screenshot_skip_apps: string[];
  count_keystrokes: boolean;
  /// The retired still-screenshot pipeline may run. Platform-controlled, not a
  /// user preference; false on every current build.
  still_capture_enabled: boolean;
  consented: boolean;
  local_only: boolean;
  onboarding_completed: boolean;
  managed_locked: boolean;
};

export type CaptureManaged = {
  managed: boolean;
  allow_employee_override: boolean;
  family: boolean;
};
