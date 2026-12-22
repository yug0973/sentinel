import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Workspace packages resolve to their TypeScript source, as in every other
// package; Vite replaces its defaults when conditions are set, so they follow.
const SOURCE_CONDITIONS = ["@sentinel/source", "module", "browser", "development|production"];

/** The API the dev server and preview proxy /api to (`PORT` in .env.example). */
const API_ORIGIN = "http://localhost:3000";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { conditions: SOURCE_CONDITIONS },
  server: { port: 5173, strictPort: true, proxy: { "/api": API_ORIGIN } },
  preview: { port: 4173, strictPort: true, proxy: { "/api": API_ORIGIN } },
  build: {
    target: "es2023",
    sourcemap: true,
    // The content security policy allows fonts from this origin only, never data: URLs.
    assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined),
    rolldownOptions: {
      output: {
        // Libraries change less often than the app: their own chunks stay cached across deploys.
        codeSplitting: {
          groups: [
            {
              name: "react",
              test: /[\\/]node_modules[\\/](react|react-dom|scheduler|react-router)[\\/]/,
            },
            { name: "query", test: /[\\/]node_modules[\\/]@tanstack[\\/]/ },
            { name: "zod", test: /[\\/]node_modules[\\/]zod[\\/]/ },
          ],
        },
      },
    },
  },
});
