@echo off
title PC Steam Game Stream (Sunshine + Moonlight Web + Cloudflare)
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-PC-GameStream.ps1"
pause
