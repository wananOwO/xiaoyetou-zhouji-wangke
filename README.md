# 小野寺肘击网课

小野寺肘击网课是一个独立命名的 Android 学习工具，支持同步智慧职教的 SPOC、MOOC 与资源库课程，并提供课件任务、暂停/继续和实时日志能力。

## 当前构建信息

- 应用名称：`小野寺肘击网课`
- Android 包名：`cn.kosaki.elbowstudy`
- APK 文件名：`xiaoyetou-zhouji-wangke-debug.apk`
- 版本：`v0.4.1`

## 使用方法

1. 安装 APK，使用自己的智慧职教账号登录并完成官方滑块验证。
2. 在「我的课程」中同步课程，选择需要处理的课程。
3. 启动任务，在日志中查看课件处理状态；运行中的任务支持暂停和继续。

界面采用响应式玻璃层级、背景视差和白天/夜间双主题。背景素材位于 `web/assets/kosaki-bg.jpg`。
应用图标直接从该背景图裁切人物头像，PNG 源图位于 `assets/kosaki-icon.png`。

## 从源码构建

需要 Node.js 20+、JDK 17+ 和 Android SDK，并设置 `ANDROID_HOME` 或 `ANDROID_SDK_ROOT`。

```bash
npm install
npm test
npm run apk
```

构建完成后，APK 位于 `dist/xiaoyetou-zhouji-wangke-debug.apk`。发布包可使用：

```bash
npm run apk -- --release
```

## 开源声明

本仓库保留原项目的 MIT 许可证与开源声明，详见 [`LICENSE`](LICENSE)。本项目由原 ZJY 助手代码库独立派生，使用独立仓库、应用名、Android 包名、图标和视觉设计；原项目的版权声明与许可证条款继续适用。

请遵守学校和平台的使用规则，并仅使用你有权访问的账号和课程。
