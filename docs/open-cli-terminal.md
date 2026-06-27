# 卡片右下角 `>_` 打开/前置会话终端 — 技术实现与设计记录

> 本文档记录看板卡片 `>_` 按钮（打开/前置对应会话的 CLI）的完整技术实现、关键决策原因、已知限制，以及开发过程中导致用户感到「混乱」的根因。供代码评审 / 重构分析用。当前稳定版对应 commit `a098423`。

## 1. 功能目标

点看板卡片右下角 `>_` 按钮：
1. **该会话 CLI 在跑** → 把对应终端展示给用户（前置/聚焦那个窗口或 tab）
2. **该会话 CLI 没跑** → 开新终端，传 session 参数 `claude --resume <sessionId>`

判断标准是「**这个 session 自己的 CLI 是否在跑**」，不是看板上的 card.status，也不是「系统里有没有别的 claude 进程」。

## 2. 整体流程

```
浏览器点 >_
  → fetch GET /api/open-terminal?sessionId=<id>
  → server.js 路由：
      ① tryFocusByTitle(ai-title)        // 找 active tab / 独立窗口（窗口标题含 ai-title）
           ├─ 命中  → 前置该窗口            → { focused: true }
           └─ 未命中 ↓
      ② isSessionRunning(card.cwd)       // 读每个 claude.exe 的 PEB 工作目录，匹配会话项目目录
           ├─ 没在跑 → openNewTerminal()   → { opened: true }   // 开新 claude --resume
           └─ 在跑 ↓
      ③ tryFocusTabCycle(ai-title)       // 前置终端窗口（无法切到后台 tab，见 §5）
           ├─ 前置成功 → { focusedWindow: true }
           └─ 失败     → openNewTerminal()
  → 前端 openCli：focused→🔍 / focusedWindow→🖥 / opened→✓（不弹 alert）
```

## 3. 三态返回

| 返回 | 含义 | 按钮反馈 |
|---|---|---|
| `focused` | 该会话在 active tab 或独立窗口，**精确前置到它** | 🔍 |
| `focusedWindow` | 在跑但在后台 tab，**前置终端窗口**（用户手动 Ctrl+Tab） | 🖥 |
| `opened` | 没跑，**开新终端** `claude --resume` | ✓ |

## 4. 关键技术点

### 4.1 isSessionRunning — 「该会话 CLI 是否在跑」

读每个 `claude.exe` 进程的工作目录（PEB），与 `card.projectPath` 比较：

- PEB（x64）→ `PEB + 0x20` = `ProcessParameters` 指针 → `+ 0x38` = `CurrentDirectoryPath`（UNICODE_STRING：Length, MaxLength, Buffer）
- `OpenProcess(0x1010)`（QUERY_LIMITED_INFORMATION | VM_READ）→ `NtQueryInformationProcess` → `ReadProcessMemory` → `Encoding.Unicode.GetString`
- 两边 `TrimEnd('\')` 后 `-ieq` 比较

**为什么不用更简单的判断**：
- `card.status`：idle 会话（claude 在跑、等用户输入）不写 JSONL → mtime 老 → 被判 `ended`，不可靠。
- 「全局有无 claude 进程」：A 会话没跑、B 会话的 claude 在跑 → 会误以为 A 在跑，前置了 B 的终端（这是早期最严重的「错位」bug）。
- cwd 匹配精确到「该会话**自己**的 claude 进程」。

### 4.2 中文参数必须 base64 内嵌（关键 bug 来源）

`cwd` 和 ai-title 含中文（如 `E:\碳预算`、`分析mask类别…`）。最初通过环境变量 `KANBAN_CWD` / `KANBAN_TITLE` 传给 PowerShell —— **Node `exec` 的 env 在 Windows 对中文编码错乱**，导致：
- `isSessionRunning` 里 `$t` 乱码 → cwd 匹配失败 → 误判 `NOTRUNNING` → **错开新终端**；
- 开新终端时 cwd 错位（在 `E:\kanban` 跑 `claude --resume <碳预算的 id>`）→ 报 `No conversation found with session ID`。

**修复**：参数 `Buffer.from(s, 'utf16le').toString('base64')`，内嵌进 `-EncodedCommand` 脚本，脚本内 `[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String(...))` 解码。三个函数（`isSessionRunning`/`tryFocusByTitle`/`tryFocusTabCycle`）都改了。

### 4.3 前置窗口 — 绕过 Windows 前台锁

简单的 `SetForegroundWindow` 从非前台进程调用会被前台锁挡住（只闪任务栏图标）。`FOCUS_FN` 改用：
1. `ShowWindow(h, SW_RESTORE=9)` — 还原最小化/最大化
2. `AttachThreadInput(myThread, foregroundThread, true)` — 绕过前台锁
3. `SetForegroundWindow` + `BringWindowToTop`
4. `AttachThreadInput(..., false)` — 解除

### 4.4 openNewTerminal — 不能等 claude 退出

`claude --resume` 是常驻进程（永不退出）。最初用 `exec` 等回调才响应 → **server 卡死、HTTP 超时**。
**修复**：先 `res.end({opened})`，再 `spawn('cmd', ['/c', 'start "" /D "cwd" cmd /K claude --resume id'], { detached:true, stdio:'ignore' }).unref()`。cwd 含中文 → 作为单个 cmd 参数字符串（带引号）传，比多个 argv token 更稳。

### 4.5 localhost-only

`server.listen(PORT, '127.0.0.1')`。`/api/open-terminal` 能在本机弹终端，绝不能暴露到局域网。

### 4.6 前端不弹 alert

成功路径不能 `alert()` —— 弹窗会让浏览器抢回前台，盖住刚前置的终端。用按钮 emoji + `console.warn` 反馈。

