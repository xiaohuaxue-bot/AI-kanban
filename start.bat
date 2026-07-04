@echo off
chcp 936 >nul
cd /d "%~dp0"
setlocal
set "PORT=4321"
set "URL=http://localhost:%PORT%"

echo.
echo === Claude 会话看板（后台常驻版）===

netstat -ano | findstr "LISTENING" | findstr ":%PORT% " >nul 2>&1 && goto :running

echo [启动] 端口 %PORT% 空闲，后台拉起服务（无窗口）...
wscript "start.vbs"

for /l %%i in (1,1,8) do (
    netstat -ano | findstr "LISTENING" | findstr ":%PORT% " >nul 2>&1
    if not errorlevel 1 goto :ready
    ping 127.0.0.1 -n 2 >nul
)
echo [错误] 服务未在预期时间内就绪，请查看 server.log。
if exist server.log notepad server.log
pause
exit /b 1

:ready
echo [完成] 服务已就绪，打开浏览器...
start "" "%URL%"
goto :end

:running
echo [提示] 服务已在运行，直接打开网页。
start "" "%URL%"

:end
endlocal