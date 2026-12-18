@echo off
setlocal
cd /d "%~dp0"

set "YTDLP_URL=https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"

echo ===============================================
echo  Dovia - Setup yt-dlp + FFmpeg + FFprobe
echo ===============================================
echo.

if exist "yt-dlp.exe" (
  echo Memeriksa yt-dlp.exe yang sudah ada...
  "yt-dlp.exe" --version >nul 2>&1
  if errorlevel 1 (
    echo File yt-dlp.exe rusak atau tidak bisa dijalankan. Mengunduh ulang...
    del /q "yt-dlp.exe" >nul 2>&1
  ) else (
    echo Memeriksa pembaruan yt-dlp resmi...
    "yt-dlp.exe" --update
    goto :ffmpeg
  )
)

echo Mengunduh yt-dlp resmi dari GitHub...
where curl.exe >nul 2>&1
if not errorlevel 1 (
  curl.exe -fL --retry 3 --retry-delay 2 "%YTDLP_URL%" -o "yt-dlp.exe"
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Invoke-WebRequest -Uri '%YTDLP_URL%' -OutFile 'yt-dlp.exe'"
)

if not exist "yt-dlp.exe" (
  echo.
  echo GAGAL mengunduh yt-dlp.exe.
  echo Unduh manual: %YTDLP_URL%
  pause
  exit /b 1
)

echo yt-dlp version:
"yt-dlp.exe" --version
if errorlevel 1 (
  echo GAGAL: yt-dlp.exe tidak dapat dijalankan.
  pause
  exit /b 1
)

:ffmpeg
echo.
echo Memeriksa FFmpeg...
where ffmpeg.exe >nul 2>&1
if not errorlevel 1 goto :check_node
if exist "ffmpeg.exe" goto :check_node

echo FFmpeg belum ditemukan. Mencoba instalasi melalui Windows Package Manager...
where winget.exe >nul 2>&1
if errorlevel 1 goto :manual_ffmpeg
winget install --id Gyan.FFmpeg --exact --silent --accept-package-agreements --accept-source-agreements
if errorlevel 1 goto :manual_ffmpeg

echo.
echo FFmpeg berhasil dipasang. Tutup CMD ini dan buka CMD baru agar PATH diperbarui.
set "FFMPEG_INSTALLED_NOW=1"
goto :check_node

:check_node
echo.
set "NODE_MIN_MAJOR=22"
echo Memeriksa Node.js (minimal versi %NODE_MIN_MAJOR%)...
where node.exe >nul 2>&1
if errorlevel 1 (
  echo Node.js belum terdeteksi di PATH.
  echo Dovia membutuhkan Node.js versi %NODE_MIN_MAJOR% atau lebih baru.
  echo Unduh dari https://nodejs.org/ lalu buka terminal baru.
  pause
  exit /b 1
)

node --version
if errorlevel 1 (
  echo Node.js ditemukan tetapi tidak dapat dijalankan.
  echo Periksa instalasi Node.js dan PATH, lalu coba lagi.
  pause
  exit /b 1
)

node -e "const major = Number(process.versions.node.split('.')[0]); const minimum = Number(process.env.NODE_MIN_MAJOR); process.exit(Number.isInteger(major) && Number.isInteger(minimum) && major >= minimum ? 0 : 1)" >nul 2>&1
if errorlevel 1 (
  echo.
  echo VERSI NODE.JS TIDAK DIDUKUNG.
  echo Dovia membutuhkan Node.js versi %NODE_MIN_MAJOR% atau lebih baru.
  echo Silakan perbarui Node.js dari https://nodejs.org/ lalu buka terminal baru.
  pause
  exit /b 1
)
echo Node.js memenuhi persyaratan minimal.

echo.
echo Pemeriksaan FFmpeg di PATH:
if "%FFMPEG_INSTALLED_NOW%"=="1" goto :setup_restart
where ffmpeg.exe
if errorlevel 1 (
  if exist "ffmpeg.exe" (
    echo FFmpeg ditemukan di folder project.
  ) else (
    echo FFmpeg belum ada di PATH. Lihat petunjuk di bawah.
    goto :manual_ffmpeg
  )
)
ffmpeg.exe -version 2>nul
if errorlevel 1 ffmpeg -version 2>nul

:check_ffprobe
echo.
echo Memeriksa FFprobe untuk validasi file video dan audio...
where ffprobe.exe >nul 2>&1
if not errorlevel 1 goto :ffprobe_ok
if exist "ffprobe.exe" goto :ffprobe_local

echo PERINGATAN: ffprobe.exe belum ditemukan.
echo Dovia memerlukan FFprobe agar file tidak dinyatakan berhasil
echo sebelum dipastikan memiliki stream media yang sesuai (MP4 atau MP3).
echo Instal paket FFmpeg lengkap, pastikan ffprobe.exe ada di PATH,
echo atau letakkan ffprobe.exe di folder project ini.
echo.
goto :manual_ffmpeg

:ffprobe_local
ffprobe.exe -version >nul 2>&1
if errorlevel 1 goto :manual_ffmpeg
:ffprobe_ok
ffprobe.exe -version >nul 2>&1
if errorlevel 1 ffprobe -version >nul 2>&1

:setup_done
echo.
echo Setup selesai. Jalankan:
echo node aio.js "URL_VIDEO"
echo.
echo Pilihan lain:
echo node aio.js "URL_VIDEO" --best
echo node aio.js "URL_VIDEO" --list
echo.
pause
exit /b 0

:setup_restart
echo FFmpeg baru saja dipasang.
echo Tutup terminal ini, buka CMD baru, lalu jalankan setup-ytdlp.bat sekali lagi
echo untuk memeriksa ffmpeg.exe dan ffprobe.exe melalui PATH.
echo.
pause
exit /b 0

:manual_ffmpeg
echo.
echo Paket FFmpeg lengkap (ffmpeg.exe dan ffprobe.exe) diperlukan untuk download MP3 serta validasi file MP4 dan MP3.
echo Coba jalankan CMD sebagai pengguna biasa:
echo winget install --id Gyan.FFmpeg --exact

echo Atau unduh build Windows dari:
echo https://www.gyan.dev/ffmpeg/builds/
echo Pastikan ffmpeg.exe DAN ffprobe.exe tersedia di PATH atau folder project ini.
echo.
pause
exit /b 1
