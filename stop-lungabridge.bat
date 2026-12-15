@echo off
title Stop LUNGABRIDGE
echo Stopping LUNGABRIDGE, ngrok, and headless listener...

taskkill /F /IM ngrok.exe >nul 2>&1
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'MyAIM|ngrokRunner|server\.js|wait-once\.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
taskkill /F /FI "WINDOWTITLE eq LUNGABRIDGE + NGROK*" >nul 2>&1

echo LUNGABRIDGE stopped.
timeout /t 2 /nobreak >nul
