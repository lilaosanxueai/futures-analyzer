@echo off
setlocal
rem Build the standalone Android APK without Gradle: aapt2 + javac + d8 + zipalign + apksigner.
rem Run from anywhere:  android\build.bat
rem Needs: JDK 17 on PATH, Android SDK at %ANDROID_SDK% (default %USERPROFILE%\android-sdk)
rem        with build-tools\34.0.0 and platforms\android-34.
rem Output: android\dist\szd.apk   (signed with android\keystore\szd.jks, created on first run - KEEP IT)

set "ROOT=%~dp0"
set "APP=%ROOT%app"
set "MAIN=%APP%\src\main"
set "SDK=%ANDROID_SDK%"
if "%SDK%"=="" set "SDK=%USERPROFILE%\android-sdk"
set "BT=%SDK%\build-tools\34.0.0"
set "PLAT=%SDK%\platforms\android-34"
set "BUILD=%ROOT%build\apk"
set "DIST=%ROOT%dist"
set "KS=%ROOT%keystore\szd.jks"
rem Version number lives in app\src\main\AndroidManifest.xml (android:versionCode / versionName) - bump it there.

rem Re-export constants + red-line stats from the PC app before packaging (only when .venv exists).
rem KEEP THIS FILE PURE ASCII: cmd.exe parses batch files as GBK and a UTF-8 comment swallows the next line.
set "PY=%ROOT%..\.venv\Scripts\python.exe"
if exist "%PY%" (
  echo [0/5] export assets + redline
  "%PY%" "%ROOT%export_assets.py"
  if errorlevel 1 ( echo [build] export_assets.py failed & exit /b 1 )
)

for %%f in ("%BT%\aapt2.exe" "%BT%\d8.bat" "%BT%\zipalign.exe" "%BT%\apksigner.bat" "%PLAT%\android.jar" "%MAIN%\assets\index.html") do (
  if not exist %%f ( echo [build] missing: %%f & exit /b 1 )
)
where java >nul 2>nul || ( echo [build] java not found on PATH, install JDK 17 & exit /b 1 )

if not exist "%KS%" (
  echo [build] creating signing key keystore\szd.jks - back it up, apps signed with another key cannot update this one
  if not exist "%ROOT%keystore" mkdir "%ROOT%keystore"
  keytool -genkeypair -keystore "%KS%" -storepass android -alias szd -keypass android -dname "CN=SZD,O=Personal,C=CN" -keyalg RSA -keysize 2048 -validity 10000
  if errorlevel 1 ( echo [build] keytool failed & exit /b 1 )
)

if exist "%BUILD%" rmdir /s /q "%BUILD%"
mkdir "%BUILD%\cls" "%BUILD%\dex" 2>nul
if not exist "%DIST%" mkdir "%DIST%"

echo [1/5] resources + assets
"%BT%\aapt2.exe" compile --dir "%MAIN%\res" -o "%BUILD%\res.zip"
if errorlevel 1 exit /b 1
"%BT%\aapt2.exe" link -o "%BUILD%\base.apk" -I "%PLAT%\android.jar" --manifest "%MAIN%\AndroidManifest.xml" -A "%MAIN%\assets" -R "%BUILD%\res.zip" --auto-add-overlay --min-sdk-version 24 --target-sdk-version 34
if errorlevel 1 exit /b 1

echo [2/5] java
dir /s /b "%MAIN%\java\*.java" > "%BUILD%\sources.txt"
javac --release 8 -encoding UTF-8 -classpath "%PLAT%\android.jar" -d "%BUILD%\cls" @"%BUILD%\sources.txt"
if errorlevel 1 exit /b 1

echo [3/5] dex
jar cf "%BUILD%\classes.jar" -C "%BUILD%\cls" .
if errorlevel 1 exit /b 1
call "%BT%\d8.bat" --release --min-api 24 --lib "%PLAT%\android.jar" --output "%BUILD%\dex" "%BUILD%\classes.jar"
if errorlevel 1 exit /b 1

echo [4/5] package
rem put classes.dex into the apk (PowerShell's zip library: no extra tools needed)
powershell -NoProfile -Command "Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[System.IO.Compression.ZipFile]::Open('%BUILD%\base.apk','Update'); [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($z,'%BUILD%\dex\classes.dex','classes.dex','Optimal') | Out-Null; $z.Dispose()"
if errorlevel 1 ( echo [build] failed to add classes.dex & exit /b 1 )
"%BT%\zipalign.exe" -f -p 4 "%BUILD%\base.apk" "%BUILD%\aligned.apk"
if errorlevel 1 exit /b 1

echo [5/5] sign
call "%BT%\apksigner.bat" sign --ks "%KS%" --ks-key-alias szd --ks-pass pass:android --key-pass pass:android --out "%DIST%\szd.apk" "%BUILD%\aligned.apk"
if errorlevel 1 exit /b 1
call "%BT%\apksigner.bat" verify --print-certs "%DIST%\szd.apk"
if errorlevel 1 exit /b 1

echo.
echo [build] OK: %DIST%\szd.apk
endlocal
