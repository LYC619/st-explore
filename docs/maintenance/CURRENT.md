# ST Explorer 当前状态

## 2026-12-15 云酒馆收录与 Android 缓存审查修复（未打包）
- 修复工作台旧稿覆盖新楼层、桌面伴侣窗 3 处类型错误、空对话与坏卡误报、已有角色第二篇对话漏世界书、回收后误报同步成功、Android 清理与索引落盘阻塞界面。复核后精简部分收录提示，追更无变化时不再刷新，Android 清理失败后可重试。前端相关 19 文件 227 项、类型检查、定向 ESLint、英文提示检查与缓存模块 11 项单线程 JUnit 通过。桌面伴侣窗、Android 整体构建与真机操作待验，见[修复记录](2026-12-15-cloud-capsule-review-fixes.md)。

## 2026-12-13 桌面端云酒馆实机窗口自动登录与胶囊反馈修复 + Android 极速伴侣窗口 Phase 1
- **桌面端实机伴侣窗口修复（未打包）**：打开实机窗口时自动带上已保存的 HTTP Basic Auth（WebView2 `BasicAuthenticationRequested` 同源单次应答）与酒馆账号密码（登录页同源单次 `/api/users/login` 自动登录）；悬浮胶囊点击收录后，主窗口立刻弹处理进度并向小胶囊实时回传「收录中 / 成功 / 失败原因」，首次「收进拾忆（当前对话）」改为只拉当前对话不再全拉该角色全部历史聊天，收录完成后自动派发 `ste-library-updated` 刷新首页、角色库与角色页。Rust `cloud_tavern` 9/9 单测 + Clippy 0 警告、`i18n:check` 5,328 条、`tsc --noEmit`、`eslint` 与云酒馆 Vitest 3 文件 14/14 均通过。
- **Android 极速伴侣窗口 Phase 1（已推送 `3129672`）**：在 Android（Capacitor）端实现原生云酒馆伴侣窗口与静态资源永久缓存：`android/app/src/main/java/com/ste/explorer/cloud/` 新增 `CloudTavernPlugin`、`CloudTavernActivity`、`StaticCachePolicy`、`StaticCacheStore`、`StaticCacheInterceptor`、`CloudCredentialStore`，CI（`.github/workflows/ci.yml`）已补充 `android` 自动单测与 Debug APK 产物上传；真机 Wi-Fi 弱网与过盾实测待用户验证。

