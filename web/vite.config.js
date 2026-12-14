import fs from "node:fs";
import { defineConfig } from "vite";

const pkg = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));

export default defineConfig({
  define: {
    __GTG_APP_VERSION__: JSON.stringify(pkg.version || "1.5.5"),
  },
  build: {
    target: "es2020",
    cssCodeSplit: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("katex")) return "vendor-katex";
          if (id.includes("highlight.js")) return "vendor-hljs";
          if (id.includes("marked") || id.includes("dompurify")) return "vendor-markdown";
          return "vendor";
        },
      },
    },
  },
});
