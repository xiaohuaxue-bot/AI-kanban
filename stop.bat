@echo off
chcp 936 >nul
setlocal
set "PORT=4321"

echo.
echo === 停止 Claude 会话看板 ===

set "PID="
for /f "tokens=5" %%a in ('netstat -ano ^| findstr "LISTENING" ^| findstr ":%PORT% "') do set "PID=%%a"

if "%PID%"=="" (
    echo [提示] 没有发现监听 %PORT% 的进程，服务可能未运行。
    pause
    exit /b 0
)

tasklist /FI "PID eq %PID%" 2>nul | findstr /I "node.exe" >nul 2>&1
if errorlevel 1 (
    echo [警告] 监听 %PORT% 的是 PID=%PID%，但不是 node.exe，已拒绝停止以免误杀。
    pause
    exit /b 1
)

echo [停止] 结束 node 进程 PID=%PID% ...
taskkill /PID %PID% /F >nul 2>&1
if errorlevel 1 (
    echo [错误] 停止失败。
) else (
    echo [完成] 服务已停止。
)
pause
endlocal