import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/manrope";
import "@fontsource/almarai/arabic-400.css";
import "@fontsource/almarai/arabic-700.css";
import "./theme.css";
import "./i18n";
import App from "./App";
import { RemoteAssistIndicator } from "./components/RemoteAssistIndicator";
import { Bubble } from "./components/Bubble";
import { initSentry, Sentry } from "./sentry";

initSentry();

// Each native window loads this page with its own flag.
const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("is-bubble", params.get("widget") === "1");

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Sentry.ErrorBoundary fallback={<p style={{ padding: 24 }}>Something went wrong.</p>}>
      {params.get("remote-assist") === "1" ? (
        <RemoteAssistIndicator />
      ) : params.get("widget") === "1" ? (
        <Bubble />
      ) : (
        <App />
      )}
    </Sentry.ErrorBoundary>
  </React.StrictMode>,
);
