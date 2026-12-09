import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";

const api = process.env.SPAMLOG_API ?? "http://127.0.0.1:3000";

// The browser talks to /api on the Vite server, which forwards to the API,
// so the API needs no cross-origin setup.
// In development the page signs in with SPAMLOG_TOKEN from the repo's .env
// (written by `pnpm dev`). Builds never contain it.
export default defineConfig(({ command, mode }) => ({
  plugins: [react()],
  define: {
    __ENV_TOKEN__: JSON.stringify(
      command === "serve" ? (loadEnv(mode, fileURLToPath(new URL("../..", import.meta.url)), "SPAMLOG_").SPAMLOG_TOKEN ?? null) : null,
    ),
  },
  server: {
    port: 5173,
    proxy: { "/api": { target: api, rewrite: (path) => path.replace(/^\/api/, "") } },
  },
}));
