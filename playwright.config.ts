import { defineConfig } from "@playwright/test";

// 同时跑几份(例如多个工作区)时用 E2E_PORT 错开端口
const port = Number(process.env.E2E_PORT) || 4173;

// 端到端测试:对构建好的 dist/ 跑(先 npm run build)。识别 WebSocket 和 Tsuji 服务器接口(/api/*)都在页面里换成假的,不花钱
export default defineConfig({
  testDir: "e2e",
  testMatch: "*.e2e.ts",
  timeout: 60_000,
  // CI 的机器有 4 核:按文件并行(同一个文件里的测试仍然顺序跑)
  workers: process.env.CI ? 4 : undefined,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: `http://localhost:${port}/`,
    screenshot: "only-on-failure",
    launchOptions: {
      // 本机已有 Chromium 时可用 CHROMIUM_PATH 指定,省得下载 Playwright 自带的
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
    },
  },
  webServer: {
    command: `npx vite preview --port ${port} --strictPort`,
    url: `http://localhost:${port}/`,
    reuseExistingServer: !process.env.CI,
  },
});
