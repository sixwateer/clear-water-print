@echo off
chcp 65001 >nul
cd /d "%~dp0..\05_后端引擎"
echo ============================================================
echo   净像 - 主后端服务（端口 8000）
echo ============================================================
echo.
echo 用途：图片/PDF/批量修复。后端版页面必需。
echo 关闭：直接关掉本窗口，或按 Ctrl+C。
echo.

py -3 -c "import fastapi,uvicorn,cv2,numpy,PIL" >nul 2>&1
if errorlevel 1 (
    echo [!] 首次运行，正在安装依赖...
    py -3 -m pip install -r requirements.txt
)

echo [启动] http://127.0.0.1:8000
py -3 -m uvicorn server:app --host 127.0.0.1 --port 8000
pause
