// Vercel 函数:vercel.json 把 /api/(.*) 改写到这里,去掉 /api 前缀后交给和自托管相同的请求处理(server/app.ts)
import type { IncomingMessage, ServerResponse } from "node:http";
import { registerHooks } from "node:module";

export const config = { maxDuration: 300 };

// Vercel 把每个 .ts 单独转成 ESM、不补扩展名,Node 找不到 "../src/glossary" 这样的相对路径;找不到时补 .js 再试。
// 所以服务器代码要在注册之后再动态导入
registerHooks({
  resolve(spec, ctx, next) {
    try { return next(spec, ctx); }
    catch (e) { if (/^\.\.?\//.test(spec) && !/\.[cm]?[jt]s$/.test(spec)) return next(spec + ".js", ctx); throw e; }
  },
});
const { createHandler, optsFromEnv, stripApiPrefix } = await import("../server/app");
const handler = createHandler(optsFromEnv());

export default function (req: IncomingMessage, res: ServerResponse) {
  req.url = stripApiPrefix(req.url || "/");
  return handler(req, res);
}
