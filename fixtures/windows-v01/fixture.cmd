@echo off
rem No forwarding, child processes or access to user files. Report only fixed test markers.
if "%~1"=="--version" (
  echo 0.0.1
  exit /b 0
)
if not "%~1"=="--print" exit /b 2
if not "%~2"=="--output-format" exit /b 2
if not "%~3"=="stream-json" exit /b 2
echo ready:batch-ok
set /p "v01_line="
if errorlevel 1 exit /b 3
echo ack:batch
exit /b 0
