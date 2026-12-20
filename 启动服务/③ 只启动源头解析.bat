@echo off
chcp 65001 >nul
title 净像 · 源头解析服务
cd /d "%~dp0..\06_素材与示例\parse-video-service"
echo ============================================================
echo   净像 · 源头解析服务（端口 8001）
echo ============================================================
echo.
echo 用途：粘贴小红书分享链接取回原图（无损）。
echo 只在后端版页面用"源头解析"功能时才需要；普通修复不用开。
echo 关闭：直接关掉本窗口，或按 Ctrl+C。
echo.

for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8001 " ^| findstr LISTENING') do (
    echo [提示] 8001 端口已被占用（PID %%a），服务可能已在运行。
    pause
    exit /b
)

echo [启动] http://127.0.0.1:8001
py -3 server.py
pause
