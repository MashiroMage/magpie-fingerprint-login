# Magpie Fingerprint Login

[English](./README.md) | 简体中文

**为 Magpie 提供隔离的独立浏览器登录与账号级代理自动绑定，桌面端与 Linux 服务端均适用。**

在 [Magpie](https://github.com/magpie-ai/magpie) 中管理多个 OAuth 账号时，常会遇到浏览器环境串号、远程节点无图形界面、登录完成后还需手动配置账号代理等问题。

`magpie-fingerprint-login` 将整个登录流程收口到单个 Magpie 页面：按需拉起一次性有头 Chromium 会话（桌面端直接运行，无图形界面的 Linux 自动通过临时 `Xvfb` 虚拟显示启动），直接在面板内完成实时画面与键鼠交互；登录成功后自动将所选出口写回 Magpie 账号代理配置，会话结束即清理全部临时目录与进程。

## 核心特性

- **隔离的有头浏览器会话**：桌面端与 Linux 服务器均适用（无显示环境时自动创建临时 `Xvfb` 虚拟桌面）。支持在面板内直接点击、滚轮、键盘输入、粘贴与全屏放大，结束后自动销毁临时配置与进程。
- **本机链接模式**：无需托管浏览器时，可切换至「仅生成链接」模式，仅输出登录链接与设备验证码，在本机浏览器完成认证后提交回调地址即可。
- **登录与运行期出口一致**：支持 `HTTP` / `HTTPS` / `SOCKS5`（带鉴权的 `SOCKS5` 自动经本地回环隧道透明转发）。测速时自动识别出口地区与时区以对齐浏览器环境；登录成功后自动同步写入 Magpie `providers.json` 的 `accountProxies`。
- **运行环境自检**：在「环境」页直观查看 Chromium、`Xvfb` 与中文字体状态，Debian/Ubuntu 支持一键补装缺失依赖。

## 安装

在 Magpie **插件** 页面搜索 `Fingerprint Login` 直接安装，或使用命令：

```sh
magpie plugin add github:MashiroMage/magpie-fingerprint-login
```

*（可选，无桌面环境的 Linux 节点）* 安装 Chromium、`Xvfb` 与中文字体（Debian / Ubuntu）：

```sh
apt-get update && apt-get install -y chromium xvfb fonts-wqy-microhei
```

安装完成后在 Magpie 导航栏打开「指纹登录」即可使用。

> **提示：** 若某供应商在 Magpie 中配置了非直连的全局默认代理，页面会主动提醒；如需让登录与换取 Token 严格跟随本插件所选出口，请在 Magpie 供应商设置中将默认代理设为直连。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `MAGPIE_FINGERPRINT_CHROMIUM` | 手动指定 Chromium / Chrome 可执行文件路径 |
| `MAGPIE_FINGERPRINT_LOGIN_DATA` | 自定义插件数据存储目录 |
| `MAGPIE_FINGERPRINT_NO_SANDBOX` | 设为 `1` 时在 Linux 上启用 `--no-sandbox`（root 下自动启用） |
| `MAGPIE_FINGERPRINT_FORCE_HEADLESS` | 设为 `1` 时跳过 `Xvfb` 强制使用无头模式 |
| `MAGPIE_CLI` | 手动指定 `magpie` 可执行文件路径 |

## License

MIT © 2026 MashiroMage
