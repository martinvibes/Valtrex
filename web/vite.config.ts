import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { defineConfig } from "vite";

// BASE_PATH is "/Valtrex/" when built for GitHub Pages and "/" locally.
export default defineConfig({
  base: process.env.BASE_PATH ?? "/",
  plugins: [react()],
  build: {
    target: "es2022",
    rollupOptions: { input: { home: resolve(__dirname, "index.html"), console: resolve(__dirname, "console/index.html") } },
  },
  server: { port: Number(process.env.PORT ?? 5199), strictPort: true },
});
