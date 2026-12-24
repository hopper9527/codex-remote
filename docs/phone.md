# HarmonyOS：构建、签名和添加电脑

只使用网页时无需安装 App。原生工程面向 HarmonyOS，兼容设置为 API 12；它不能作为 Android APK 安装。先完成 [Linux 与 HTTPS 入口](linux.md) 或 [Windows 与 HTTPS 入口](windows.md)，并确认浏览器可登录。Windows 独立会话的分支和新建按钮在网页端使用。

## 构建与签名

1. 在开发电脑安装华为官方 DevEco Studio，打开 `harmony-app/` 并同步 SDK。在自己的华为开发账号中配置应用、调试证书和已登记的目标设备。示例包名为 `com.local.codexremote`；若账号下需要新的包名，将 `AppScope/app.json5` 的 `bundleName` 改为注册值。选择 DevEco Studio 的项目签名配置和自己的 Profile；用 Studio 的 Run 安装到已授权调试的手机。不同签名不能直接覆盖旧安装，使用独立包名可避免影响旧数据。
2. 也可以在 Linux 使用官方 Command Line Tools 构建未签名 HAP。已知工具组合是 CLT `6.1.1.418`、JDK 21。将下面两个路径替换成自己的安装目录：

   ```bash
   cd harmony-app
   export HARMONY_TOOLS_ROOT=/opt/harmony/command-line-tools
   export HARMONY_JAVA_HOME=/opt/jdk-21
   bash scripts/build-hap.sh
   ```

   结果在 `entry/build/default/outputs/default/`；`entry-default-unsigned.hap` 不能直接安装到商用手机。命令行不要求复制任何同事的签名材料。
3. 使用命令行签名且保留示例包名时：`bash scripts/prepare-debug-signing.sh` 只生成本机密钥和 CSR；用自己的华为账号提交 CSR，取得对应的调试证书链及设备 Profile。按 `scripts/sign-debug-hap.py --help`（通过 `python3` 调用）提供 Profile；脚本默认从 `~/.local/share/hapi-phone/harmony-signing/com.local.codexremote/debug/` 读取 `codex-remote-debug.cer`、准备脚本生成的密钥库与密码，以及只含自己设备标识的 `phone-udid` 文件。可显式设置 `HARMONY_SIGNING_DIR`。更换包名时优先使用 Studio 签名方案；命令行签名脚本会核对示例包名。不要提交密钥库、密码、证书或 Profile 到源码目录。

## 首次绑定与使用

1. 打开「Codex 远程」，在「我的电脑」点加号，为自己的电脑起一个名字。
2. 填与网页登录相同的 HTTPS 地址和该电脑的连接密钥。首次走公网或私有网络的域名入口时，局域网直连 IP 留空。
3. 点「验证连接并保存」，选择该电脑，打开一条自己的历史会话。读取成功后，再用专门的测试会话验证发送与回复。
4. 日常使用时，输入区的加号可打开模型设置；会话顶部的电脑名可查看已验证线路。断连时优先点重试，保留草稿；只有同一电脑、同一账号并已验证的备用地址才能作为同一条会话的切换线路。

手机提示证书、地址或鉴权错误时，按 [Linux 排错表](linux.md) 分层检查。不要使用别人的连接密钥，或为通过验证而关闭证书检查。
