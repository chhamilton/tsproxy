import { render } from "preact";
import { App } from "./App.js";
import "./styles.css";

try {
  const stored = localStorage.getItem("tsproxy-theme");
  document.documentElement.dataset.theme =
    stored === "light" || stored === "dark" || stored === "system" ? stored : "system";
} catch {
  document.documentElement.dataset.theme = "system";
}

render(<App />, document.getElementById("root")!);
