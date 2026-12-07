#!/usr/bin/env node
/*
 * smdl 上游自动衔接流水线（零依赖，Node >= 18）
 *
 * 做什么：上游 Darklessing/catvod 的 smdl 包（仓库文件直更，无 Releases）更新后，
 * 自动完成我们对原包的两步加工并产出可发布成品：
 *   1) 配置融合：把 index.config.js 的默认配置注入 index.js 的 start 函数，
 *      做「只补缺、不覆盖」的两级合并（复刻 index.merged.js 的做法）；
 *   2) 百度不转存补丁：按仓库根目录 patch.json 的锚点定义打补丁
 *      （复刻 index.merged2.js 的做法）。
 * 然后过四关校验（语法 / 静态 / 隔离试跑 / 接口冒烟），全过才写出
 * index.js + index.js.md5 并更新 pipeline/state.json。
 *
 * 「有新版」信号：上游 smdl/index.js.md5 与 smdl/index.config.js.md5
 * （作者自己维护的 MD5 文件）与 state.json 记录不一致。
 * 下载后还会核对文件真实 MD5 与作者 .md5 是否一致，不一致视为作者正在
 * 上传中途（他习惯先删后传），本次直接失败等下轮，不发布。
 *
 * 锚点失配（作者改版导致融合点/补丁点对不上）一律以 ADAPT 失败退出：
 * 绝不硬套、绝不发布半成品，等人工适配。
 *
 * 用法：
 *   node pipeline/run.js check            # 只查有没有新版
 *   node pipeline/run.js build [--force]  # 完整链（无新版时空跑退出 0）
 * 参数：--out <dir> 成品输出目录（默认仓库根）
 *       --patch <file> 补丁定义（默认仓库根 patch.json）
 *       --state <file> 状态文件（默认 pipeline/state.json）
 *       --source-dir <dir> 不走网络，从本地目录读上游四件套（测试用）
 * 退出码：0 成功（含无新版）；1 失败（同时在 CWD 写 failure.json 供 Actions 开 Issue）。
 */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const UPSTREAM_BASE =
  "https://raw.githubusercontent.com/Darklessing/catvod/main/smdl";
const FILES = ["index.js", "index.config.js", "index.js.md5", "index.config.js.md5"];

function parseArgs(argv) {
  const args = { mode: argv[0] || "build", force: false, out: REPO_ROOT,
    patch: path.join(REPO_ROOT, "patch.json"),
    state: path.join(__dirname, "state.json"), sourceDir: null };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force") args.force = true;
    else if (a === "--out") args.out = path.resolve(argv[++i]);
    else if (a === "--patch") args.patch = path.resolve(argv[++i]);
    else if (a === "--state") args.state = path.resolve(argv[++i]);
    else if (a === "--source-dir") args.sourceDir = path.resolve(argv[++i]);
    else { console.error("未知参数: " + a); process.exit(2); }
  }
  return args;
}

function md5hex(buf) {
  return crypto.createHash("md5").update(buf).digest("hex");
}

function emitOutput(key, value) {
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
}

function fail(stage, reason) {
  const adapt = reason.startsWith("ADAPT:");
  const rec = { stage, reason, adapt, at: new Date().toISOString() };
  try { fs.writeFileSync(path.join(process.cwd(), "failure.json"), JSON.stringify(rec, null, 2)); } catch {}
  console.error(`PIPELINE_FAIL stage=${stage} adapt=${adapt} reason=${reason}`);
  process.exit(1);
}

