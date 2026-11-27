# 多子代理全仓批判性审查汇总与实施方案（2026-11-27）

## 1. 审查背景与分工

在完成「云端 SillyTavern 原版直连与独立实机伴侣窗口」首轮实现后，按工作流启动了 4 个互不干扰的只读批判性审查子代理，对**全仓库存量代码 + 本次新增云酒馆代码**（已按项目约定排除实验性 `WorldPlay.tsx` / `GalPlay.tsx` 与 `docs/private/`）进行了逐行挑刺审查：

1. **Rust 安全与存储审查员**：覆盖 `src-tauri/` 全量原生命令与窗口桥接、`src/lib/vault/` 文件库与维护恢复、`src/lib/st-cloud/` 协议与传输安全。
2. **核心业务与数据一致性审查员**：覆盖 `src/lib/`（聊天序列化、导入合并、角色卡内嵌资产、世界书/预设解析、阅读包、立绘恢复日志、LLM 适配器、故事树与总结引擎）与 `src/types/`。
3. **酒馆运行时与多窗并发审查员**：覆盖 `src/lib/roleplay/` 全量 38 个模块、`src/tavern/` 与 `scripts/tavern/`、`Roleplay.tsx` / `RoleplayWorkspace.tsx`、独立子窗口与云伴侣窗口并发互斥。
4. **页面交互与体验红线审查员**：覆盖全站页面草稿保护、静默吞错排查、移动端 44px 触控与窄屏自适应、RP 玩家自然人话与中英双语完整性，以及 `Dockerfile` / `nginx.conf` / `scripts/` 构建校验链。

---

## 2. 经源码复核确认的核心问题清单（去重合并后）

### A. 安全边界、原生桥接与云端协议层（P1 / 高优 P2）
1. **外部云酒馆窗口跨源跳转消息泄露风险**（`src-tauri/src/cloud_tavern.rs`、`cloud_tavern_script.js`）：
   - `post_message_to_window` 下发消息前未在 UI 线程核验 `ICoreWebView2::Source` 当前真实 URL（Origin + 子路径前缀），若窗口跳往第三方登录网关可能收到桥接信封；`WebMessageReceived` 也在校验 `source_url` 前提前拷贝并解析了整段消息体。
   - 伴侣脚本运行于外部页面 Main World，需在 `DocumentCreated` 顶层预捕获原生 `JSON` / `fetch` / `btoa`、在胶囊点击处核验 `event.isTrusted`，并用系统 CSPRNG（`BCryptGenRandom`）生成会话令牌与限制单次响应体积（64 MiB）。
2. **伴侣窗口切换连接时的异步 `WindowEvent::Destroyed` 竞态**（`src-tauri/src/cloud_tavern.rs`）：
   - 连接 A 切连接 B 时，旧窗口异步迟到的 `Destroyed` 回调未核对会话序号（`session_id`），会误清空新连接会话；同时需用带序号窗口标签或安全回滚避免 `.build()` 重名失败遗留脏状态。
3. **云端预设拉取下标错位损坏数据**（`src/lib/st-cloud/protocol.ts`）：
   - 原版 SillyTavern `/api/settings/get` 的 `openai_setting_names` 是 `Record<预设名, 数组下标>`，曾删除预设或含纯数字预设名时不能按 `Object.keys` 顺序配对 `openai_settings[i]`，必须按映射值下标读取。
4. **写回与恢复把网络/协议异常误判为「首写缺文件」跳过备份覆盖远端**（`protocol.ts`、`st-writeback.ts`、`sync-import.ts`、`lib.rs`）：
   - `fetchChatJsonl` 需在 `/api/chats/export` 404 时平滑回退 `/api/chats/get`；`createCloudWritebackIO.readText` 遇到未找到时必须先向角色聊天列表核实该角色存在且目标聊天确实尚未创建，绝不把网关 404 / 读盘异常当成首写放行；本地 `vault_read_abs_text` 也需区分授权根目录离线与叶文件不存在。
5. **`tauri-plugin-http` 剥离 `Cookie` 头、共享明文 `.cookies` 与强塞 `Origin: http://tauri.localhost`**（`src-tauri/src/cloud_tavern.rs`、`src/lib/st-cloud/runtime.ts`）：
   - 复用工程已内置的 `tauri_plugin_http::reqwest` 在 Rust 侧提供主窗口专用 `cloud_tavern_http_request` 命令：按 `connectionId` 隔离纯内存 `cookie::Jar`（不落盘，重握手/删连接即时销毁）、保留自定义请求头、对齐同源 `Origin` 并实施 64 MiB 流式体积上限；同时将云酒馆入口收敛至桌面端 `tauri`（移动端避免假保存至内存），并提供 `config_set_batch` 原子写配置。
