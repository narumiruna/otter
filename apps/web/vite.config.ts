import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export const apiProxy = {
  changeOrigin: false,
  target: process.env.OTTER_API_URL ?? "http://127.0.0.1:17464",
};

export default defineConfig({
  plugins: [tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(rootDir, "src"),
    },
  },
  server: {
    allowedHosts: ["otter.narumi.dev"],
    proxy: apiProxy.target
      ? {
          "/api": apiProxy,
          "/mcp": apiProxy,
        }
      : undefined,
  },
  build: {
    outDir: "dist",
    rollupOptions: {
      onwarn(warning, warn) {
        if (
          warning.code === "MODULE_LEVEL_DIRECTIVE" &&
          warning.message.includes('"use client"')
        ) {
          return;
        }
        warn(warning);
      },
    },
  },
});
