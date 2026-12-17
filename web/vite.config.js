import { defineConfig } from "vite";

export default defineConfig({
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
