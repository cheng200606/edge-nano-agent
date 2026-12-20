@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp003-源代码\device-agent" || goto fail
where bun.exe >nul 2>&1 || (echo 请安装 Bun 1.3+ 并重新打开窗口 & goto fail)
where node.exe >nul 2>&1 || (echo 请安装 Node.js 22+ 并重新打开窗口 & goto fail)
node -e "process.exit(parseInt(process.versions.node)>=22?0:1)" || (echo Node.js 版本过低 & goto fail)
bun -e "if (Bun.semver.order(Bun.version,'1.3.0') < 0) process.exit(1)" || (echo 需要 Bun 1.3+ & goto fail)
set "POWER_MOSQUITTO_EXECUTABLE=%CD%\tools\mosquitto\mosquitto.exe"
for %%F in (mosquitto.exe libssl-1_1-x64.dll libcrypto-1_1-x64.dll) do if not exist "tools\mosquitto\%%F" (echo 缺少 %%F，请完整解压 & goto fail)
if not defined DORM_HTTP_PORT set "DORM_HTTP_PORT=3107"
node -e "const s=require('net').createServer();s.on('error',()=>process.exit(1));s.listen(Number(process.env.DORM_HTTP_PORT),'127.0.0.1',()=>s.close())" || (echo 网关端口被占用，请退出旧演示或更换端口 & goto fail)
echo [1/2] 正在检查依赖，首次运行需要联网...
bun install --frozen-lockfile || goto fail
echo [2/2] 启动中，请打开下方 Console 和 Power panel 完整地址。输入 quit 回车退出。
bun run demo:power:all
if errorlevel 1 goto fail
exit /b 0
:fail
echo 启动失败，请查看上方提示和使用说明。
pause
exit /b 1
