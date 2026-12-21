@echo off
setlocal

where py >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Python Launcher (py) tidak ditemukan.
  echo Install Python 3.9 atau lebih baru, lalu buka terminal baru.
  exit /b 1
)

py -3 --version
if errorlevel 1 (
  echo [ERROR] Python 3 tidak tersedia melalui Python Launcher.
  exit /b 1
)

py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)"
if errorlevel 1 (
  echo [ERROR] Dovia membutuhkan Python 3.9 atau lebih baru untuk image downloader.
  exit /b 1
)

echo.
echo [INFO] Menginstal atau memperbarui parth-dl dan gallery-dl...
py -3 -m pip install --upgrade parth-dl gallery-dl
if errorlevel 1 (
  echo [ERROR] Instalasi image downloader gagal.
  exit /b 1
)

echo.
echo [INFO] Memeriksa command downloader...
where parth-dl >nul 2>nul
if errorlevel 1 (
  echo [WARNING] parth-dl belum ditemukan di PATH.
  echo Tambahkan folder Scripts Python ke PATH, lalu buka terminal baru.
) else (
  parth-dl --version
)

where gallery-dl >nul 2>nul
if errorlevel 1 (
  echo [WARNING] gallery-dl belum ditemukan di PATH.
  echo Tambahkan folder Scripts Python ke PATH, lalu buka terminal baru.
) else (
  gallery-dl --version
)

echo.
echo Selesai. Jika command belum dikenali, buka terminal baru setelah memperbarui PATH.
exit /b 0
