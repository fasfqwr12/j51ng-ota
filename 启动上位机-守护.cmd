@echo off
chcp 936 >nul
cd /d "%~dp0"
title J51NG 上位机（守护模式）
echo   端口 8787 ；日志写入本目录 logs\
echo   这个窗口最小化不要关，关掉服务就停。
echo.
python "serve_guard.py"
echo.
pause