## 2026-12-10 0.9.11 合并发布、安全收口与自动桌面快捷方式
- 审查并收口 12-09/12-10 安全加固提交（`b1faadb`、`e765eb4`）：保留 Windows `MoveFileExW` 不覆盖改名、绝对写重解析点检查、备份导入随机独占临时目录、关闭 `withGlobalTauri` 与首屏主题外置 `public/theme-init.js`、云酒馆报错 URL 脱敏与 `Set-Cookie` 剥离、禁止外部直接打开 HTML/SVG 改为文件管理器显示；通过 `e7c1d77` 修复 3 处回归（放行前端 `.ste-control` 子路径仅禁整体搬动与绝对写、`tauri.conf.json` 恢复 `csp: null` 兼容内嵌酒馆与 `srcdoc` 沙箱、合并云酒馆会话锁并放行无 Basic Auth 时的自定义 `Authorization`、将 `STE_CLOUD_REDIRECT_SCOPE` 引导为实机窗口登录，补全 `http:default` 规则与 Windows 联接点单测）。
- `d0384ba` 升版至 `0.9.11`（Android `versionCode 911`），为 `scripts/release-pack.mjs` 增加打包后自动更新桌面快捷方式 `ST Explorer.lnk`（含单测与 `AGENTS.md` 约定）。已推送 `main` 与注释标签 `v0.9.11`，触发远端 [CI #48558096648](https://github.com/LYC619/st-explore/actions/runs/48558096648) 与 [Release #48558108693](https://github.com/LYC619/st-explore/actions/runs/48558108693)（自动生成草稿 Release，待完成后审核公开）。
- 本机双包已生成于 [release/2026-12-10-v0-9-11](../../release/2026-12-10-v0-9-11/使用与体验更新.md)（`d0384ba23a02`、`dirty: false`、`packaged-not-run`），桌面快捷方式 `C:\Users\yicha\Desktop\ST Explorer.lnk` 已自动指向最新免安装版并核验。`e7c1d77` 完整 `verify` 12/12 通过（213 文件／2,168 前端单测、64 酒馆源码、3 冒烟、Rust 81 通过／1 忽略、Clippy 0 警告）；`d0384ba` 升版后脚本测试 25/25、版本校验、i18n、lint、类型检查、Rust 81/81 与 Clippy 均通过。未启动正式原生程序、未读真实库，见[0.9.11 发布记录](2026-12-10-release-0.9.11.md)。

## 2026-12-05 项目审查与修复（已纳入 0.9.11）
- 修复 5 项缺陷并复核补修（回收中断不误回滚、改名收尾拦截冲突写入、角色/展示名保存保留新输入、故事/总结保存失败留原地、云端推回先核对关联资产与多世界书选择），提交为 `9116a02ba902`，见[审查报告](../reviews/2026-12-05-project-review.md)、[修复记录](2026-12-05-review-fixes.md)、[12-09 本地双包记录](2026-12-09-local-review-fixes-delivery.md)。

## 2026-12-03 0.9.10 发布收尾
- 已公开发布 [0.9.10](https://github.com/LYC619/st-explore/releases/tag/v0.9.10)（标签 `d7e4dc89e897`），整合 11 月国际化交付（`ba7b570`）、云端 SillyTavern 直连与大库提速（`37185e99c56d`，经用户桌面真机确认顺畅）及 12-02～03 使用旅程修复；详情见[0.9.10 发布记录](2026-12-03-release-0.9.10.md)、[云端直连执行记录](2026-11-27-cloud-st-and-critical-review.md)、[国际化执行记录](2026-11-26-international-release.md)。

11 月 21–23 日状态已归档：[补修前状态](history/2026-12-03-current-before-journey-followup.md)；更早见[11 月 26 日归档](history/2026-11-26-current-before-international.md)。

更新：2026-12-15，Codex。这里是状态页；过程见执行记录，历史见归档。

## 分支、版本与交付

- 当前分支：`main`，HEAD 与本地 `origin/main` 均为 `31296729cdf4`。12-13 桌面伴侣窗改动与 12-15 修复尚未提交；「五大核心库」设计草案仍保持未跟踪。
- 应用版本：`0.9.11`（Android `versionCode 911`）；注释标签 `v0.9.11` 和 12-10 本机双包对应 `d0384ba23a02`，不包含本轮改动。
- 最新本地体验包：[0.9.11 双包与使用说明](../../release/2026-12-10-v0-9-11/使用与体验更新.md)（`d0384ba23a02`、`dirty:false`、`packaged-not-run`），桌面快捷方式 `ST Explorer.lnk` 已自动更新指向该免安装版。12-09、12-03 及 11-28 历史包继续保留。
- 本批含 NSIS 安装版与免安装版双包，文件大小／SHA256 与清单一致；正式程序未运行。源码、自动检查、隔离原生、打包、用户验收、发布分别记录。

## 现行产品决定

- 定位：本地资料整理与回味，也可继续聊天；世界玩法入口保留，处于实验中，可能大改或撤回。
- ST 来源只读；STE 库、工作副本、导出副本各自独立。删除只针对明确授权的 STE 库内文件。
- 角色删除连同其故事、记录及附件一并回收；共享资产保留，见[删除原则](../principles/character-removal.md)。
- 文件库回收区默认保留 30 天后尝试系统回收；失败继续保留，未勾选删除文件时长期保留。浏览器库没有桌面文件回收区。
- 聊天筛选由当前库的 `libraryTags.chatVisible` 决定，任意标签可开关，显式全关保留；不硬编码整理状态，见[标签原则](../principles/library-tag-views.md)。
- 本轮 Android 改动限于云酒馆伴侣窗缓存；不改玩法、内嵌酒馆隔离、密钥存放、远程字体、大组件结构，不适配云盘。
- 私密正文只可由酒馆发给用户配置的模型；不得进入 Agent、截图、日志或其他服务。测试只用合成资料／固定响应。

## 未解决问题

| 问题 | 当前结论／下一步 | 依据 |
| --- | --- | --- |
| S4 偶发加载 | 已修复可复现路径，原始偶发触发仍待用户新包验证 | [记录](../verification/2026-11-09-s4-startup.md) |
| S5 关窗 | 合成库关窗通过；未证明原始触发已消失，合并进最终验收 | [记录](../verification/2026-11-09-s5-window-exit.md) |
| 总结失败／被拒 | 统一分类、超时、重试与全部生成入口已实现，合成检查通过；实际生成由用户最终确认 | [执行记录第6项](2026-11-10-closeout-execution.md) |
| 用户桌面配置位置 | Codex 中的 AppData 有重定向，不能替代用户双击环境；两种自检信号实测未识别重定向，界面已撤下位置判断，保留日志 | [更正与边界](2026-11-09-claude-stability-followup.md) |
| 聊天标签、回收站、附件批删 | 自动及独立环境有历史证据，用户桌面集中验收待做 | [附件补修](../verification/2026-11-11-existing-attachment-paths.md) |
| Android | 无真机，本轮不验证 | [原生测试边界](../guides/native-test-isolation.md) |

## 本轮交付与后续

- **收口与可靠性方案第0–13项已完成或按计划记录回退**：[最终报告](../verification/2026-11-12-closeout.md)。完整verify、浏览器56+4项及独立原生9组通过，双包已生成；共享阅读档案和交接核查完成，本轮goal收尾。后续由Claude审查及用户集中实测，不自动继续未授权发布。
- 旧藏整理／合并已独立收尾，本轮不继续；相关私密历史仅在本机 `docs/private/` 保留。
- 第4、8、11项检查点均未收到追加文件；第13项已完成，未纳入后续追加项。内嵌酒馆安全边界的选择仍留用户另行决定。

## 记录索引

- [0.9.11 合并、安全加固收口与发布记录](2026-12-10-release-0.9.11.md)
- [12-05 修复本地提交与 12-09 Windows 双包交付](2026-12-09-local-review-fixes-delivery.md)

- [11 月 1 日—12 月 5 日更新整理](../updates/2026-11-01-to-12-05.md)

- [云端酒馆直连与四路子代理全仓加固执行记录（feat/cloud-sillytavern-link）](2026-11-27-cloud-st-and-critical-review.md)
- [0.9.10 正式发布、双包与 Android 交付记录](2026-12-03-release-0.9.10.md)
- [国际化与公开产品交付执行记录](2026-11-26-international-release.md)
- [体验减负与预设重整执行记录（refactor/ux-and-polish）](2026-11-22-ux-and-preset-overhaul.md)
- [前序体验与文案打磨记录（refactor/ux-and-polish）](2026-11-22-ux-and-playability-overhaul.md)
- [五阶段加固执行记录（main）](2026-11-21-five-stage-hardening.md)
- [收口执行与恢复点](2026-11-10-closeout-execution.md)
- [全面审查及未覆盖部分](../reviews/2026-11-10-full-review.md)
- [执行前历史归档](history/2026-11-10-current-before-closeout.md)
- [原生隔离规则](../guides/native-test-isolation.md)
- [共享用户阅读档案](../../.user/03-当前进度与下一步.md)

恢复时先核对实际分支、HEAD 和工作区。旧记录中的执行、推送或数据处理授权不自动延续。
