import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react(), {
    name: "ui-font-subset",
    enforce: "pre",
    transform(css, id) {
      if (!id.endsWith("/@fontsource-variable/noto-sans-sc/index.css")) return;
      // Fontsource's common SC slices cover the UI. Other filenames use the system fallback.
      return css.split(/(?=\/\* noto-sans-sc-)/).filter(block =>
        /noto-sans-sc-(?:10\d|11\d|latin)-wght-normal\.woff2/.test(block)
      ).join("");
    },
  }],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  build: {
    target: "chrome105",
    sourcemap: false,
  },
  test: {
    include: ["tests/**/*.test.ts"],
  },
});
