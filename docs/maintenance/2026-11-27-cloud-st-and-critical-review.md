# 2026-11-27 连接云端 SillyTavern 独立实机窗口与四路子代理全仓审查加固执行记录

## 背景与目标

在分支 `feat/cloud-sillytavern-link`（基于 `main` `47dd6af` 切出）一次性完成两阶段工作：

1. **阶段 A（连接云端 SillyTavern 与独立实机伴侣窗口）**：按设计方案 [2026-11-26-cloud-sillytavern-link-design.md](../superpowers/specs/2026-11-26-cloud-sillytavern-link-design.md) 落地免服务端插件的云端／自建／局域网 SillyTavern 1.12–1.18 直连能力，打通「设置连接管理 → 扫描勾选拉取入库 → 独立实机伴侣窗口过验证与边改边测 → 角色卡／聊天／世界书／预设一键推回热刷 → 右下角悬浮胶囊一键收回当前聊天／角色」。
2. **阶段 B（四路独立子代理全仓批判性审查与自主实施）**：启动四名只读审查子代理（Rust 安全与存储、云端协议与核心业务一致性、酒馆运行时与多窗并发、页面交互与玩家文案红线）对全仓库（不含实验页 `WorldPlay.tsx`/`GalPlay.tsx` 与 `docs/private/`）做地毯式批判性审查，汇总生成 [2026-11-27-multi-agent-critical-review.md](../reviews/2026-11-27-multi-agent-critical-review.md)，并按 B1–B7 七个切片将已核实问题全部自主修复并回归验证。

---

## 原来怎样影响使用 → 现在怎样

### 一、云端酒馆协同与实机伴侣窗口（阶段 A + 切片 B1/B3）

- **原来**：在 Zeabur、自建服务器或局域网运行云端 SillyTavern 时，只能靠手动导出 ZIP 备份或零散单文件往返导入导出；遇到 Cloudflare Turnstile 护盾、Basic Auth 或酒馆登录页时无法直接同步，在拾忆里精修完人设、开场白、世界书、预设或楼层后也没法顺手推回云端马上发消息测试手感。
- **现在**：
  1. **双通道免插件直连**：桌面端新增 `st-cloud://<connectionId>/...` 来源协议与原生 HTTP 会话池（自动维护 Cookie 与 `/csrf-token`，按连接 ID 隔离会话并限制 64 MB 响应体积与跳转次数）；支持配置 Basic Auth、SillyTavern 账号密码与自定义请求头，凭据只存系统敏感配置目录，绝不落入文件库 JSON。
  2. **独立实机伴侣窗口（Companion Window）**：遇到 Cloudflare 五秒盾、502/503 容器唤醒或登录拦截时，可一键弹出独立原生 WebView 子窗口，点一下过盾或登录后自动回传同源桥接通道；主窗口切库或应用重启时自动回收遗留子窗。
  3. **双向按需同步与一键热刷**：设置页与导入卡片支持扫描云酒馆角色、聊天、世界书与预设（世界书改为勾选后按需拉取正文，避免几百本世界书预览卡顿；兼容原版 ST `Record<预设名, 下标>` 的 `openai_setting_names` 及含 `/` 子目录预设名）；在角色详情、聊天导入导出面板、世界书编辑器与预设编辑器均可带写前本地备份一键推回云端，并自动在实机窗口触发热重载（实机窗口正忙或尚未进主页时温和提示稍候）。
  4. **实机窗口悬浮小胶囊与并发互斥**：在实机伴侣窗口右下角提供可收起的「拾忆联动」胶囊，支持一键收回当前对话新楼层或整张角色卡；按连接串行排队，且当目标故事正在拾忆内置酒馆打开或生成回复时自动拦截保护，防止双边覆盖。

### 二、Rust 边界、文件库一致性与无损往返（切片 B1/B2/B4）

- **原来**：
  - Tauri `plugin:http` 默认通配能力过宽；ZIP 备份解压对低压缩率超大单条目膨胀比与解压临时目录连接归属缺少二次校验；诊断包脱敏未覆盖 `cookie` / `x-csrf-token` 头。
  - 切换英文界面时，`vault-backend` 与 `story-maintenance` 用界面翻译后的 `SUMMARY_KIND_LABELS` 拼磁盘文件名，导致英文模式下写出的分卷总结在切回中文或跨语言扫描时脱钩。
  - 编辑楼层说话人/角色后导出 `.jsonl`、隐藏 TXT 导入的无 `rawData` 楼层、世界书 `uid` 冲突、预设 `smart` 精简导出时未启用内置 `marker` 插槽保序、以及阅读包增量合并时保留桌面端已有立绘卡面均存在边界损耗风险。
