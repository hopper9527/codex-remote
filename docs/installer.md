# Windows 扫码版 · 第一次连接

[**下载 zeus-gpt-remote 0.6.0 安装包（Windows x64）**](https://github.com/hopper9527/zeus-gpt-remote/releases/download/v0.6.0/Codex-Remote-Setup-0.6.0-x64.exe)　·　[发布说明和 SHA256 校验值](https://github.com/hopper9527/zeus-gpt-remote/releases/tag/v0.6.0)

**先准备好一台能运行桌面版 Codex 的 Windows 电脑和你自己的手机。** 在电脑上选一个测试项目，先发一条「你好」，确认 Codex 能回复。项目不提供模型账号或额度。

## 1　电脑安装

在电脑上下载文件名以 `.exe` 结尾的安装包，双击运行，等待「Codex 远程」窗口打开。安装器会创建桌面和开始菜单快捷方式。以后双击桌面上的「Codex 远程」即可。

- 适用于 Windows x64，需 .NET Framework 4.7.2 或更高版本。安装在当前账户下，用和 Codex 相同的 Windows 用户运行。
- 安装包已内置运行环境和临时连接工具，无需安装 Node.js、编辑配置文件或手动输入密钥。GitHub 的 Source code 是供开发者使用的源码。
- 此版本没有代码签名，Windows 可能提示「未知发布者」。只从本仓库的 Releases 下载。来源、文件或发布者有疑问时请停止安装，无需关闭系统安全功能。

## 2　点「启动远程控制」

先选择连接方式。程序只在你点击启动后建立连接。

| 方式 | 适用情况 | 需要注意 |
| --- | --- | --- |
| **临时连接** | 第一次尝试，手机使用系统相机和浏览器即可 | 启动后通过 Cloudflare Quick Tunnel 建立临时公网 HTTPS 地址。访问流量经过 Cloudflare，知道网址的人可以看到配对页。服务可能限流或中断，请勿用于敏感项目或长期无人值守。 |
| **Tailscale 私有连接** | 不想使用临时公网地址，或临时连接提示 429 | 先在电脑和手机上[安装 Tailscale](https://tailscale.com/download) 并加入同一私有网络，保持在线。电脑版使用默认安装路径。选中此项后程序自动调用 Serve。首次使用若提示授权，点「打开授权页面」并确认自己的网络。只需开启 Serve 和 HTTPS，请勿开启 Funnel。 |

Tailscale 使用 HTTPS 时，设备域名会进入公开证书日志。可在开启前检查电脑名中是否含有个人信息。详见 [Tailscale 的 HTTPS 说明](https://tailscale.com/docs/how-to/set-up-https-certificates) 和 [Cloudflare 临时连接说明](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/)。

<p>
  <img src="screenshots/windows-start.png" width="340" alt="电脑启动界面，点下方的启动远程控制">
  <img src="screenshots/windows-scan.png" width="340" alt="电脑上的扫码界面示意，图中二维码仅用于演示">
</p>

**请扫自己电脑窗口里实时生成的二维码。上图是演示，不能用它连接。** 如果点启动后没有出现二维码，请看文末排查表。

## 3　手机扫码，电脑确认

1. 打开手机系统相机，扫描电脑窗口中的二维码。点出现的链接，用 Safari 或 Chrome 等系统浏览器打开，保留这个页面。
2. 手机和电脑上会显示 **6 位数字**，不用手动输入。逐位核对，只有当两边完全一样，且确实是你刚才扫码时，才在电脑上点 **允许连接**。
3. 手机会自动进入会话列表。若显示数字不一致，或你没有扫码却出现了申请，立即点 **拒绝**。不要转发二维码、网址或包含它们的截图。

<p>
  <img src="screenshots/phone-confirm.png" width="255" alt="手机配对页面，展示六位核对数字">
  <img src="screenshots/phone-chat.png" width="255" alt="用手机发送测试消息并收到回复">
</p>

二维码在两分钟内有效，未扫码时会自动更新。扫码后有两分钟时间确认。同一时间只连接一台手机，授权最长八小时。每次重新启动服务都需要重新扫码。授权期间，手机可查看会话和可访问的项目内容，并可让本机 Codex 执行任务。只连接自己信任的设备。

## 4　发第一条消息

在手机上打开刚才的测试会话，试着发送下面这句话。

> 请只回复「手机连接成功」，不要修改任何文件或执行命令。

如果不能直接发送，先选一条未归档的「工作会话」，按自己的需要操作。

- **在电脑打开此会话**　尝试继续原对话。部分桌面版本无法直接控制原对话。
- **从记录创建分支**　沿用已保存的上下文，创建一条独立对话。
- **在此目录新建**　在同一个项目中开启空白对话。第一次测试可选这个。

分支和新对话会访问同一个项目目录，避免同时修改同一个文件。实际模型和费用取决于电脑上的 Codex 配置。手机显示回复后，可以先在电脑旁关闭手机 Wi-Fi，再用移动数据测试一次。使用私有连接时，保持手机上的 Tailscale 在线。

## 5　停止或卸载

- 电脑需要保持开机、联网、未休眠，并保留「Codex 远程」窗口。用完后，先等任务结束，或在支持的会话里点「停止任务」并确认。再到电脑上点「停止连接」或关闭窗口。仅关闭手机网页不会撤销授权。
- 断开后旧网页不能继续请求数据，但之前已经显示的内容仍可能留在手机上。需要更换手机时，先停止再启动。
- 关闭程序后，到 Windows「设置 → 应用 → 已安装的应用」中找到「Codex 远程」并卸载。卸载保留 Codex、项目文件和本地状态。

## 没有连上怎么办？

| 窗口或手机提示 | 怎么处理 |
| --- | --- |
| 找不到桌面版 Codex 或历史库 | 确认电脑上能打开 Codex 桌面版，且已经完成过一次对话。检查是否用同一个 Windows 用户运行。 |
| 临时连接限流（429）或一直连接失败 | 这是外部服务或网络限制。稍后再试，或切换到 Tailscale 私有连接。无需重装 Codex。 |
| 没有检测到 Tailscale | 如要使用私有连接，在电脑上用默认路径安装 Tailscale，手机也安装并登录。否则选择临时连接。 |
| 手机相机扫出网址但网页打不开 | 检查电脑是否仍在线、二维码有没有更新。私有模式下请检查两端的 Tailscale。出现证书警告时停止连接。 |
| 提示二维码已使用或已过期 | 保留一个浏览器页面。在电脑上点「刷新二维码」，再扫新码。确认窗口已超时则重新启动连接。 |
| 手机能看记录，不能发送 | 选择「在此目录新建」或「从记录创建分支」。已归档会话只能查看。 |

帮助他人排错时也请遮住二维码、完整网址、确认码、私有对话和项目路径。

## 开发者构建

在 Windows x64 上使用官方 Node.js 24.19.0 x64、Windows PowerShell、.NET Framework 编译器和 Git。构建脚本验证 Node、cloudflared 和 NSIS 的固定文件摘要。生成安装包时会下载缺少的组件。

```powershell
npm.cmd --prefix windows-deployment ci --ignore-scripts
npm.cmd --prefix windows-deployment test
npm.cmd --prefix windows-deployment run preview
npm.cmd --prefix windows-deployment run build
```

生成的安装程序和校验值位于 `windows-deployment/dist/`。需要本地浏览器集成测试时，在运行 preview 后执行 `node --test windows-deployment/desktop/browser-check.cjs`。测试使用 Chrome、OpenSSL 和一次性本机证书，可通过环境变量 `CHROME`、`OPENSSL` 指定程序路径。

原有 [Windows 手动部署](windows.md)、[Linux 部署](linux.md) 与 [鸿蒙客户端源码](phone.md) 仍可使用。扫码版使用自己的临时授权，不复用手动部署的 HAPI 登录信息。
