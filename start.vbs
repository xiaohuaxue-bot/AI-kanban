' Claude Kanban - hidden launcher
' Starts node server.js with NO console window; stdout/stderr -> server.log
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh  = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
' --- 手机访问：暴露到局域网 + 要求访问令牌 + 远程 Claude（网页内输入驱动 claude）---
' 用 cmd 行内 set 注入环境变量。赋值务必加引号写成 set "VAR=value"：
' 否则 "set HOST=0.0.0.0 && ..." 会把 && 前的空格并进值里（HOST 变成 "0.0.0.0 "，
' node 解析失败报 ENOTFOUND）。PORT 一起带上，免去依赖外部注入。
' ENABLE_REMOTE_CLAUDE=1 开启「网页内输入→无头 claude」；需配合 AUTH_TOKEN（远程≈RCE）。
' 令牌就在下面这行；手机首次访问 http://<本机IP>:4321 时输入，30 天内免再输。
' 想退回仅本机/关远程：删掉对应 set 即可。
sh.Run "cmd /c set ""HOST=0.0.0.0"" && set ""AUTH_TOKEN=nlSH8Kyc7cUrOJikgDiO9GpZ"" && set ""ENABLE_REMOTE_CLAUDE=1"" && set ""PORT=4321"" && node server.js > """ & dir & "\server.log"" 2>&1", 0, False
