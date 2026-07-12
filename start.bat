@echo off
chcp 936 >nul
cd /d "%~dp0"
setlocal

rem ===== 服务配置（单一来源；stop.bat 只取 PORT）=====
set "PORT=4321"
set "HOST=0.0.0.0"
set "AUTH_TOKEN=nlSH8Kyc7cUrOJikgDiO9GpZ"
set "ENABLE_REMOTE_CLAUDE=1"
set "URL=http://localhost:%PORT%"

echo.
echo === Claude 会话看板（后台驻留版）===

rem 已在运行 -> 直接打开页面
netstat -ano | findstr "LISTENING" | findstr ":%PORT% " >nul 2>&1 && goto :running

echo [启动] 端口 %PORT% 空闲，后台无窗口启动...
rem 用 powershell Start-Process 拉起一个隐藏的 cmd 跑 node —— 不再走 wscript。
rem wscript 在非交互式环境（agent 工具 / ! 前缀 / 计划任务）下 sh.Run 会静默失败，
rem 连 server.log 都不截断；Start-Process 在交互/非交互两种环境都稳。上面的 set
rem 变量会被子进程（powershell -> cmd -> node）逐层继承，故 node 能拿到 HOST/AUTH_TOKEN。
powershell -NoProfile -Command "Start-Process cmd -ArgumentList '/c node server.js > server.log 2>&1' -WindowStyle Hidden -WorkingDirectory '%~dp0'"

rem 轮询等待端口就绪（whisper 模型加载需几秒，最多等约 15 秒）
for /l %%i in (1,1,15) do (
    netstat -ano | findstr "LISTENING" | findstr ":%PORT% " >nul 2>&1
    if not errorlevel 1 goto :ready
    ping 127.0.0.1 -n 2 >nul
)
echo [失败] 服务未在预期时间内就绪，请查看 server.log。
if exist server.log notepad server.log
pause
exit /b 1

:ready
echo [成功] 服务已就绪，打开页面...
start "" "%URL%"
goto :end

:running
echo [提示] 服务已在运行，直接打开页面
start "" "%URL%"

:end
endlocal
