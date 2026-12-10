@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   WorkDaddy 一键修复
echo ============================================
echo.
echo 正在自动清理卡住的旧进程并重新部署，请稍候...
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-win.ps1"
echo.
echo ============================================
echo   修复完成！请双击桌面 WorkDaddy 图标启动。
echo ============================================
pause
