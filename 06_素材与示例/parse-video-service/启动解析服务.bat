@echo off
chcp 65001 >nul
echo ============================================
echo  净像 · 源头解析服务（小红书）
echo ============================================
echo.
echo 本服务监听 127.0.0.1:8001，供后端版页面的"源头解析"功能调用。
echo 只处理小红书分享链接，纯本地运行，不上传任何内容。
echo.
echo 依赖：py -3（Python 3.13）+ fastapi + uvicorn + pyyaml（项目已具备）
echo 关闭：直接关闭本窗口
echo.
cd /d "%~dp0"
py -3 server.py
pause