---

## 5. 多 tab 死结（「混乱」的根源，系统级限制，无法在代码层解决）

**这是整个功能让用户感觉「混乱」的核心**。

### 5.1 现象
用户把 5+ 个 claude 会话开在**同一个 WindowsTerminal 的多个 tab**里。点某会话卡片，期望跳到对应 tab，实际多数时候前置了 WT 窗口、但显示的是**当前 active tab**（不是点的那个），且「每次点显示不同 session」（因 active tab 在变）。

### 5.2 根本限制（已穷尽验证）
1. **WindowsTerminal 隐藏非活动 tab**：进程的 `MainWindowTitle` 只暴露 active tab；UI Automation `FindAll(TabItem)` 也只返回 1 个（active 的）。后台 tab 的 UI 树根本不存在（虚拟化）。
2. **注入的 Ctrl+Tab 切不了 tab**：
   - `WScript.Shell.SendKeys('^{TAB}')` —— 不切；
   - `keybd_event` 底层注入 Ctrl+Tab（且已确认前台==WT）—— **仍不切**；
   - 但用户**手动按物理 Ctrl+Tab 能切**；
   - 结论：Claude Code 的 TUI（经 conPTY，raw input 模式）吞掉了注入的按键，物理键盘走另一条输入路径。
3. WT 没有外部 API 切 tab；`wt.exe` 不能切已有窗口的 tab。

### 5.3 因此当前行为（已与用户确认「维持现状」）
- 该会话在 active tab / 独立窗口 → `focused`（精确）
- 在跑但在后台 tab → `focusedWindow`（前置 WT 窗口，用户手动 Ctrl+Tab）
- 没跑 → `opened`（开新 resume）

### 5.4 唯一能精确跳转的方案
**每个会话用独立窗口**（不是同窗口多 tab）。每个窗口的标题 = 该会话 ai-title，`tryFocusByTitle` 能精确匹配前置。WindowsTerminal 支持把 tab 拖出成独立窗口。

---

## 6. 「混乱」的迭代过程（按出现顺序，供分析）

功能经过多轮调试，行为反复变化，给用户「混乱」感。每个根因都已修复（除 §5 多 tab）：

| # | bug | 表现 | 修复 |
|---|---|---|---|
| 1 | 判断标准不稳 | `card.status==='ended'` → 「全局有无 claude」→ 「该会话 cwd 有无 claude」。前两者误判（idle 被判 ended；别的 claude 在跑被当成目标在跑） | 改用 `isSessionRunning`（PEB cwd 匹配） |
| 2 | 中文 env 编码 | cwd/ai-title 经 env 传乱码 → isSessionRunning 误判 NOTRUNNING → 错开新终端，cwd 错位报 No conversation found | base64 内嵌 -EncodedCommand |
| 3 | 短标题跳过 | `title.length < 3` 让 "你好" 等 2 字标题的 tryFocusTabCycle 直接 cb(false) → 回退开新 | 去掉 length 检查 |
| 4 | exec 卡死 | openNewTerminal 等 claude 退出 → server 卡 → HTTP 超时 → 点了没反应 | spawn detached + unref + 先响应 |
| 5 | 端口残留 | 多次重启时旧进程没杀干净（EADDRINUSE），新代码起不来，curl 打到旧代码 → 以为修复没生效 | 手动杀 4321 进程 |
| 6 | alert 抢前台 | 前置终端后前端弹 alert → 浏览器抢回前台 → 刚显示的终端又被盖住 | 移除 alert，改 emoji 反馈 |
| 7 | **多 tab 固有限制** | 前置 WT 显示 active tab（非目标）→ 用户看到"不同 session" | **无法解决**，文档化 + 用户接受维持现状 |

---

## 7. 代码位置

- 路由 + PowerShell 编排：`server.js`
  - 路由 `/api/open-terminal`
  - `tryFocusByTitle(title, cb)` — active tab/独立窗口精确前置
  - `isSessionRunning(cwd, cb)` — PEB 读 claude cwd 判断在跑
  - `tryFocusTabCycle(title, cb)` — 前置任意终端窗口（多 tab 兜底）
  - `openNewTerminal()` — spawn detached 开新终端
  - `FOCUS_CS` / `FOCUS_FN` / `PROCCWD_CS` — 三段共享的 C# P/Invoke + 前置逻辑
- 前端：`public/index.html`
  - `openCli(id, btn)` — fetch + 三态反馈
  - `cardInnerHTML` — `>_` 按钮 DOM
- 无单测（功能强依赖运行时 Windows 进程/窗口状态，难自动化）

---

## 8. 给 codex 的分析提示

如果觉得实现「混乱」，重点看：

1. **三态判定是否合理**：`focused` / `focusedWindow` / `opened` 是否能简化？`focusedWindow`（前置了 WT 但显示的不是目标 tab）对用户是否反而比「直接开新」更困惑？
2. **isSessionRunning 是否过度工程**：PEB 读 cwd 是判断「该会话在跑」的最可靠方式，但很重（P/Invoke + ReadProcessMemory）。有无更简单且可靠的替代（如 JSONL 文件锁、handle.exe）？
3. **多 tab 兜底逻辑的价值**：既然无法切 tab，`tryFocusTabCycle` 前置一个「显示错 tab」的窗口，是否不如直接告诉用户「该会话在后台 tab，请手动切」更清晰？
4. **Windows 特定处理**：base64 中文、AttachThreadInput、spawn detached 这些是否有更优 / 更跨平台的写法。
5. **判断顺序**：`tryFocusByTitle`（active tab）先于 `isSessionRunning`，是否最优？大部分多 tab 场景下 active tab 不是目标，tryFocusByTitle 总是 miss，是否多一次 PowerShell 开销。
