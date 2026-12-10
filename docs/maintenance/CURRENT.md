# ST Explorer 当前状态

## 2026-12-10 安全加固审查与回归修复
- 审查 12-09/12-10 安全提交 `b1faadb`、`e765eb4`，保留有效加固（Windows `MoveFileExW` 不覆盖改名与链接源拦截、绝对写重解析点检查、备份导入随机独占临时目录、关闭 `withGlobalTauri` 与首屏主题外置 `public/theme-init.js`、云酒馆 URL 脱敏与 `Set-Cookie` 剥离、禁止外部直接打开 HTML/SVG 改为文件管理器显示），并提交 `e7c1d77` 修复 3 处回归：放行前端维护的 `.ste-control` 子路径（仅禁整体搬动控制根目录与绝对写接口触碰）；将 `tauri.conf.json` 的 `csp` 恢复为 `null` 以兼容内嵌 ST Handlebars、`helper-host` 与前端预览 `srcdoc`；合并云酒馆会话锁、放行未配 Basic Auth 时的自定义 `Authorization` 头，并将跨源重定向 `STE_CLOUD_REDIRECT_SCOPE` 引导为实机窗口登录，同时补齐 `http:default` 的 `deny` 规则与 Windows 联接点单测。
- 完整 `verify` 12/12 通过（213 文件／2,168 项前端单测、`tavern-source` 64 项、`smoke-tests` 3 项、生产构建、Rust 81 通过／1 忽略、Clippy 0 警告）。未重打包、未推送、未启动正式原生程序。

## 2026-12-05 项目审查与修复
- 基于 main `1e4dc12` 修复审查的 5 项缺陷：回收中断不再误回滚；改名收尾失败时拦住后续冲突写入；角色保存保留新输入；故事保存失败留在当前页；云端推回准备失败即停止，多本世界书先选择。复核补修展示名清回旧值和总结切页保护。见[审查报告](../reviews/2026-12-05-project-review.md)、[修复记录](2026-12-05-review-fixes.md)。源码已于 12-09 提交为 `9116a02ba902` 并打出本地双包，见[交付记录](2026-12-09-local-review-fixes-delivery.md)。
- 全套检查 12/12、213 个文件／2,167 项前端测试和生产构建通过；Rust 70 项通过、1 项忽略，Clippy 通过。新增 24 项回归，原 5 项先失败后通过。Edge 完整页面合成操作 2/2 通过并正常退出。12-09 定向 24/24 与完整 12/12 复跑通过，本地 Windows 双包已自检。未启动正式原生程序、未读取真实库，未公开发布；新包待用户体验。“五大核心库”设计草案原样保留、未提交。

