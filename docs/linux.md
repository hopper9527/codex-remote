# 在自己的 Linux 电脑上运行

手机或浏览器只访问一个可信 HTTPS 地址。它转发到 `127.0.0.1:3016`；代理把 `/desktop/` 和桌面 API 送到桌面桥 `3018`，其余请求交给 HAPI Hub `3017`。三个进程都只监听回环。每位同事在自己的电脑上完成下面的步骤；获得同一台电脑的有效密钥，意味着可能控制该用户的会话，这套配置不用于同机多租户隔离。

## 1. 准备依赖和地址

在目标 Linux 上使用平时运行 Codex 桌面的**同一普通用户**；先打开桌面，确认能看到自己的一个测试会话。准备 systemd 用户服务、Node.js 24、Python 3、Bash。若用 npm 安装固定版 Hub：

```bash
npm install --global @twsxtd/hapi@0.30.7
node --version
command -v node hapi
```

使用该用户可写的 npm 安装目录。若使用自己的 `CODEX_HOME`，后续通过 `systemctl --user edit hapi-phone-desktop.service` 在 `[Service]` 增加 `Environment=CODEX_HOME=/实际路径`。默认读取 `~/.codex`。部分操作需桌面随附的 `/usr/lib/chatgpt/resources/codex`；安装位置不同可通过同一 drop-in 设置 `HAPI_DESKTOP_CODEX_BIN` 为桌面随附二进制的绝对路径。

为这台电脑准备一个手机可达、系统信任证书的 HTTPS 入口，可用团队的反向代理或自己的私有网络。以已有 Caddy 配置为例，站点内容是 `reverse_proxy 127.0.0.1:3016`；站点名填自己的域名。保留原请求的 Host、Origin，支持流式响应和 WebSocket。默认不暴露三个回环端口。以下两处 `remote.example.org` **都只是示例**，请替换成同一个实际域名（需要时带端口，不带路径和末尾 `/`）。

## 2. 准备并启动三个服务

在源码包根目录执行。准备脚本安装运行文件和用户级 service，不启动服务，不覆盖已有默认部署目录。如报告已有配置，请先查明其用途，不要为绕过提示而删除目录。

```bash
bash scripts/prepare-linux.sh 'https://remote.example.org'
systemctl --user daemon-reload
systemctl --user enable --now hapi-phone-hub.service hapi-phone-desktop.service hapi-phone-proxy.service
systemctl --user is-active hapi-phone-{hub,desktop,proxy}.service
curl -fsS http://127.0.0.1:3016/health
curl -fsS http://127.0.0.1:3018/health
```

前三个服务均应为 `active`；两个健康检查分别返回含 `status: "ok"` 和 `ok: true` 的 JSON。部署目录为 `~/.local/share/hapi-phone`；HTTPS 地址写在 `~/.config/hapi-phone/public-origin.env`。重新配置地址可以运行 `python3 linux-deployment/publish-phone-origin.py 'https://新的域名'`，核对入口后重启这三个服务并在手机更新地址。

## 3. 登录并核对自己的会话

先打开 `https://remote.example.org/` 登录 HAPI，再在**同一个浏览器、同一个域名和端口**打开 `/desktop/`。使用这台电脑自己的 HAPI 连接密钥；默认 Hub 配置下密钥在本机 `~/.hapi/settings.json` 的 `cliApiToken` 字段，可用本地编辑器查看。不要把该文件、登录链接或二维码随包转发，也无需提供 Linux 登录密码。

在列表中找一条自己的测试会话，打开并核对历史。如果还要验证远程控制，先在桌面单独新建测试会话，在手机向该会话发一条可识别的普通消息，回到桌面核对回复；不要用进行中的重要会话做停止或队列测试。

| 现象 | 先检查 |
| --- | --- |
| 浏览器连不上 | 在目标电脑检查两个回环健康端点，再用手机打开 HTTPS `/health`。仅电脑本机成功不能证明手机网络可达。 |
| 页面能开但未登录 | 先在 HAPI 首页登录，确认域名、端口和已配置的 origin 一致。无令牌访问 `/desktop/api/threads` 应为 401。 |
| 历史能看，发送不可用 | 核对桌面已启动、原会话未归档、桥与桌面同用户及 `CODEX_HOME` 一致。模型或新建功能失败时还应核对桌面二进制的位置与版本。 |
| 手机偶发超时 | 用下列检查区分 TLS/网络和鉴权问题；回到 App 点重试。对发送结果不明确的消息，先查原会话和队列，避免重复发送。 |

```bash
python3 linux-deployment/check-phone-connection.py --samples 1
python3 linux-deployment/check-phone-connection.py --authenticated --samples 1
```

第二条会使用本机默认 Hub 密钥登录并只读检查列表。默认不需要局域网备用入口。团队若已有可用证书及私有网，可单独配置 `lan-https-proxy.cjs`：指定 `HAPI_LAN_BIND_INTERFACE`（或 `HAPI_LAN_BIND_ADDRESS`）、`HAPI_LAN_PUBLIC_HOST`、`HAPI_LAN_CERTIFICATE`、`HAPI_LAN_PRIVATE_KEY`，证书/密钥为绝对路径。手机继续填写证书对应的 HTTPS 域名，另填局域网直连 IPv4。续期工具仅供已有 Tailscale 身份和匹配证书的环境使用；首次部署不会申请或续签证书。
