# Magpie Kimi Work 原生模型菜单插件

在 Kimi Work 的原生菜单里选择 Magpie 中对 Kimi 可见的模型和路由组。请求经过 Magpie 网关，沿用网关的路由、脱敏、Token 统计和费用记录。

这是面向 Windows x64 的独立开发预览。插件随包提供后台组件，从普通 Kimi 桌面版入口打开 Work 即可。

## 安装开发预览

1. 下载或克隆本仓库。若 Magpie 中已安装其他 Kimi 桌面插件，先停用它。
2. 把本仓库的 `packages/kimi-desktop` 目录的绝对路径交给 `magpie plugin add`。
3. 在 Magpie 的「Agents → Kimi」接入并设置可见模型。打开 Kimi Work，检查原生模型菜单。在 Magpie 的「Kimi Work 模型」插件页可以查看同步状态，并按需完成首次 Windows 授权。

```powershell
magpie plugin add (Resolve-Path .\packages\kimi-desktop).Path
```

直接停用插件后，部分安装可能仍在 Kimi Work 菜单保留同步过的模型。停用前可以先在插件页切换到「Magpie 固定主模型」，等页面确认目录释放。更多细节见[兼容性与已知限制](packages/kimi-desktop/COMPATIBILITY.md)。

## 上游来源与许可证

- **Magpie 社区 Kimi 插件**提供 `kimi-desktop` Agent、设置页和请求适配器。本项目以 `bfb0195` 为基线，保留 Magpie 社区贡献者的版权声明与 MIT 许可证。 [上游源码](https://github.com/magpie-community/plugins/tree/bfb019580a6920e3f50856c620a5d69c0ef7407a/packages/kimi-desktop) · [许可证](LICENSE)
- **KimiWork +** 由 `wssz527` 开发，提供 Windows x64 原生目录同步所用的后台。插件随包分发 `v1.1.17`（源码提交 `cfb3c6f`）发布版中的原始 `gateway-daemon.exe`，并附带 MIT 许可证和第三方声明。 [上游发布版](https://github.com/wssz527/kimiwork-plus/releases/tag/v1.1.17) · [组件来源、校验值和声明](packages/kimi-desktop/vendor/kimiwork-plus/README.md)

[插件技术说明](packages/kimi-desktop/README.md)
