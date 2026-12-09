@echo off
setlocal enabledelayedexpansion
title Push PC Game Stream Portal to YOUR GitHub Account
cd /d "%~dp0"

echo ============================================================
echo   Publish PC Game Stream Site to YOUR GitHub Pages Account
echo ============================================================
echo.
echo First, make sure you created a new empty repository on GitHub:
echo   https://github.com/new
echo   (Example name: pc-stream  ^|  Visibility: Public)
echo.

set /p GH_USER="Enter YOUR GitHub username: "
if "%GH_USER%"=="" (
    echo ERROR: GitHub username cannot be empty.
    pause
    exit /b 1
)

set /p GH_REPO="Enter repository name (press Enter for pc-stream): "
if "%GH_REPO%"=="" set GH_REPO=pc-stream

set REPO_URL=https://github.com/%GH_USER%/%GH_REPO%.git
set PAGES_URL=https://%GH_USER%.github.io/%GH_REPO%/

if not exist tools mkdir tools
echo %PAGES_URL%> tools\github-pages-url.txt

git status >nul 2>&1
if errorlevel 1 (
    git init -b main
)

git config user.name "%GH_USER%"
git config user.email "%GH_USER%@users.noreply.github.com"

git remote get-url origin >nul 2>&1
if errorlevel 1 (
    git remote add origin "%REPO_URL%"
) else (
    git remote set-url origin "%REPO_URL%"
)

git add -A
git diff --cached --quiet
if errorlevel 1 (
    git commit -m "Configure PC Game Stream portal for GitHub Pages"
)

git branch -M main
echo.
echo Pushing to %REPO_URL% ...
echo (Sign in with your %GH_USER% GitHub account if prompted.)
echo.
git push -u origin main --force
if errorlevel 1 (
    echo.
    echo Push failed. Make sure:
    echo   1. You created the repo at https://github.com/new named "%GH_REPO%"
    echo   2. You signed in to GitHub as "%GH_USER%" when prompted.
) else (
    echo.
    echo ============================================================
    echo   SUCCESS! Code pushed to %REPO_URL%
    echo.
    echo   NEXT STEP ^(one-time^):
    echo   1. Open: https://github.com/%GH_USER%/%GH_REPO%/settings/pages
    echo   2. Under "Build and deployment -> Source", select: GitHub Actions
    echo   3. Wait ~30 seconds for the Actions tab to finish.
    echo.
    echo   Your permanent iPad website URL will be:
    echo   %PAGES_URL%
    echo ============================================================
)
pause
