#!/usr/bin/env node
/*
 * 四关校验的子进程：隔离试跑 + 接口冒烟。
 *
 * 在临时目录里用宿主桩（catServerFactory / catDartServerPort，与真实宿主
 * CatPawPlayer/DenPlayer 提供给核心的全局同名同义）加载成品 bundle，
 * 以空配置 {} 调用 start() —— 这正是融合要救的场景：原包在此必崩，
 * 融合成品必须能起服务。然后请求 /config 做冒烟断言。
 *
 * 结果以一行 `BOOT_RESULT {json}` 打到 stdout；父进程（run.js）据此判定。
 */
"use strict";
const http = require("http");

let captured = null;
globalThis.catServerFactory = function (handler) {
  const server = http.createServer(handler);
  if (!captured) captured = server;
  return server;
};
globalThis.catDartServerPort = function () { return 0; };

function result(obj) {
  console.log("BOOT_RESULT " + JSON.stringify(obj));
}

function getJson(port, p, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: p, timeout: timeoutMs }, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => resolve({ status: res.statusCode, body: d }));
    });
    req.on("timeout", () => req.destroy(new Error("请求超时 " + p)));
    req.on("error", reject);
  });
}

(async () => {
  const target = process.argv[2];
  let mod;
  try {
    mod = require(target);
  } catch (e) {
    result({ ok: false, stage: "boot", reason: "成品加载失败: " + e.message });
    process.exit(1);
  }
  if (!mod || typeof mod.start !== "function" || typeof mod.stop !== "function") {
    result({ ok: false, stage: "boot", reason: "成品未导出 {start, stop}" });
    process.exit(1);
  }
  try {
    await mod.start({});
  } catch (e) {
    result({ ok: false, stage: "boot", reason: "空配置 start() 抛错（融合未生效或原包回归）: " + e.message });
    process.exit(1);
  }
  let port = null;
  for (let i = 0; i < 75; i++) {
    if (captured && captured.listening) { port = captured.address().port; break; }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!port) {
    result({ ok: false, stage: "boot", reason: "start() 后 15 秒内服务未进入 listening" });
    process.exit(1);
  }
  // 接口冒烟：/config 必须返回带 video.sites 的 JSON
  let cfg;
  try {
    const r = await getJson(port, "/config", 10000);
    if (r.status !== 200) throw new Error("/config HTTP " + r.status);
    cfg = JSON.parse(r.body);
  } catch (e) {
    result({ ok: false, stage: "smoke", reason: "/config 冒烟失败: " + e.message });
    process.exit(1);
  }
  const sites = cfg && cfg.video && cfg.video.sites;
  if (!Array.isArray(sites) || sites.length < 10) {
    result({ ok: false, stage: "smoke", reason: `/config 的 video.sites 数量异常（${Array.isArray(sites) ? sites.length : "非数组"}，预期 >=10）` });
    process.exit(1);
  }
  const bad = sites.find((s) => !s || typeof s.key !== "string" || typeof s.api !== "string");
  if (bad) {
    result({ ok: false, stage: "smoke", reason: "/config 中存在缺 key/api 的源条目" });
    process.exit(1);
  }
  try { await mod.stop(); } catch {}
  result({ ok: true, port, sites: sites.length });
  process.exit(0);
})();

setTimeout(() => {
  result({ ok: false, stage: "boot", reason: "试跑子进程 45 秒超时" });
  process.exit(1);
}, 45000);
