@echo off
setlocal
node --import tsx "%~dp0src\cli\index.ts" %*