async function fetchBuf(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function loadUpstream(args) {
  const out = {};
  if (args.sourceDir) {
    for (const f of FILES) out[f] = fs.readFileSync(path.join(args.sourceDir, f));
  } else {
    for (const f of FILES) out[f] = await fetchBuf(`${UPSTREAM_BASE}/${f}`);
  }
  return out;
}

function readState(args) {
  try { return JSON.parse(fs.readFileSync(args.state, "utf8")); }
  catch { return {}; }
}

/* ---------- 第一步：配置融合 ---------- */
function fuseConfig(bundleSrc, configObj) {
  const anchorStr = "serverFactory:catServerFactory";
  const first = bundleSrc.indexOf(anchorStr);
  if (first < 0 || bundleSrc.indexOf(anchorStr, first + 1) >= 0) {
    fail("fuse-anchor", "ADAPT: bundle 中找不到唯一的 serverFactory:catServerFactory 锚点，start 函数结构可能已变，需要人工适配融合点");
  }
  const head = bundleSrc.slice(0, first);
  const re = /async function ([\w$]+)\(([\w$]+)\)\{/g;
  let m, best = null;
  while ((m = re.exec(head)) !== null) {
    best = { name: m[1], param: m[2], end: m.index + m[0].length };
  }
  if (!best) {
    fail("fuse-anchor", "ADAPT: 锚点之前找不到 async function 定义，无法定位 start 函数");
  }
  const between = bundleSrc.slice(best.end, first);
  if (between.includes("}") || /async function/.test(between) || between.length > 512) {
    fail("fuse-anchor", "ADAPT: start 函数定位不可靠（函数头与锚点之间结构异常），需要人工确认融合点");
  }
  const p = best.param;
  const merge =
    `for(var __k in __D){var __dv=__D[__k];if(${p}[__k]===void 0){${p}[__k]=__dv}` +
    `else if(__dv&&typeof __dv==="object"&&!Array.isArray(__dv)&&${p}[__k]&&typeof ${p}[__k]==="object"&&!Array.isArray(${p}[__k]))` +
    `{for(var __k2 in __dv){if(${p}[__k][__k2]===void 0)${p}[__k][__k2]=__dv[__k2]}}}`;
  const injected = `${p}=${p}||{};var __D=${JSON.stringify(configObj)};${merge}`;
  const out = bundleSrc.slice(0, best.end) + injected + bundleSrc.slice(best.end);
  // 自检：剥掉注入块必须逐字节还原原文
  if (out.slice(0, best.end) + out.slice(best.end + injected.length) !== bundleSrc) {
    fail("fuse-verify", "融合自检失败：剥离注入块后与原文不一致");
  }
  return out;
}

/* ---------- 第二步：百度补丁 ---------- */
function applyPatch(src, patch) {
  if (!patch || !Array.isArray(patch.ops) || patch.ops.length === 0) {
    fail("patch-load", "patch.json 缺失或没有 ops 定义");
  }
  if (patch.featureString && src.includes(patch.featureString)) {
    fail("patch-precheck", `ADAPT: 原包已自带 ${patch.featureString}，补丁可能已被作者原生实现或结构已变，需要人工确认后再更新补丁定义`);
  }
  let out = src;
  for (const op of patch.ops) {
    const expected = op.expected == null ? 1 : op.expected;
    const count = out.split(op.anchor).length - 1;
    if (count !== expected) {
      fail("patch-anchor", `ADAPT: 补丁 ${op.id} 的锚点出现 ${count} 次（预期 ${expected}），作者改版导致补丁点对不上，需要人工重新抽取补丁`);
    }
    out = out.replace(op.anchor, () => op.replacement);
    const markerCount = out.split(op.marker).length - 1;
    if (markerCount !== 1) {
      fail("patch-verify", `补丁 ${op.id} 应用后标记 ${op.marker} 出现 ${markerCount} 次（预期 1），补丁定义异常`);
    }
  }
  return out;
}

/* ---------- 四关校验 ---------- */
function gateSyntax(file) {
  const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (r.status !== 0) fail("gate-syntax", "成品 node --check 不通过: " + (r.stderr || "").slice(0, 500));
}

function gateStatic(finalSrc, patch, pristineLen) {
  const dCount = finalSrc.split("var __D=").length - 1;
  if (dCount !== 1) fail("gate-static", `融合标记 var __D= 出现 ${dCount} 次（预期 1）`);
  for (const op of patch.ops) {
    const c = finalSrc.split(op.marker).length - 1;
    if (c !== 1) fail("gate-static", `补丁标记 ${op.marker} 出现 ${c} 次（预期 1）`);
  }
  if (patch.featureString) {
    const c = finalSrc.split(patch.featureString).length - 1;
    if (c < 2) fail("gate-static", `特征串 ${patch.featureString} 只出现 ${c} 次（预期 >=2：调用+定义）`);
  }
  if (!(finalSrc.length > pristineLen && finalSrc.length < pristineLen + 512 * 1024)) {
    fail("gate-static", `成品体积异常：原包 ${pristineLen}，成品 ${finalSrc.length}`);
  }
}

function gateBootAndSmoke(file) {
  return new Promise((resolve) => {
    const tmp = fs.mkdtempSync(path.join(require("os").tmpdir(), "smdl-gate-"));
    const child = spawn(process.execPath,
      [path.join(__dirname, "boot-test.js"), file],
      { cwd: tmp, stdio: ["ignore", "pipe", "pipe"] });
    let buf = "", err = "";
    child.stdout.on("data", (d) => (buf += d));
    child.stderr.on("data", (d) => (err += d));
    const killer = setTimeout(() => { child.kill("SIGKILL"); }, 70000);
    child.on("close", (code) => {
      clearTimeout(killer);
      const line = buf.split("\n").find((l) => l.startsWith("BOOT_RESULT "));
      if (!line) {
        fail("gate-boot", `试跑子进程无结果（exit=${code}）: ` + err.slice(-400));
      }
      let r;
      try { r = JSON.parse(line.slice("BOOT_RESULT ".length)); }
      catch { fail("gate-boot", "试跑结果解析失败: " + line.slice(0, 300)); }
      if (!r.ok) {
        if (r.stage === "smoke") fail("gate-smoke", r.reason);
        fail("gate-boot", r.reason);
      }
      console.log(`[gate-boot] 隔离试跑通过：${r.port} 端口起服务`);
      console.log(`[gate-smoke] /config 冒烟通过：video.sites=${r.sites} 个源`);
      resolve();
    });
  });
}

/* ---------- 主流程 ---------- */
(async () => {
  const args = parseArgs(process.argv.slice(2));
  const state = readState(args);

  console.log("[1/5] 读取上游 MD5 信号…");
  const up = await loadUpstream(args).catch((e) => fail("download", "拉取上游失败: " + e.message));
  const upIndexMd5 = up["index.js.md5"].toString("utf8").trim().toLowerCase();
  const upConfigMd5 = up["index.config.js.md5"].toString("utf8").trim().toLowerCase();

  // 先核对作者 .md5 与文件本体是否一致（不一致 = 作者正在上传中途）
  if (md5hex(up["index.js"]) !== upIndexMd5) {
    fail("download-verify", "上游 index.js 本体 MD5 与作者 index.js.md5 不一致（作者可能正在换版），本轮跳过，等下轮重试");
  }
  if (md5hex(up["index.config.js"]) !== upConfigMd5) {
    fail("download-verify", "上游 index.config.js 本体 MD5 与作者 index.config.js.md5 不一致（作者可能正在换版），本轮跳过，等下轮重试");
  }
  console.log(`      上游 index.js md5=${upIndexMd5}  config md5=${upConfigMd5}`);

  const isNew = args.force || state.upstreamIndexMd5 !== upIndexMd5 || state.upstreamConfigMd5 !== upConfigMd5;
  emitOutput("upstream_md5", upIndexMd5);
  if (args.mode === "check") {
    console.log(isNew ? "CHECK_RESULT: 有新版" : "CHECK_RESULT: 无新版");
    emitOutput("changed", "false");
    return;
  }
  if (!isNew) {
    console.log("无新版，本轮空跑结束。");
    emitOutput("changed", "false");
    return;
  }

  console.log("[2/5] 配置融合…");
  const tmpCfg = path.join(fs.mkdtempSync(path.join(require("os").tmpdir(), "smdl-cfg-")), "index.config.js");
  fs.writeFileSync(tmpCfg, up["index.config.js"]);
  let configObj;
  try {
    const loaded = require(tmpCfg);
    configObj = loaded && loaded.default ? loaded.default : loaded;
  } catch (e) {
    fail("fuse-config", "index.config.js 加载失败: " + e.message);
  }
  if (!configObj || typeof configObj !== "object" || Array.isArray(configObj) || Object.keys(configObj).length < 5) {
    fail("fuse-config", "ADAPT: index.config.js 导出结构异常（不是预期的默认配置对象），需要人工确认");
  }
  const pristine = up["index.js"].toString("utf8");
  const fused = fuseConfig(pristine, configObj);
  console.log(`      融合完成：${pristine.length} -> ${fused.length} 字节`);

  console.log("[3/5] 应用百度不转存补丁…");
  let patch;
  try { patch = JSON.parse(fs.readFileSync(args.patch, "utf8")); }
  catch (e) { fail("patch-load", "patch.json 读取失败: " + e.message); }
  const finalSrc = applyPatch(fused, patch);
  console.log(`      补丁完成：${fused.length} -> ${finalSrc.length} 字节`);

  console.log("[4/5] 四关校验…");
  const tmpOut = path.join(fs.mkdtempSync(path.join(require("os").tmpdir(), "smdl-out-")), "index.js");
  fs.writeFileSync(tmpOut, finalSrc);
  gateSyntax(tmpOut);
  console.log("[gate-syntax] node --check 通过");
  gateStatic(finalSrc, patch, pristine.length);
  console.log("[gate-static] 融合/补丁标记与体积检查通过");
  await gateBootAndSmoke(tmpOut);

  console.log("[5/5] 写出成品与状态…");
  fs.mkdirSync(args.out, { recursive: true });
  const outFile = path.join(args.out, "index.js");
  fs.writeFileSync(outFile, finalSrc);
  const outMd5 = md5hex(Buffer.from(finalSrc, "utf8"));
  fs.writeFileSync(path.join(args.out, "index.js.md5"), outMd5 + "\n");
  const newState = {
    upstreamIndexMd5: upIndexMd5,
    upstreamConfigMd5: upConfigMd5,
    outputMd5: outMd5,
    processedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(args.state), { recursive: true });
  fs.writeFileSync(args.state, JSON.stringify(newState, null, 2) + "\n");
  emitOutput("changed", "true");
  emitOutput("output_md5", outMd5);
  console.log(`完成：成品 md5=${outMd5}，已写出到 ${outFile}`);
})().catch((e) => fail("internal", "流水线内部错误: " + ((e && e.stack) || e)));
