@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   第一次使用 WorkDaddy
echo ============================================
echo.
echo 正在把文件部署到系统并启动（纯本地复制，不联网下载）...
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-win.ps1"
echo.
echo ============================================
echo   完成！桌面会出现 WorkDaddy 图标。
echo   以后请双击桌面 WorkDaddy 图标启动。
echo ============================================
pause
