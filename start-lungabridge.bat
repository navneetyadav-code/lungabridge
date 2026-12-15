@echo off
title LUNGABRIDGE + NGROK (Close this window to stop)
cd /d "%~dp0"

echo ==================================================
echo   LUNGABRIDGE + NGROK Persistent Runner
echo   Close this window anytime to stop the server.
echo ==================================================
echo.

:loop
call npm run start:ngrok
echo.
echo [LUNGABRIDGE] Process exited. Restarting in 3 seconds (Ctrl+C or close window to stop)...
timeout /t 3 /nobreak >nul
goto loop