6. **云端两阶段世界书按需拉取、图片响应校验、子路径斜杠与 `Index(0)` / 群聊边界**（`sync-import.ts`、`protocol.ts`、`cloud_tavern_script.js`、`source-path.ts`）：
   - 取消 `<= 24` 本世界书强行全拉逻辑，改为从已选角色 PNG 的 `extensions.world` 与聊天首行 `world_info` 精确提取引用按需补拉；`fetchCharacterPngBase64` 遇到鉴权/真人盾立即重抛并校验 PNG 魔数头；修复 `Number(null) === 0` 跳过 0 号角色、群聊 `ctx.groupId` 误认单人角色、输入框有草稿或生成中误强刷、子路径 URL 缺尾斜杠与 `chat_items` 系统行导致的假更新提示；`sanitizeSettingsObject` 扩大密钥清洗覆盖面。
7. **ZIP 备份导入安全与临时路径残留**（`src-tauri/src/st_backup_import.rs`、`src/lib/vault/st-import.ts`）：
   - 拒绝末尾空格/句点（防 `secrets.json.` 绕过黑名单）与 Windows 保留设备名；ZIP 备份导入不把一次性 `%TEMP%\ste-st-import-...` 写入记录 `sourcePath`（防二次导入全量重复与泄露本机用户名）；`st-import.ts` 同步补齐 `extension_settings.regex` 与顶层 `world_info` 兼容桥接。
8. **`diagnostics.rs` 日志文件被手动删除后停写、`lib.rs` 重解析点与 `vault_open_path` / 切库锁释放**：
   - `diagnostics.rs` 在 `ste.log` 不存在时按长度 0 继续创建；`list_dir_impl` 同步识别 `is_reparse_point`；`vault_open_path` 传入剥离 `\\?\` 的常规路径；切库更新 `vaultRoot` 时释放非活跃库互斥锁。

### B. 文件库与核心数据一致性层（P1 / P2）
1. **英文界面下 `SUMMARY_KIND_LABELS` 动态翻译导致全库总结/日记失联**（`src/types/summary.ts`、`vault-backend.ts`、`file-maintenance.ts`）：
   - 新增与界面语言解耦的固定磁盘存储前缀 `SUMMARY_STORAGE_PREFIXES`（写盘固定用标准前缀，扫描索引与回收站恢复同时兼容中英文历史前缀）。
2. **文件库非角色 Store 并发读写竞态与提前广播**（`vault-backend.ts`、`file-maintenance.ts`、`portrait-journal.ts`、`other-assets.ts`）：
   - 将全部 `VAULT_STORES` 纳入 `coordinator.queue.read('records', ...)`，把 `notifyRecordChanged` 推迟到 `mutate` 写盘完成后统一触发；`activeOperations` / `activeRecordMoves` 迁入 `mutationCoordinator` 共享；将 `.ste/写回备份/<storyId>/` 纳入故事归属清理并消除 `cleanupFiles` 循环内重复全库重扫。
3. **聊天楼层编辑/隐藏/导入与 `serializeChatJsonl` / `mergeReimport` 失步**（`chat-edit.ts`、`chat-jsonl.ts`、`chat-export-policy.ts`、`reimport-merge.ts`）：
   - 全面对齐 `name`、`role`（`is_user`）、`content`（`mes` + 激活 `swipes`）与 `hidden`（`is_system`），杜绝改说话人写回丢失及隐藏无 `rawData` 楼层后被当成系统消息误删；修复 `mergeReimport` 抹除 `ste_catalog`、空 `swipes: []` 错位及同正文新候选漏合并。
4. **角色卡内嵌世界书漏标 `embedded`、导出漏写内嵌正则、世界书撞 `uid` 静默覆盖、阅读包跨端立绘断链与 `.avif` 日志白名单**：
   - `card-embedded-assets.ts` 补标 `relations: ['embedded']`；`character-export-snapshot.ts` 同步回写内嵌正则与兼容旧内嵌世界书；`parseWorldBook` 与 `characterBookToWorldBook` 维护已占用 `uid` 集合防覆盖；`reading-pack/import.ts` 继承本地受管立绘字段并修正 0-based `clampBranchFloor`；`portrait-journal.ts` 补齐 `avif`；单角色独占内嵌资产原地更新免冗余 CoW；补齐 `png-writer` chunk 边界、`preset-parser` smart 模式插槽顺序、`preset-package` 子目录防重名与 `safeMarkdownName` 反斜杠过滤。
5. **LLM 适配器、流式总超时、隐藏/OOC 楼层过滤、故事树防环与锁内重命名**：
   - `geminiAdapter` 过滤 `part.thought === true`；`anthropicAdapter` 保持中后段指令相对位置并处理第 `#0` 楼 `assistant` 起始；`llm/client.ts` 流式请求补齐 `totalMs` 总超时与 SSE 多行帧聚合；总结/故事树/小总结统一跳过 `hidden` / `system` / `OOC` 楼层并剥离故事树末尾 `assistant` 预填；`story-tree` 防 `parentId` 环引用与归档节点吞新内容；`renameArchiveStory` 改为锁内局部更新 `bookTitle`；IDB 原始事务补发 `notifyRecordChanged`。