- **现在**：
  - 拆出专用 `cloud-companion` WebView 能力（精确绑定 `cloud_tavern_bridge_reply` / `cloud_tavern_capsule_action` 命令并校验窗口标签前缀与预期 `Origin`），收紧 HTTP/ZIP 限制与备份临时根所有权绑定，补齐诊断头脱敏。
  - 新增与界面语言解耦的 `SUMMARY_STORAGE_PREFIXES` 与兼容双语扫描的 `ALL_SUMMARY_FILE_PREFIXES`，英文界面下依然稳定写入标准文件名并兼容读取旧英文前缀文件。
  - `serializeChatJsonl` 权威同步说话人、发言角色、显隐状态与激活候选且不向无 `send_date` 的 `rawData` 注入动态时间戳；`hideMessage` 为无 `rawData` 楼层补齐最小身份字段防误删；`parseWorldBook` 自动去重碰撞 `uid`；`exportPreset(..., { mode: 'smart' })` 原位保留禁用内置 `marker`；阅读包导入在传入包不含媒体字节时完整保留本地已有立绘与卡面。

### 三、多协议 AI 适配、多窗会话锁与页面草稿防丢（切片 B5/B6/B7）

- **原来**：
  - Gemini 开启推理时返回的 `thought: true` 片段会混入正文；Anthropic 将中段 `@depth` / 越狱 `system` 块全部上提到顶层 `system` 破坏注入深度，且在首楼为角色开场白（`assistant`）时缺首条 `user` 消息易报 400；流式请求缺少总墙钟超时上限。
  - 总结引擎与故事树提取未跳过手动隐藏楼层与 `/comment`（OOC）楼层；故事树导入未拦截跨节点 `parentId` 环路；按锁改名故事时漏同步关联分卷总结与故事树里的冗余 `bookTitle`。
  - 页内模式进入酒馆后切去其他页面（后台驻留态 `detached: false`）时，聊天处理页与角色删除未识别该故事仍被酒馆持有；独立酒馆窗口关闭落盘失败时 `closing` 旗标未复位；`CardViewer` 与 `RegexTool` 缺少未保存草稿路由拦截及按库作用域隔离。
  - 多处文件读取/关联查询存在静默 `.catch(() => [])`；内置提示词面板分组/标题/说明在英文界面下仍显示中文；窄屏双栏与无指针设备悬停按钮可触达性不足。
- **现在**：
  - Gemini JSON/SSE 双路径过滤 `thought: true`；Anthropic 仅提取前导 `system`，原位保留中后段深度注入块并在首条为 `assistant` 时自动补 `[对话开始]`；流式请求接入 `totalMs` 总超时与多行 `data:` 拼接。
  - 总结、微总结、故事树与小说视图统一过滤 `hidden` 与 OOC 楼层；`parseStoryTreeJSON` 自动断环归根；故事改名同步刷新关联总结与故事树标题；浏览器 IDB 备份导入与清空补发 `notifyRecordChanged`。
  - 新增 `isStoryOpenInRoleplay` 与 `prepareRoleplayForVaultSwitch` 统一覆盖独立子窗与页内驻留会话，补齐关窗刷盘失败时的 `closing: false` 恢复；为 `CardViewer` 与 `RegexTool` 接入兼容 `<MemoryRouter>` 的 `SafeRouteBlocker`、`beforeunload` 与按库作用域会话键。
  - 清空静默吞错并改为明确报错提示（如 `RecordWorkbench` 读取已有分卷失败时暂停自动重置卷号以防错位）；补齐全部内置提示词与云酒馆词条（英文词条增至 **5,296 条**，覆盖 **6,287 处调用**）；加固 Nginx `/healthz` 与 `.html` 安全响应头、Docker 0.0.0.0 监听健康检查及多页面窄屏与 44px 触控热区。

---

## 验证了什么、还缺什么

### 已通过的自动化验证

1. **全量门禁 `npm run verify`（12/12 全绿）**：
   - `version`、`script-tests`（24/24 含 Nginx 安全头、公开站无脚本可用性与打包脚本校验）、`i18n`（5,296 条英文词条 / 6,287 处调用零缺失零裸中文 JSX）、`lint`（0 errors）、`types-app`（0 errors）、`types-node`（0 errors）；
   - `vitest`：**343 个测试文件 / 2,752 条用例通过**（1 条原有跳过，含新增 `st-cloud-protocol.test.ts`、`st-cloud-ui-and-capsule.test.tsx` 与 `critical-review-regressions.test.ts`）；
   - `tavern-source`、`smoke-tests`、`build`（生产前端构建通过）、`rust-tests`（**69 条通过** / 1 条原有忽略）、`clippy`（`-D warnings` 零警告）。
