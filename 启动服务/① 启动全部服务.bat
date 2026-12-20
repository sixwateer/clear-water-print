@echo off
chcp 65001 >nul
title 净像 · 启动全部服务
cd /d "%~dp0.."
echo ============================================================
echo   净像 · 后端服务一键启动
echo ============================================================
echo.
echo 本脚本会启动两个本地服务：
echo   [1] 主后端服务   127.0.0.1:8000  —— 修复/PDF/批量都靠它（必需）
echo   [2] 源头解析服务 127.0.0.1:8001  —— 只在"粘贴链接取原图"时需要
echo.

REM ---- 检查端口，已运行则跳过，未运行则启动对应子脚本 ----
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8000 " ^| findstr LISTENING') do set "P8000=%%a"
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8001 " ^| findstr LISTENING') do set "P8001=%%a"

if defined P8000 (
    echo [跳过] 8000 已在运行（PID %P8000%）。
) else (
    echo [启动] 主后端服务 8000 ...
    start "净像-主后端" /min "%~dp0② 只启动主后端.bat"
)

if defined P8001 (
    echo [跳过] 8001 已在运行（PID %P8001%）。
) else (
    echo [启动] 源头解析服务 8001 ...
    start "净像-源头解析" /min "%~dp0③ 只启动源头解析.bat"
)

echo.
echo ------------------------------------------------------------
echo 服务启动中，请等 3-5 秒，然后打开后端版页面：
echo   02_HTML版\backend.html
echo.
echo 页面右上角状态条显示"融合就绪"即表示连上了。
echo 若显示"本地内核模式"，点一下那个状态条即可重连。
echo.
echo 关闭服务：双击「④ 停止全部服务.bat」，或关掉对应窗口。
echo ------------------------------------------------------------
echo.
pause
