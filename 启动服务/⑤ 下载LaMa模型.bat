@echo off
chcp 65001 >nul
title 净像 · 下载 LaMa AI 模型
cd /d "%~dp0..\05_后端引擎"
echo ============================================================
echo   净像 · 下载 LaMa AI 模型（约 59MB）
echo ============================================================
echo.
echo 这个模型用于「AI 智能修复（LaMa）」框架，能处理极浅半透明水印。
echo 只需下载一次，之后一直能用。
echo.

if exist "models\lama_512_int8.onnx" (
    echo [提示] 模型已存在：
    for %%F in ("models\lama_512_int8.onnx") do echo    %%~zF 字节
    echo 如需重新下载，请先删除该文件。
    pause
    exit /b
)

if not exist "models" mkdir "models"

echo [下载中] 从 HuggingFace 下载（需要网络，可能要几分钟）...
curl -L -x http://127.0.0.1:7897 "https://huggingface.co/g-ronimo/lama/resolve/main/lama_512_int8.onnx" -o "models\lama_512_int8.onnx"

if errorlevel 1 (
    echo [!] 走代理下载失败，尝试直连...
    curl -L "https://huggingface.co/g-ronimo/lama/resolve/main/lama_512_int8.onnx" -o "models\lama_512_int8.onnx"
)

if exist "models\lama_512_int8.onnx" (
    for %%F in ("models\lama_512_int8.onnx") do echo [完成] 模型已下载：%%~zF 字节
    echo 打开 http://127.0.0.1:8000/api/v2/lama/status 确认 available:true
) else (
    echo [失败] 模型下载失败，请检查网络/代理，或手动下载到 models 目录。
)
pause
