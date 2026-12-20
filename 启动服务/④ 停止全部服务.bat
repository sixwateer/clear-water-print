@echo off
chcp 65001 >nul
title 净像 · 停止全部服务
echo ============================================================
echo   净像 · 停止本地服务
echo ============================================================
echo.
echo 将关闭占用 8000 / 8001 端口的进程（即净像的后端服务）。
echo 这不会影响其他程序，但请确认这两个端口跑的是净像服务。
echo.
set /p "CONFIRM=确认停止？输入 y 回车："
if /i not "%CONFIRM%"=="y" (
    echo 已取消。
    pause
    exit /b
)

for %%P in (8000 8001) do (
    for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":%%P " ^| findstr LISTENING') do (
        echo [停止] 端口 %%P 的进程 PID %%a
        taskkill /PID %%a /F >nul 2>&1
    )
)

echo.
echo 服务已停止。
pause
