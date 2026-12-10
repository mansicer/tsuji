// 服务器构建:vite build --ssr,所有 npm 依赖打进一个 ESM 文件 dist-server/tsuji-server.mjs
import { defineConfig } from "vite";

export default defineConfig({
  publicDir: false,
  ssr: { noExternal: true, target: "node" },
  build: {
    ssr: "server/main.ts", outDir: "dist-server", emptyOutDir: true, target: "node22", minify: false,
    rollupOptions: { output: { entryFileNames: "tsuji-server.mjs", codeSplitting: false } },
  },
});
