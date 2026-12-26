import React from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { initPlatformClass } from "./lib/platform";
import App from "./App";
import TrayApp from "./TrayApp";
import "./styles/index.css";

initPlatformClass();
const isDev = Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV);
const isTray = getCurrentWindow().label === "tray" || (isDev && window.location.search.includes("tray=1"));

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>{isTray ? <TrayApp /> : <App />}</React.StrictMode>,
);
