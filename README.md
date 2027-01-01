[English](README.en.md) · 简体中文

![JToneHarbor · 铃声台 — 把喜欢的那一句，做成你的铃声。](docs/assets/banner.svg)

# JToneHarbor · 铃声台

Windows x64 上的离线铃声编辑器。拖进一首歌或一段视频，选出喜欢的几秒，听过实际编码的效果再导出。免费、免安装、无广告，不需要账号。

**1.0.0-beta.1** · 中文界面 · [制作铃声](#制作铃声) · [视频取音](#视频取音) · [从源码构建](#从源码构建)

## 开始使用

拿到 `JToneHarbor-1.0.0-beta.1-win64.zip` 后，**完整解压**，双击 `JToneHarbor.exe`。请把 `resources` 文件夹留在程序旁边，里面有读取和导出音频所需的工具。系统需已安装 Microsoft Edge WebView2 运行时。

## 制作铃声

1. **找一句。** 拖入音频，或按 `Ctrl+O` 选择文件。点击波形下方的副歌候选即可试听；没找到喜欢的段落，可以点「换一组」，也可以直接拖动选区两端。再次点击当前候选，会停止播放、回到开头并恢复全曲选区。
2. **听首尾。** 用「听头」「听尾」检查第一个字和尾音。如果切得太紧，点「自然切点」寻找附近的停顿。选段未超出格式时长时，改动过的一端可以对听原、新切点；不喜欢就按 `Ctrl+Z` 撤销。
3. **听成品。** 在右侧选择格式，按需设置音量、淡入和淡出。波形下方播放的是原声，「试听成品」听到的是按当前设置生成的声音。确认保存位置，再点「导出」。

![铃声编辑器：选区从 00:44 到 01:34，iPhone 铃声的导出终点标在 01:24，右侧十秒显示斜线。](docs/assets/ringtone.png)

**选了 50 秒，为什么只导出 40 秒？** 图中选区是 `00:44–01:34`，iPhone 铃声只取前 40 秒，到 `01:24` 为止。斜线部分不会导出，但仍在选区里。切回 MP3，就能导出原先选好的 50 秒，不必重新拖动。

| 铃声格式 | 本软件的输出规则 |
| --- | --- |
| MP3、M4A、OGG、WAV | 导出完整选段 |
| M4R（iPhone 铃声） | 最多取前 40 秒 |
| AMR（功能机） | 最多取前 30 秒，8 kHz 单声道 |

原声播放时，按 `空格` 播放或暂停，按 `I` 标起点、`O` 标终点。需要精调时，按住 `Ctrl` 滚动鼠标滚轮缩放波形。

副歌候选是建议，不保证每首歌都能找到。与音频同目录的同名 `.lrc` 可辅助分析，不需要歌词也能剪辑。当前版本不支持点击歌词逐句裁剪。

## 视频取音

拖入视频，在顶部选择「视频取音」。有多条音轨时，先选要保留的那一条。

- **保留整轨：** AAC、MP3 或 Opus 音轨可以选「原音轨」，分别提取为 M4A、MP3 或 OGG，不重新编码。
- **只取一段：** 拖动选区，选择 MP3、M4A、OGG 或 WAV 转码导出。要使用铃声预设，切换到「制作铃声」。

![视频取音：选择第二条 MP3 音轨，保留完整的 16.4 秒，不重新编码。](docs/assets/video.png)

「试听成品」限 15 分钟，超过时仍可播放原声或直接导出。以上两张图片来自 5.5.4 桌面回归测试，使用测试媒体，未附带音视频。

## 从源码构建

普通用户无需编译。开发者请先看 [NOTICE](NOTICE) 和 [Windows 构建流程](.github/workflows/windows-candidate.yml)。前端使用 React、TypeScript 和 Vite，桌面端使用 Tauri 2 和 Rust。

1. 按流程的 `audio` 步骤运行 [`scripts/build-audio.sh`](scripts/build-audio.sh) 并生成两个测试视频；将 `out/audio` 下的 `resources`、`fixture.mp4` 和 `dual.mkv` 放到 Windows 源码目录的对应位置。
2. 准备 Node.js 22.23.4、npm、稳定版 Rust MSVC、Visual Studio C++ 生成工具、Windows SDK 和 WebView2。参照流程的 `windows` 步骤配置 `JTONEHARBOR_FFMPEG_DIR`、`JTONEHARBOR_TEST_VIDEO` 和 `JTONEHARBOR_TEST_DUAL`。
3. 在干净的源码根目录依次运行以下命令，任一步失败先停止。最后一步写入 `out/JToneHarbor-1.0.0-beta.1/`，不会覆盖已有目录。

```sh
node scripts/check-audio.mjs
npm ci
npm test
npm run build
node scripts/build-desktop.mjs
node scripts/stage-candidate.mjs
```

## 许可

© 2027 CJForge 和贡献者。原创程序代码采用 [GPL-3.0-only](LICENSE)。第三方组件保留各自许可；再分发前请阅读 [NOTICE](NOTICE)，并提供对应的程序与音频工具源码。仅处理你有权使用的媒体，软件许可不授予歌曲、歌词或视频的使用权。
