// 入口:按环境变量启动(见 docs/server-api.md)
import { createApp, optsFromEnv } from "./app";

const host = process.env.HOST || "127.0.0.1", port = Number(process.env.PORT) || 8787;
const server = createApp(optsFromEnv());
server.listen(port, host, () => console.log(`tsuji-server listening on http://${host}:${port}`));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { server.close(); setTimeout(() => process.exit(0), 2000).unref(); });
