@echo off
chcp 65001 >nul
echo ============================================
echo  净像 · 完整服务一键启动
echo ============================================
echo.
echo 将启动两个本地服务：
echo   1) 主后端服务     127.0.0.1:8000  (批量/PDF/AI修复)
echo   2) 源头解析服务   127.0.0.1:8001  (分享链接取原图)
echo.
echo 然后在浏览器打开：02_HTML版\原始原型_对接后端版.html
echo.
echo --------------------------------------------
echo 注意：请用 py -3（WindowsApps Python 3.13），
echo       不要用 WorkBuddy 自带的 3.13.12（依赖损坏）。
echo --------------------------------------------
echo.

start "净像-主后端" cmd /c "cd /d %~dp005_后端引擎 && py -3 -m uvicorn server:app --host 127.0.0.1 --port 8000 & pause"
start "净像-源头解析" cmd /c "cd /d %~dp006_素材与示例\parse-video-service && py -3 server.py & pause"

echo 两个服务已在新窗口启动，请稍候几秒。
echo 关闭服务：关闭对应的两个窗口。
echo.
pause
