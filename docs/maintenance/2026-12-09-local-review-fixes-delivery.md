# 2026-12-09 · 12-05 修复本地提交与 Windows 交付

12 月 5 日已修复的 5 项问题现已干净提交，并打入新的本地 Windows 安装版与免安装版。应用版本仍为 `0.9.10`，通过日期目录和构建号区分本批；本次未推送、未新建发布标签或 GitHub Release。

## 提交范围

- 起点：`main` 的 `1e4dc12e98b0d198f743f72720e5df5b356ab960`。
- 修复提交：`9116a02ba9026e6f9d428867f3a31c9ed0b02186`，包含核对后的 10 个修改文件与 7 个 12-05 新文件，共 17 个文件。
- 包含回收与改名恢复、角色/展示名草稿保护、故事和总结离页保存、云端推回准备与世界书选择，以及 24 项回归和相关维护文档。业务源码未在本次收尾中追加修改。
- `docs/superpowers/specs/2026-11-27-five-libraries-architecture-and-ux.md` 保持未跟踪，SHA256 为 `f69ff24cbdcbf07a8a2c56291e11736b3afe9e36d242f3c5750d8f27f85fbade`，提交及打包前后保持一致。

## 本次验证

- `node node_modules/vitest/vitest.mjs run src/test/vault-maintenance-recovery.test.ts src/test/editing-save-boundaries.test.tsx src/test/cloud-character-push.test.tsx --reporter=verbose`：3 文件、24 项通过。
- 使用 `scripts/verify.mjs` 的完整 `verificationSteps(false)` / `runSteps`，与 `npm run verify` 相同的 12 项检查全部通过：版本、脚本测试、国际化、lint、应用与工具类型检查、全量 Vitest、酒馆源码测试、冒烟工具测试、Vite 生产构建、Rust 库单测及 Clippy。
- 全量前端：213 文件、2,167 项通过；Rust：70 项通过、1 项 Windows 符号链接权限测试按原配置忽略；Clippy 通过。lint 为 0 错误、6 警告，与 12-05 日志逐项一致。
- 测试仅用合成内容、内存文件库及 Rust 临时目录。未读取真实资料库或正式配置，未启动正式 Tauri 程序；本轮未重复浏览器流程，12-05 的 Edge 完整页面 2/2 记录继续保留。
- 日志与逐项退出码：`.cache/verify/2026-12-09-review-closeout/results.json`，同目录保留定向、完整验证及产物自检结果。

## 本地打包与自检

执行 `npm run release:pack -- review-fixes`，沿用 12-03 的构建流程，输出到 `release/2026-12-09-review-fixes/`，见[双包与使用说明](../../release/2026-12-09-review-fixes/使用与体验更新.md)。构建状态为 `packaged-not-run`，版本 `0.9.10`，源码 `9116a02ba902`，`dirty:false`、`dirtyFiles:[]`。安装版为 NSIS，免安装版主程序为 Windows x64。

| 产物 | 文件 | 字节数 | SHA256 |
| --- | --- | ---: | --- |
| 安装版 | `ST-Explorer-0.9.10-2026-12-09-review-fixes-setup.exe` | 27,645,735 | `d3992683bd64651200c459d8a2a002e12635c0c6501dcb644e71facf2c8f55c3` |
| 免安装版 | `STE-0.9.10-2026-12-09-review-fixes-portable.exe` | 39,360,000 | `ac68d26b94e33e6c091917001dd742d500c8d2a2a8ddd2d58127d0d8c80058ac` |

`build-info.json` 与前端构建信息、EXE 内嵌信息一致；两份交付文件与构建输出大小和哈希一致，PE 文件格式有效，主程序为 AMD64。`build-manifest.json` 记录工具链与产物；`artifact-checks.json`、`SHA256SUMS.txt` 保留独立核对结果。构建日志在交付目录的 `build.log`。

## 用户体验与档案

待用户在 Windows 新包体验：保存中继续输入、故事返回与失败重试、云端多本世界书选择/缺失提醒、合成测试库清空回收后重开及记录改名后再保存。正式安装/卸载和 Android 真机本轮未测，也未构建 Android 新包。

`CURRENT.md` 与共享 `.user` 的启动、日常用法和当前进度同步到新包；保留原有图片、批注和历史，重新生成本地阅读网页。后续文档提交不改变本包的源码构建号。