2. **浏览器无头冒烟与双组 Playwright E2E 全绿**：
   - `smoke`（`native-guard` + `maintenance-reader` + `route-assets`）：通过；
   - 生产构建浏览器 E2E（`playwright.production.config.ts`）：**14/14 通过**；
   - 内嵌酒馆与独立分屏窗口 E2E（`playwright.roleplay.config.ts`）：**62/62 通过**（1 条原有跳过）。
3. **Android Web 资产同步**：`npx cap sync android` 通过（3 个 Capacitor 插件与构建产物同步正常）。

### 尚未执行或留待用户实测的边界

- **真实云端 SillyTavern 桌面实机联调**：云端直连与实机伴侣窗口已在单元测试与组件测试通过模拟原版 ST 1.14 端点、CSRF 轮换、503 容器唤醒与 Cloudflare 护盾响应完成验证；真实 Zeabur／自建酒馆网络环境、Turnstile 真人点击过盾与 Tauri 原生伴侣子窗口实际手感留待用户在桌面端实测确认。
- **打包、合并与发布状态**：
  1. 首测 `2026-11-27-cloud-st-link`（`4cdf82bd8dc6`）后修复保留区无清单空壳目录自愈、Tauri `spawn_blocking` 异步 IO 与附属库按需缩略图（`2b0f58fc4b6b`），消除了启动黑屏转圈。
  2. 次测发现真实大库下「聊天 / 角色库」仍长时间停在骨架占位框（47 秒未返回），复盘脱敏日志与代码链路后定位并根治三处深层瓶颈（提交 `37185e9`）：① 启动第 5 秒自动回收检查原在 `withVaultMutation` 独占锁内跑串行全盘扫描并在结束时递增 `revision` 清空全库已建索引，现改为先等首屏角色列表就绪、在锁外并发扫描且清理保留区时不冲掉实时索引；② 将 `file-maintenance.ts` 中 `ownedPaths` 与空目录判定两处 $O(N^2)$ 全盘遍历改为 $O(N)$ 预建索引；③ 在 Tauri 原生层新增保持同等根目录边界校验的批量接口（`vault_list_dirs_batch`、`vault_stats_batch`、`vault_read_texts_batch`、`vault_read_story_skeletons_batch` 多线程剥离长聊天正文骨架），并在 `buildIndex` 同步预热角色 `lightCache`，将百卡级大库启动跨进程调用从数千次降至三十余次、切页降至个位数。
  3. 全量 `verify` 12/12（**344 文件 / 2,757 前端单测**、**Rust 70 + Clippy 零警告**）通过，已重打干净双包 `release/2026-11-28-cloud-st-fast-vault/`（`37185e99c56d`，`dirty: false`，`packaged-not-run`：安装版 `27,637,087` 字节，SHA256 `8e0bd214996d96aa3eef841b059df3cc16d933da4475d1d22e48c000bb9b2de9`；免安装版 `39,351,808` 字节，SHA256 `9dd6e0865f3ebb4f2949cd810f150b792966afcc861794053342cfdc4049ce43`），用户已在桌面真机大库实测确认恢复可用。
  4. 按用户要求对历史累积测试集做全面去水精简与模块归并：剔除 `readFileSync` 搜源码字面量／Tailwind 像素类的反重构枷锁测试、自写假桩回声测试、数十遍全页重复挂载与笛卡尔积排列组合故障矩阵，删除零引用废弃组件 `CharacterLoadoutBar.tsx`，并将百余个十几行的补丁碎测试按业务域归并至单文件 `< 500` 行内；完整保留全部无损往返、写时复制、草稿防丢、回收区保留、隐私红线与可读对比度真防线。测试文件由 **344 减至 206 个**（-40.1%），用例由 **2,758 减至 2,061 条**（-697 条，0 跳过），Vitest 耗时由 **324.3s 降至 193.1s**（提速 131 秒），全量 `verify` 12/12 一次全绿；因未触碰生产业务运行时逻辑，无需重复打包。当前尚未合并 `main`、尚未推送远端。
- **Android 真机**：无真机环境，本轮仅验证 Web 构建与 `cap sync android` 通过。
