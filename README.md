# 小野寺肘击网课

小野寺肘击网课是一个独立命名的 Android 学习工具，支持同步智慧职教的 SPOC、MOOC 与资源库课程，并提供课件任务、暂停/继续和实时日志能力。

## 当前构建信息

- 应用名称：`小野寺肘击网课`
- Android 包名：`cn.kosaki.elbowstudy`
- APK 文件名：`xiaoyetou-zhouji-wangke-debug.apk`
- 版本：`v0.5.0`

`codex/course-library-050` 分支的 GitHub CI 测试包使用 `cn.kosaki.elbowstudy.preview`，可与旧版并排安装。两个应用的账号、缓存和偏好分开保存，首次打开测试包需要登录。

## 使用方法

1. 安装 APK，使用自己的智慧职教账号登录并完成官方滑块验证。
2. 登录后直接查看已加入的课程。点「同步课程」重新获取列表。如果某个来源同步失败，会保留该来源上次读取的课程，并在「任务」中记录原因。
3. 点课程名称预览课件。音频会显示分秒或时分秒。平台未返回有效时长时显示「时长未知」。查看课件不会启动任务。
4. 点右侧圆圈选择课程，再点「开始任务」。在「任务」里查看处理进度、确认结果、暂停或停止。在「设置」里调整任务倍率，该值控制课件间的等待时间。

手机使用底部导航，宽屏使用侧栏。点月亮或太阳图标切换主题。插画位于 `web/assets/coast.png`，启动图标原图位于 `assets/summer-icon.png`。更新图标后依次运行 `npm run icons` 和 `npm run sync:web`。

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
