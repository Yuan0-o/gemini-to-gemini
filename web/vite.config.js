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
          if (/node_modules\/(mammoth|jszip|lop|xmlbuilder|dingbat-to-unicode|pako|lie|setimmediate|core-util-is|inherits|isarray|process-nextick-args|readable-stream|string_decoder|util-deprecate|bluebird|underscore|argparse|path-is-absolute|dunder-proto|es-define-property|es-errors|es-object-atoms|function-bind|get-intrinsic|get-proto|gopd|has-symbols|hasownproperty|math-intrinsics)\//.test(id)) return "vendor-docx";
          if (id.includes("node_modules/fflate/")) return "vendor-fflate";
          if (id.includes("katex")) return "vendor-katex";
          if (id.includes("highlight.js")) return "vendor-hljs";
          if (id.includes("marked") || id.includes("dompurify")) return "vendor-markdown";
          return "vendor";
        },
      },
    },
  },
});
