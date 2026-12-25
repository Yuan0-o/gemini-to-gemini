# GTG Android 客户端（`GTG-*-android-client.apk`）

轻量级原生 Android 网页套壳客户端（纯 Android SDK，零第三方膨胀依赖，支持 Android 7.0 – Android 15）。受限于移动系统无 root 与沙箱限制，手机端不包含本地工作目录或终端执行能力，专注提供流畅的 Gemini 风格移动端交互体验。

## 核心特性

- **系统分享 &「用 GTG 打开」直连**：完整注册 `ACTION_SEND`、`ACTION_SEND_MULTIPLE` 与 `ACTION_VIEW`，支持在微信、相册、文件管理、浏览器等应用中直接分享图片、PDF、音频、文档或纯文本到 GTG 对话输入框。
- **自定义自托管服务器地址**：首次打开填写自托管地址（公网域名或内网 IP）并持久化保存；长按桌面 `GTG` 图标点击 **「切换服务器地址」** 可随时修改。
- **完整移动端能力**：登录 Cookie 持久化、原生多文件选择器、下载保存至系统下载目录、麦克风权限与硬件返回键适配。

## 下载与编译

- **直接下载**：前往 [GitHub Releases](https://github.com/mumuhaha487/gemini-to-gemini/releases) 下载最新 `GTG-<version>-android-client.apk`。
- **本地编译（JDK 17 + Android SDK 34 + Gradle 8.7）**：
  ```bash
  cd android
  gradle assembleRelease
  # 输出：android/app/build/outputs/apk/release/app-release.apk
  ```

> **签名说明**：默认使用调试签名，或通过环境变量 `ANDROID_KEYSTORE_PATH` / `ANDROID_KEYSTORE_PASS` / `ANDROID_KEY_ALIAS` / `ANDROID_KEY_PASS` 传入正式签名证书。切勿将 `.jks` / `.keystore` 私钥提交至代码仓库。