## 2026-12-03 0.9.10 发布收尾
- 已提交、快进合入 main 并推送，正式发布 [0.9.10](https://github.com/LYC619/st-explore/releases/tag/v0.9.10)。标签 `d7e4dc89e897`，本机 Windows 双包与 GitHub Windows/Android 产物均已生成并核对哈希，见[发布记录](2026-12-03-release-0.9.10.md)。
- 完整 verify 12/12、前端 2,143、Rust 70、浏览器旅程 82 与生产页面 14 通过；Rust 权限与可选助手样本各跳过 1 项。发布标签 CI 与构建全绿；最终 main `c57e50b` 的前端、Rust/Clippy、生产浏览器 CI 亦全绿。桌面正式包和 Android 真机待体验。

## 2026-12-03 使用旅程审查修复
- 四项修复及二次核查补修完成：共享弹窗触控间距、世界书首次保存保留批量与撤销、恢复内容清理旧状态、切库撤销隔离并收起过期提示。全量单测 2,143、浏览器 21 项通过；见[执行记录](2026-12-03-journey-fixes.md)。

## 2026-12-02～03 前批修复已收尾
- 用户认可；全量单测 2,087、浏览器 14；补修定向 84、Rust 导出 1 通过。见[执行记录](2026-12-02-audit-followup.md)。

## 2026-11-28 云端 SillyTavern 直连、大库秒开真机通过与测试集去水精简
- 在分支 `feat/cloud-sillytavern-link` 完成「连接云端 SillyTavern 与独立实机伴侣窗口」（免插件直连 ST 1.12–1.18 原生接口、按连接隔离 Cookie/CSRF 会话池、独立实机窗口一键过盾登录、角色卡／聊天／世界书／预设带写前备份一键推回热刷、右下角悬浮胶囊一键收回新楼层），并经四路独立子代理全仓批判性审查完成 B1–B7 七批次修复（专用 WebView 权限边界、语言无关总结文件名前缀、聊天/世界书/预设/阅读包无损往返、Gemini 思维块过滤与 Anthropic 深度指令保序、多窗驻留锁与编辑器草稿防丢、清理静默吞错、补齐至 5,296 条英文词条）。见[设计方案](../superpowers/specs/2026-11-26-cloud-sillytavern-link-design.md)、[全仓审查汇总](../reviews/2026-11-27-multi-agent-critical-review.md)、[执行记录](2026-11-27-cloud-st-and-critical-review.md)。
- 针对真机大库两轮实测（黑屏转圈与长卡骨架框），完成保留区空壳自愈、异步线程池、自动回收与读取队列解耦、$O(N)$ 扫描索引及原生批量档案/故事骨架接口，重打双包 [2026-11-28-cloud-st-fast-vault](../../release/2026-11-28-cloud-st-fast-vault/使用与体验更新.md)（`37185e99c56d`）经用户桌面真机确认恢复顺畅。随后清理过度防御源码字面量锁死测试并归并百余碎片文件（测试文件 `344 → 206`、用例 `2,758 → 2,061`、Vitest 耗时 `324s → 193s`），完整 `verify` 12/12 全绿；本批已于 12 月 3 日合入 `main` 并随 0.9.10 发布。

## 2026-11-26 国际化与公开交付已合入 main、推送远端 CI 并打出新免安装包（待用户验收）
- 已完成 `F1–F7` 全部补修、去过度防御瘦身及打开故事草稿防冲掉保护（`ba7b570`）：4,984 条英文词条 / 6,016 处调用，统一 `Lorebook`、`Standby`、`Chat styling`，保持内部枚举/标签键/预设导出路径跨语言一致，支持 `?lang=` 深链持久化、零环境变量 `docker compose up` 与 Nginx 全路由安全头。
- 完整 `verify` 12/12（`verify:web` 10/10 含 340 文件 / 2,734 前端单测、Rust 66 + Clippy）、`cap sync android`、生产浏览器 E2E 14/14、内嵌酒馆与分屏 E2E 62/62（1 原有跳过）全绿。已打出干净免安装包 [2026-11-26-i18n-and-delivery](../../release/2026-11-26-i18n-and-delivery/使用与体验更新.md)（构建 `ba7b570b4e6f`，`dirty:false`，`packaged-not-run`），快进合入 `main` 并推送 `origin/main`；未升版、未打 `v*` 标签、未发公开站。见[审查与收口记录](../reviews/2026-11-26-gemini-i18n-review.md)、[执行记录](2026-11-26-international-release.md)。

11 月 21–23 日的交付与验收状态已归档：[补修前状态](history/2026-12-03-current-before-journey-followup.md)。更早记录见[11 月 26 日归档](history/2026-11-26-current-before-international.md)，各批执行记录与安装包保留。

更新：2026-12-10，Antigravity。这里是状态页；过程见执行记录，历史见归档。

## 分支、版本与交付

- 当前分支：`main`；本地领先 `origin/main` 5 个提交（含 12-09 交付 `9116a02`／`7cac712`、安全加固 `b1faadb`／`e765eb4` 及回归修复 `e7c1d77`），均未推送。公开标签 `v0.9.10` 仍指向 `d7e4dc89e897`；恢复时核对实际 HEAD/工作区。
- 应用版本：`0.9.10`；最新本地 Windows 双包仍为 12-09 批次（`9116a02ba902`），尚未包含 12-09 晚～12-10 安全加固与修复；公开 Windows/Android 下载仍为 12-03 批次。
- 最新体验包：[12-09 修复双包与使用说明](../../release/2026-12-09-review-fixes/使用与体验更新.md)，版本 `0.9.10`、源码 `9116a02ba902`、`dirty:false`；两包大小、SHA256 与内嵌构建信息已核对。12-03 公开包与 11-28 已获用户大库确认的历史包继续保留。
- 本批含 NSIS 安装版与免安装版双包，文件大小／SHA256 与清单一致；正式程序未运行。源码、自动检查、隔离原生、打包、用户验收、发布分别记录。

## 现行产品决定

- 定位：本地资料整理与回味，也可继续聊天；世界玩法入口保留，处于实验中，可能大改或撤回。
- ST 来源只读；STE 库、工作副本、导出副本各自独立。删除只针对明确授权的 STE 库内文件。
- 角色删除连同其故事、记录及附件一并回收；共享资产保留，见[删除原则](../principles/character-removal.md)。
- 文件库回收区默认保留 30 天后尝试系统回收；失败继续保留，未勾选删除文件时长期保留。浏览器库没有桌面文件回收区。
- 聊天筛选由当前库的 `libraryTags.chatVisible` 决定，任意标签可开关，显式全关保留；不硬编码整理状态，见[标签原则](../principles/library-tag-views.md)。
- 本轮不改玩法、内嵌酒馆隔离、密钥存放、远程字体、Android、大组件结构，不适配云盘。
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
