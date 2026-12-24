import React from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { initPlatformClass } from "./lib/platform";
import App from "./App";
import TrayApp from "./TrayApp";
import "./styles/index.css";

initPlatformClass();
const isTray = getCurrentWindow().label === "tray";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>{isTray ? <TrayApp /> : <App />}</React.StrictMode>,
);
