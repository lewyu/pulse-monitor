@echo off
rem Pulse monitor - start from source folder
cd /d "%~dp0"
python app.py --open %*
pause
