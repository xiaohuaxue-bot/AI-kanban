# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 这是什么

监控本机所有 Claude Code 终端会话进展状态的实时看板。**零 npm 依赖**（仅 Node 内置模块），单进程后端 + 单页 HTML 前端。仅 Windows（`open-terminal` 功能用了 user32/ntdll）。

## 运行

```bash
node server.js         # 启动，监听 127.0.0.1:4321（仅本机）
# 浏览器打开 http://localhost:4321；PORT 环境变量可改端口
```

无构建、无测试框架、无 lint。**改前端**（`public/index.html`）刷新浏览器即生效；**改后端**（`server.js` / `lib/sessions.js`）需重启 server（重启前若 4321 被占，先杀旧进程：`Get-NetTCPConnection -LocalPort 4321` → `Stop-Process`）。

## 架构（数据流）

```
~/.claude/projects/**/*.jsonl   ──每 2s 轮询──►   lib/sessions.js
   Claude Code 的会话日志                          parseRecords 尾部读 64KB + mtime 缓存
                                                   ↓ deriveStatus 状态推断
       浏览器 index.html  ◄──SSE /api/events──  server.js  ── snapshot / 增量 update（diff）
       EventSource → reconcile 增量渲染
```

**为什么轮询而非 `fs.watch`**：状态依赖时间流逝（running→idle→ended 随 mtime age 漂移），即使文件没写入状态也会变，轮询天然覆盖两种变化（新写入 + 时间漂移）。

## 三层职责

- **`lib/sessions.js`**（纯逻辑，所有数据解读的唯一来源）：`scanSessions` 扫描 projects 目录；`parseRecords` 尾部解析；`deriveStatus` 状态机；`messagesFromRecords`（尾部摘要）/`parseAllMessages`（全量，带 mtime 缓存，供抽屉分页）；`buildCard` 组装卡片；`diff` 快照差分。
- **`server.js`**（I/O + 编排）：静态托管 + SSE `/api/events`（snapshot/update/remove + keepalive）+ 2s `tick` 轮询差分推送 + `/api/session/:id/messages`（分页历史）+ `/api/open-terminal`（打开/前置终端，Windows API）。
- **`public/index.html`**（单文件，内联 CSS+JS）：`EventSource` 接收 → `reconcile` 增量更新 → 5 状态看板列 + 搜索过滤 + 统计面板 + 归档（localStorage）+ 详情抽屉（向上滚动分页 + 内联 markdown 渲染器 `mdToHtml`）。

## 关键设计 / 易踩坑

- **状态机 `deriveStatus`**（sessions.js）：基于末条 `assistant.message.stop_reason`（`tool_use`/`end_turn`/`max_tokens`）+ 文件 mtime age。5 状态 running / waiting / error / idle / ended。`api_error` 仅当出现在**最后一条 assistant 之后**才算「出错」（可重试错误恢复后不算）。`waiting`（等待确认）是启发式，`bypassPermissions` 模式下不出现。阈值常量在 sessions.js 顶部（`LIVE_WINDOW`/`WAIT_CONFIRM_THRESHOLD`/`TAIL_BYTES`）。
- **cwd 从记录字段读**：项目真实路径直接取 JSONL 记录的 `cwd` 字段，**不要**反向解码目录名（`E--kanban` 这类编码有歧义）。
- **`/api/open-terminal` 是 Windows 专用**（PowerShell + P/Invoke），改动前先理解整条链路：
  - 判断「该会话 CLI 是否在跑」用 `isSessionRunning`：读每个 `claude.exe` 进程的 PEB 工作目录（x64 偏移 PEB+0x20 → ProcessParameters+0x38），匹配会话 cwd。
  - **中文参数（cwd、ai-title）必须 base64 内嵌到 `-EncodedCommand`**，绝不能走环境变量 —— Node exec 的 env 在 Windows 对中文编码错乱，曾导致 isSessionRunning 误判 NOTRUNNING → 错开新终端并因 cwd 错位报 "No conversation found"。
  - 前置窗口用 `AttachThreadInput` 绕过 Windows 前台锁 + `ShowWindow(SW_RESTORE)` 还原最小化（简单 `SetForegroundWindow` 会被前台锁挡住）。
  - **多 tab 不可自动切**：WindowsTerminal 把非活动 tab 的 UI/标题完全隐藏，注入的 Ctrl+Tab 被 Claude TUI 吞掉（物理键才行，已穷尽验证）。多 tab 下不要前置任意终端窗口；返回 `needsManualSwitch`，由前端提示用户手动 Ctrl+Tab。独立窗口才能精确前置。这是系统限制，不要再尝试程序切 tab。
  - 开新终端用 `spawn detached + unref` + **先响应再启动**：`claude --resume` 永不退出，`exec` 等回调会卡死 server、HTTP 超时。
- **localhost-only**：`server.listen(PORT, '127.0.0.1')`。`/api/open-terminal` 能在本机弹终端，绝不能暴露到局域网。
- **前端成功路径不要 `alert`**：弹窗会让浏览器抢回前台，盖住刚前置的终端。用按钮 emoji（🔍/↹/✓）+ toast/console 反馈；详情抽屉的 markdown 渲染器 `mdToHtml` 是先 HTML 转义再套规则，XSS 安全。

## 已知局限（详见 README）

「等待确认」启发式可能误判慢工具；仅本机、仅 Windows；子 agent 归父项目目录；多 tab 无法自动切标签。
