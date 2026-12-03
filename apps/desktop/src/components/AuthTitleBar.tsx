import { useTranslation } from "react-i18next";
import { dragWindow } from "./dragWindow";

/**
 * AuthTitleBar — the custom (Overlay) window title bar for the auth / onboarding
 * surfaces: a draggable strip with the app name centered. The native macOS
 * traffic lights overlay the left.
 */
export function AuthTitleBar() {
  const { t } = useTranslation("common");
  return (
    <div className="welcome-titlebar" onMouseDown={dragWindow}>
      <span className="welcome-titlebar-title">{t("appLabel")}</span>
    </div>
  );
}
