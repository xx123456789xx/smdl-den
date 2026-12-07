# smdl 上游自动衔接流水线

让 CatPawPlayer 的核心（源自 Darklessing/catvod 的 smdl 包）在作者更新后
自动衔接，不再手工融合、打补丁、发布。

## 它是怎么工作的

上游发布形式（已核实）：作者**不用 GitHub Releases、不用版本号**，直接在
`Darklessing/catvod` 仓库的 `smdl/` 目录里删旧文件、传新文件（网页上传）。
所以「有新版」的机器信号 = 作者自己维护的两个 MD5 文件内容变化：

- `smdl/index.js.md5`
- `smdl/index.config.js.md5`

工作流 `.github/workflows/upstream-sync.yml` 每天跑一次（也可手动触发），
执行 `node pipeline/run.js build`，依次：

1. **下载与核对**：拉上游 `index.js` / `index.config.js` 及两个 `.md5`；
文件本体 MD5 与作者 `.md5` 对不上（作者习惯先删后传，可能正传一半）
就本轮跳过、等明天，不发布。
2. **配置融合**：把 `index.config.js` 的默认配置注入 `index.js` 的 start
函数，做「只补缺、不覆盖」的两级合并（复刻手工版 index.merged.js）。
融合点靠锚点 `serverFactory:catServerFactory` 定位其所在的
`async function`，注入后自检（剥离注入块须逐字节还原原文）。
3. **百度不转存补丁**：按仓库根目录 `patch.json` 的锚点定义应用
（复刻手工版 index.merged2.js）。锚点出现次数与预期不符即停。
4. **四关校验**：语法（node --check）→ 静态（融合/补丁标记齐全、体积
合理）→ 隔离试跑（空配置 {} 能起服务——原包在此必崩，融合后必须
能起）→ 接口冒烟（/config 返回 >=10 个源且条目结构完整）。
5. **发布**：四关全过才覆盖仓库根的 `index.js` / `index.js.md5` 并更新
`pipeline/state.json`，由 Actions 以 github-actions[bot] 身份提交。
应用订阅的还是同一个链接，无感衔接。

## 作者改版、衔接不上时，你会看到什么

- 本仓库 **Issues 里出现一条带 `upstream-sync` 标签的 Issue**：
- 标题带 **** = 作者改了结构，融合点或补丁锚点对不上，
需要人工适配（见下）；
- 标题带 **** = 其他环节出错（下载、校验等），
Issue 正文写了卡在哪一步、什么原因，附运行日志链接。
- Actions 页对应运行是红色失败。
- **已发布的 index.js 纹丝不动**，应用继续用现行核心，不受任何影响。
同阶段的 Issue 没关之前不会重复开新的。

## 待适配时怎么修

1. 看 Issue 里的阶段：
- `patch-anchor` / `patch-precheck`：补丁点对不上。用新版原包与
手工打好补丁的成品做 diff，重新抽取 `patch.json`（方法同现有
patch.json 的 ops 结构：anchor / replacement / expected / marker），
提交更新 patch.json。
- `fuse-anchor` / `fuse-config`：融合点定位失败。检查新版 start 函数
结构，调整 `pipeline/run.js` 里 `fuseConfig` 的锚点策略。
2. 修好后到 Actions 页对 `smdl 上游自动同步` 点 **Run workflow** 手动
重跑；或本地先干跑验证：
`node pipeline/run.js build --force --out /tmp/out --state /tmp/state.json`
（state 指向临时文件即可全链跑通且不碰仓库状态）。

## 其他维护说明

- **暂停自动同步**：Actions 页禁用 `smdl 上游自动同步` 工作流即可；
恢复时重新启用。
- **手动立刻检查**：Actions 页 Run workflow，或本地
`node pipeline/run.js check`。
- `pipeline/state.json` 记录流水线已处理的上游 MD5 与成品 MD5，
由流水线自动维护，不要手改（改错最多导致重复跑一轮，无破坏性）。
- 流水线零第三方依赖，只用 Node >= 18 自带能力。
