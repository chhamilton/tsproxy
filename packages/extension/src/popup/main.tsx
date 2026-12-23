import { render } from "preact";
import { App } from "./App.js";
import "./styles.css";
import { THEME_STORAGE_KEY, applyThemePreference } from "./utils.js";

try {
  const stored = localStorage.getItem(THEME_STORAGE_KEY);
  applyThemePreference(
    stored === "light" || stored === "dark" || stored === "system" ? stored : "system"
  );
} catch {
  document.documentElement.dataset.theme = "system";
}

render(<App />, document.getElementById("root")!);
