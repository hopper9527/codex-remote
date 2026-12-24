# Windows 手动部署 · HAPI 版

[一键安装版和手机扫码连接](installer.md) 可免去下面的命令行和密钥配置。

**第一次安装，手里没有 HTTPS 网址？** 请先看 [手机连接新手教程](start-here.md)，其中包含下载、私有连接、登录和发送测试。

本项目在电脑上运行 HAPI Hub、桌面桥和反向代理。手机使用项目自带的网页。Windows 版保留 Linux 部署和鸿蒙客户端，新增的独立会话按钮在网页中使用。

## 1. 检查本机

使用运行 Codex 的普通 Windows 账户，准备 Node.js 24 x64、Windows PowerShell 5.1 和桌面版 Codex。先在桌面版中创建一个测试项目和一条会话。浏览 Git 改动还需要 Git for Windows。

双击项目根目录的 `Check-Windows.cmd`。首次使用时，脚本通过 npm 在项目的 `windows-deployment/node_modules` 中安装固定版本的 HAPI 0.30.7。也可以在项目根目录运行以下命令。

```powershell
.\Start-Windows.cmd --check
```

检查程序只读打开历史数据库，并尝试与本机桌面端握手。它不会打开会话、发送消息或启动对外服务。

| 检查结果 | 可以做什么 |
| --- | --- |
| 桌面通信握手成功 | 网页选择历史会话。桌面端确认支持控制后，可以直接在该会话中操作。握手成功不代表所有会话都可以发送。 |
| 当前桌面通信管道不可用 | 仍可查看历史、预览工作区。在网页里选择一条未归档会话，点「从记录创建分支」或「在此目录新建」，即可在 Windows 上使用独立的 Codex 会话。 |
| 未找到桌面版或历史库 | 检查是否在正确账户下运行，是否已创建过会话。手动安装的路径可以通过下文的环境变量指定。 |

## 2. 准备手机可达的 HTTPS 入口

沿用项目的 HTTPS 方案。需要手机信任的证书，并将入口转发到本机 `http://127.0.0.1:3016`，保留 Host、Origin，允许 WebSocket 和流式响应。使用已有的 Caddy 站点时，可参考以下配置。请将示例域名换成你实际控制、已解析的域名。

```caddyfile
codex.example.org {
    reverse_proxy 127.0.0.1:3016
}
```

可使用自己的私有网络入口。Windows 启动器只监听本机，未包含证书申请、DNS 设置或公网隧道。请勿将 3016、3017、3018 直接映射到公网。手机不能用电脑的 127.0.0.1 访问，也不能用 HTTP 地址代替已配置的 HTTPS 地址。

## 3. 启动与连接

1. 双击 `Start-Windows.cmd`。按提示输入完整的 HTTPS 入口，如 `https://codex.example.org`。地址不含路径或结尾斜杠。
2. 等待三个服务启动完成，保持窗口打开。启动器不会修改 Windows 防火墙、系统服务或开机启动项。
3. 在电脑的文件资源管理器地址栏输入 `%LOCALAPPDATA%\CodexRemote\hub`。用本地文本编辑器打开 `settings.json`，查看自己的 `cliApiToken`。这是本项目的连接密钥，请勿发给他人。
4. 在手机浏览器打开 HTTPS 入口首页，使用连接密钥登录 HAPI。随后在同一浏览器、同一域名和端口打开 `/desktop/`，例如 `https://codex.example.org/desktop/`。
5. 进入测试会话。如果「发送」按钮不可用，请查看下方的连接选项。可发送「请只回复连接成功，不修改项目文件」验证。真实请求使用电脑的模型配置，可能产生费用。
6. 结束所有正在执行的任务后，在启动窗口按 Ctrl+C 停止三个服务。运行中途停止服务可能中断独立会话任务。

## 4. 会话选择

- **在电脑打开此会话** 会请求 Windows 打开原会话。只有桌面通信管道可用且会话支持操作，才会显示可控制状态。项目不会自动接管已有对话。
- **从记录创建分支** 会调用这台电脑上的 Codex，从已保存的上下文创建新会话。分支保留独立的消息记录。网页在分支创建后额外展示最近最多 8 轮继承内容，具体取决于本机 Codex 版本。较早记录可返回原会话查看。
- **在此目录新建** 会在同一工作目录新开空白会话。新建和分支都不会自动发送草稿。原会话与新会话共用项目文件，避免同时修改同一个文件。
- 显示「独立」的会话由此轮启动的本机 Codex 子进程处理。沿用电脑上的模型配置，网页中不给独立会话切换模型。单次启动最多保留 8 个独立进程。服务停止后会话记录仍在电脑上，下次可从已保存记录分支继续。若模型、登录方式或权限有问题，先在电脑上检查 Codex 配置。

## 5. 可选配置和排查

以下环境变量只影响当前 PowerShell 窗口中启动的服务。只设置实际需要的项。

```powershell
$env:CODEX_REMOTE_ORIGIN = 'https://codex.example.org'
$env:CODEX_HOME = 'D:\我的配置\.codex'
$env:HAPI_DESKTOP_CODEX_BIN = 'D:\Codex\app\resources\codex.exe'
.\Start-Windows.cmd
```

默认会从 Windows 安装包 OpenAI.Codex 查找自带的程序，历史目录默认是 `%USERPROFILE%\.codex`。如果桌面端没有提供通信管道，可设置 `$env:CODEX_REMOTE_INDEPENDENT_ONLY = '1'`，直接使用独立会话模式，避免重复等待桌面连接。

| 现象 | 检查 |
| --- | --- |
| 端口冲突 | 先检查是否已经打开本项目的启动窗口。程序不会关闭其他服务。 |
| 无法创建私有目录 | 在本机 NTFS 磁盘上，以运行 Codex 的同一个普通用户启动。状态文件存放在 `%LOCALAPPDATA%\CodexRemote\state`。 |
| 电脑正常，手机无法访问 | 先用手机打开 HTTPS 入口下的 `/health`。检查域名、证书、网络和反向代理。 |
| 已登录仍提示登录 | 确认首页与 `/desktop/` 的 HTTPS 地址、端口、浏览器和启动时填写的地址一致。 |
| 分支或新建失败 | 确认目录仍在本机，项目可访问，桌面版附带的 codex.exe 支持 app-server。先刷新会话列表，避免重复提交。 |

在电脑上检查本地服务或运行测试。集成测试使用临时用户目录、独立历史库和本机模拟模型，要求已安装桌面版 Codex。

```powershell
Invoke-RestMethod 'http://127.0.0.1:3016/health'
Invoke-RestMethod 'http://127.0.0.1:3018/health'
npm.cmd --prefix windows-deployment test
```
