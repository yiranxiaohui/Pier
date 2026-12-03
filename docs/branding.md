# Pier 图标

标志的矢量源文件为 `assets/brand/Pier-logo.svg`，`assets/brand/Pier-logo-1024.png` 是它的 1024px 透明底导出。标志由深色的 P、左下方的金色笔画和 P 内部的金色 `</>` 代码标记组成。

![Pier 图标、平台裁切与小尺寸预览](branding-preview.png)

所有应用图标都把标志放在白底上，标志宽度占图标宽度的 70%，与微信、Chrome 等应用图标中图形的比例一致，深浅色壁纸上都能看清。

- **Windows 与 Linux**：白色圆角底板铺满整张画布，圆角半径为边长的 22%，与其他 Windows 应用图标一样大。源图为 `apps/desktop/src-tauri/app-icon.png`，由 Tauri CLI 生成 `icon.ico` 与各尺寸 PNG。
- **macOS**：按 Apple 1024px 画布上的 824px 网格做成连续圆角底板（`icon.icns`），与其他 Mac 应用在程序坞中一样大。
- **iOS**：满版白底图（`apps/mobile/assets/icon.png`），不带透明通道，圆角由系统裁切。
- **Android 自适应图标**：白色背景，前景标志在保证所有像素都落在中央 66/108 圆形安全区域内的前提下尽量放大，适配圆形、圆角矩形等系统蒙版；主题图标是同样大小的白色单色标志。
- **手机启动页**：与 iOS 图标相同的白底图，做成连续圆角版本。

浏览器 favicon、`apps/desktop/public/logo.svg` 与应用内的 `Logo` 组件仍使用之前的标志 `assets/brand/pier.svg`。

修改标志后，先把 `Pier-logo.svg` 重新导出为 1024px 透明底的 `Pier-logo-1024.png`，再在仓库根目录重新生成全部应用图标（Python 依赖 Pillow，可通过 uv 临时提供；脚本会调用 `bun run tauri icon`）：

```bash
uv run --with pillow python apps/desktop/scripts/make-app-icon.py
```

需要重新生成 favicon 时加上 `--web`，这一步从 `pier.svg` 渲染，另外依赖 CairoSVG，系统需安装 Cairo 运行库：

```bash
uv run --with pillow --with cairosvg python apps/desktop/scripts/make-app-icon.py --web
```

Tauri CLI 生成的 `icons/android` 与 `icons/ios` 会被脚本删除，手机端由 Expo 使用 `apps/mobile/assets` 中的图片。修改完成后检查 16px / 32px 的可读性、浅深背景，以及 Android 圆形与圆角方形裁切。
