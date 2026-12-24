# 来源与第三方许可说明

## HAPI

- 上游项目：HAPI，<https://github.com/tiann/hapi>。
- 本包未附完整上游仓库；获取方式：[上游源码获取](../上游源码获取.md)。
- 固定标签：`v0.30.7`。
- 固定提交：`0239edf38e2da653d662f31039e24ccea04c7837`。
- 固定源码链接：<https://github.com/tiann/hapi/tree/0239edf38e2da653d662f31039e24ccea04c7837>。
- 许可标识：`AGPL-3.0-only`，由该提交的 `cli/package.json` 明确声明；上游根目录和 `cli` 目录均提供 GNU Affero General Public License 第 3 版全文。
- 本目录 [LICENSE](./LICENSE) 原样复制自该提交的上游根目录 `LICENSE`，不改写许可条款。

上游 README 将 HAPI 名称解释为 Happy 的中文音译“哈皮”，并致谢 [Happy](https://github.com/slopus/happy)。本交付保留这项来源致谢，不替代上游各文件原有的版权和许可声明。

本目录为 ArkTS / ArkUI 鸿蒙原生客户端扩展，使用 HAPI 鉴权以及本交接包独立 `desktop-bridge` 的 REST 接口。上游官方原生客户端在此固定版本中为 iOS / Android；此项目不应被标记为 HAPI 或 OpenAI 的官方鸿蒙发行版。上游支持多 Hub 或多 Runner，不代表该鸿蒙扩展已完成相同功能范围或多机实测。

按 AGPL-3.0-only 提供本目录扩展源码。分发源代码或二进制时，保留相关版权、许可和源码获取信息；运行供用户远程交互的修改版服务时，遵守 AGPL 第 13 节的对应源码提供要求。包含或修改其他上游文件时，继续保留那些文件及依赖的许可说明；本文件不是对全部上游依赖许可的替代清单。

## HarmonyOS 平台 API 与官方参考

本工程调用 ArkUI / ArkTS Stage、Ability Kit、ArkData、ArkTS、Asset Store Kit 和 Remote Communication Kit。HarmonyOS SDK、编译器、签名材料和系统实现不随本目录提供，适用华为及各平台组件自身的许可条款。

API 使用参考华为官方文档及 OpenHarmony 官方 API 12 对应分支：

- [华为 rcp 数据请求 API](https://developer.huawei.com/consumer/cn/doc/doccenter-references/api/remote-communication-rcp)
- [OpenHarmony Asset Store API 文档](https://github.com/openharmony/docs/blob/OpenHarmony-5.0-Release/en/application-dev/reference/apis-asset-store-kit/js-apis-asset.md)
- [OpenHarmony Asset Store Kit 声明](https://github.com/openharmony/interface_sdk-js/blob/OpenHarmony-5.0-Release/kits/@kit.AssetStoreKit.d.ts)

引用官方 API 名称和使用方式不表示平台厂商为本应用背书，也不表示本次已完成 SDK 编译、签名或实机认证。
