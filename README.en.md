English · [简体中文](README.md)

![JToneHarbor · 铃声台 — Turn your favorite line into a ringtone.](docs/assets/banner.svg)

# JToneHarbor · 铃声台

An offline ringtone editor for Windows x64. Drop in a song or video, pick a phrase, and listen to the encoded result before you save it. Free and portable, with no ads or account required.

**1.0.0-beta.1** · The app is in Simplified Chinese. This guide includes the labels you’ll see on screen.

## Get started

If you have `JToneHarbor-1.0.0-beta.1-win64.zip`, **extract the entire archive** and run `JToneHarbor.exe`. Keep the `resources` folder beside the executable. It contains the tools that read and export audio. The Microsoft Edge WebView2 Runtime must be installed on the system.

## Make a ringtone

1. **Find a phrase.** Drop in an audio file or press `Ctrl+O`. Click a chorus suggestion below the waveform to hear it. Try another group (**换一组**) or drag the selection handles yourself. Click the active suggestion again to stop, rewind and select the full track.
2. **Check the cut.** Listen to the beginning (**听头**) and end (**听尾**). If a syllable sounds clipped, try **自然切点** to look for a nearby pause. When the selection fits the output limit, you can compare the original and adjusted audio at each edge that changed. Press `Ctrl+Z` to undo.
3. **Preview the result.** Choose a format on the right and adjust volume and fades as needed. The play button under the waveform plays the source. **试听成品** plays a preview generated with your output settings. Check the save location and click **导出** to export.

![The selection runs from 00:44 to 01:34. The iPhone preset ends at 01:24, leaving ten seconds hatched.](docs/assets/ringtone.png)

**Why does a 50-second selection produce a 40-second file?** The selection above runs from `00:44` to `01:34`. The iPhone preset stops at `01:24`. The hatched ten seconds stay selected but are left out of the file. Switch back to MP3 to export all 50 seconds without moving either handle.

| Ringtone preset | What the editor exports |
| --- | --- |
| MP3, M4A, OGG, WAV | The full selection |
| M4R (iPhone) | Up to the first 40 seconds |
| AMR (feature phones) | Up to the first 30 seconds, 8 kHz mono |

For source playback, press `Space` to play or pause. Mark the start with `I` and the end with `O`. Hold `Ctrl` and scroll to zoom in or out on the waveform.

Chorus suggestions are estimates and may not be available for every track. A matching `.lrc` file next to the audio can help the analysis. Lyrics are optional; this version does not support selecting lines of lyrics to cut audio.

## Extract audio from video

Drop in a video and select **视频取音**. If the video has multiple audio tracks, choose one at the top of the window.

- **Keep the full track:** choose **原音轨** to copy AAC to M4A, MP3 to MP3, or Opus to OGG without re-encoding.
- **Keep a clip:** drag the handles and export the selection as MP3, M4A, OGG or WAV. Switch to **制作铃声** for ringtone presets.

![Video audio extraction: the second track is selected for a full 16.4-second MP3 stream copy.](docs/assets/video.png)

The output preview is limited to 15 minutes. For longer clips you can still play the source or export directly. Both screenshots come from the 5.5.4 desktop regression tests using test media. No audio or video files are included here.

## Build from source

You don’t need to compile the portable package. For development, see [NOTICE](NOTICE) and the [Windows build workflow](.github/workflows/windows-candidate.yml). The frontend uses React, TypeScript and Vite. The desktop application uses Tauri 2 and Rust.

1. Follow the `audio` job to run [`scripts/build-audio.sh`](scripts/build-audio.sh) and generate both video fixtures. Put `resources`, `fixture.mp4` and `dual.mkv` under `out/audio` in the Windows source tree.
2. Install Node.js 22.23.4, npm, stable Rust MSVC, Visual Studio C++ Build Tools, the Windows SDK and WebView2. Set `JTONEHARBOR_FFMPEG_DIR`, `JTONEHARBOR_TEST_VIDEO` and `JTONEHARBOR_TEST_DUAL` as shown in the `windows` job.
3. Run these commands in order from a clean source root. Stop on the first error. The final step creates `out/JToneHarbor-1.0.0-beta.1/` and will not overwrite an existing directory.

```sh
node scripts/check-audio.mjs
npm ci
npm test
npm run build
node scripts/build-desktop.mjs
node scripts/stage-candidate.mjs
```

## License

© 2027 CJForge and contributors. Original program code is licensed under [GPL-3.0-only](LICENSE). Third-party components retain their own licenses. Before redistributing binaries, read [NOTICE](NOTICE) and provide the corresponding application and audio tool sources. Only use media you have the right to process. The software license grants no rights to songs, lyrics or videos.