### C. 内嵌酒馆并发、页面草稿守卫、体验红线与部署脚本（P1 / P2 / P3）
1. **统一活跃酒馆会话占用守卫与独立窗口生命周期**（`detached-window.ts`、`RoleplayWorkspace.tsx`、`Roleplay.tsx`、`capsule-bridge.ts`、`st-import.ts`、`VaultSwitcher.tsx` 等）：
   - 导出 `isStoryOpenInRoleplay`（同时覆盖页内后台挂起态与独立窗口态），接入聊天处理、故事工作台、角色页、追更/写回、云胶囊回流及删卡/删故事守卫；修复 `handleChildClosed` 冲刷失败后 `closing` 卡死与子窗口原生关闭前冲刷；补齐切库前清理、酒馆保存错误正文透传（`host-overlay.mjs`）与 `branchId ?? null` 归一化。
2. **全站未保存草稿保护与「禁止静默吞错」落地**：
   - 补齐 `CardViewer`（含 `scopedKey`）、`RegexTool`（含 `RegexSidebar` 会话隔离与 `regex-db` 串行锁）、`SummaryWorkspace`、`Index.tsx`（重置前落盘）、`Preset` / `WorldBook`（推云前先落盘）及 `Beautify`（`AlertDialog` `Esc` 关闭与 `launchRoleplayTarget`）；清理 `GlobalSearch`、`StoryWorkspace`、`IntroSection`、`Tools`、`AIUpdateDialog`、`RecordWorkbench`、`IOPanel` 中的静默吞错。
3. **响应式布局、44px 触控热区、玩家自然人话、双语补全与部署加固**：
   - 修复 `Tools`、`RecordWorkbench`、`WorldBookHeader`、`CharacterHeader` 窄屏挤压，改造 `EntryEditor` 可聚焦删除标签与 `.ste-select` 触屏高度；替换残留黑话（`元数据`、`生效对象：1, 2`、`settings.json`），补齐 `BuiltinPromptsPanel`、`CharacterInfoRail`、`InlineStoryReader`、`CharacterHeader`、云伴侣胶囊等双语文案并升级 `scripts/i18n/check.mjs`；补齐 `nginx.conf` `/tavern/index.html` 防嵌套头与 `Dockerfile` / `build-info.mjs` 的 `STE_GIT_COMMIT` 注入。
4. **审慎排除项说明**：
   - `src-tauri/tauri.conf.json` 的全局 `security.csp` 暂不锁死 `connect-src` / `script-src`：因玩家在桌面端需直连任意自配 API 地址，且内嵌酒馆 `/tavern/index.html` 与前端美化沙盒依赖动态脚本/样式执行；伴侣外部窗口安全已通过零 Tauri IPC 暴露 + WebView2 UI 线程实时 `Source` Origin 强校验 + 预冻结内建函数闭环解决。

---

## 3. 分片实施与验证路线图

| 分片 | 范围 | 阶段验证门禁 |
| --- | --- | --- |
| **Slice B1** | `src-tauri/` 原生层（`cloud_tavern.rs`、`cloud_tavern_script.js`、专用云端 HTTP 命令、`st_backup_import.rs`、`lib.rs`、`diagnostics.rs`、`config_set_batch`） | `cargo test --lib` + `cargo clippy --lib -- -D warnings` |
| **Slice B2** | `src/lib/vault/` 与存储底座（`SUMMARY_STORAGE_PREFIXES`、全 Store 读门闩与延后通知、写回安全判据、`st-import` 桥接与备份路径、`.avif` 日志与写回备份归属） | 相关 Vault / Import / Writeback Vitest 套件 + `tsc` |
| **Slice B3** | `src/lib/st-cloud/` 与云酒馆前端组件（预设下标修复、按需拉世界书、PNG 校验、桌面端收口、密码加载锁、并发取消与保留勾选、推回前落盘与刷新缓存） | `st-cloud-*` / `st-import-*` Vitest 套件 + `tsc` |
| **Slice B4** | 聊天序列化与合并、角色内嵌资产快照、世界书 UID 去重、阅读包跨端立绘与预设/PNG 导出细节 | 聊天 / 角色 / 世界书 / 阅读包 Vitest 套件 + `tsc` |
| **Slice B5** | Gemini/Anthropic 适配器、流式总超时、总结/故事树隐藏楼层过滤、防环与锁内重命名、IDB 变更广播 | LLM / 总结 / 故事树 / 重命名 Vitest 套件 + `tsc` |
| **Slice B6** | 内嵌酒馆页内挂起锁、子窗口关闭冲刷、切库前置清理、保存报错透传与各编辑器未保存草稿守卫 | Roleplay / 页面草稿守卫 Vitest 套件 + `tavern:prepare` |
| **Slice B7** | 静默吞错清零、移动端布局与 44px 热区、玩家人话与双语补全、`i18n/check.mjs` 升级、Docker/Nginx 加固及全量回归测试 | 全量 12 项 `npm run verify` + 生产 Web / Roleplay E2E |
