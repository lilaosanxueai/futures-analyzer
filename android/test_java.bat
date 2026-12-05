@echo off
rem Run the proxy logic that ships in the APK (Fetcher.java) on the desktop JVM.
rem   test_java.bat            compile + run test\FetcherTest.java (the real-endpoint part needs internet)
rem   test_java.bat sim [port] start test\ShellSim.java: the real page with /proxy going through Fetcher (Ctrl+C to stop)
rem Manual start only. Nothing here is registered to autostart.
rem KEEP THIS FILE PURE ASCII: cmd.exe parses batch files as GBK and a UTF-8 comment swallows the next line.
setlocal
cd /d "%~dp0"
if not exist build\jvm mkdir build\jvm
javac --release 8 -encoding UTF-8 -d build\jvm app\src\main\java\com\shzd\app\Fetcher.java test\FetcherTest.java test\ShellSim.java
if errorlevel 1 exit /b 1
if "%~1"=="sim" goto sim
java -Dfile.encoding=UTF-8 -cp build\jvm FetcherTest
exit /b %errorlevel%

:sim
if "%~2"=="" (set "PORT=8392") else (set "PORT=%~2")
java -Dfile.encoding=UTF-8 -cp build\jvm ShellSim %PORT%
exit /b 0
