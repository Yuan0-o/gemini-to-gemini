import { defineConfig } from "vite";

export default defineConfig({
  build: {
    target: "es2020",
    cssCodeSplit: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          // CSS is always eager (layout); never tie it to a lazy JS vendor
          // chunk or Vite modulepreloads the whole vendor JS on first paint.
          if (id.endsWith(".css")) return undefined;
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("pdfjs-dist")) return "vendor-pdfjs";
          if (id.includes("katex")) return "vendor-katex";
          if (id.includes("highlight.js")) return "vendor-hljs";
          if (id.includes("marked") || id.includes("dompurify")) return "vendor-markdown";
          return "vendor";
        },
      },
    },
  },
});
