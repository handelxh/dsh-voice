# dsh-voice

DeepSeek Harness 插件：**语音输入 + 语音播报**。

- 🎙 **语音输入**：点一下麦克风开始录音，再点一下结束；录音在本机用 Whisper 转写成中文，插入当前输入框（可撤销）。
- 🔊 **语音播报**：每条助手回复尾部有一个小喇叭，点击用系统中文语音（Microsoft Huihui）朗读；可在设置里开启「新回复自动朗读」。

全程离线：录音只在 `127.0.0.1` 上交给本机 Host，不经过任何云端服务。

## 安装

```bash
dsh plugin add @handelxh/dsh-voice
```

安装后刷新页面。

### 本机依赖（一次性）

转写使用 [faster-whisper](https://github.com/SYSTRAN/faster-whisper)，需要：

```powershell
python -m pip install faster-whisper
```

第一次转写会自动下载 `small` 模型（约 460MB）到 `~/.dsh/storages/dsh-voice/models`，之后完全离线。也可以在**设置 → 插件 → 语音输入与播报 → 准备模型**里提前下载。

- Python 3.10+（本机默认找 `C:\Python313\python.exe`，可用环境变量 `DSH_VOICE_PYTHON` 指定）；
- 首次录音时 Windows 会询问麦克风权限，允许即可。

## 使用

| 位置 | 操作 |
|---|---|
| 输入框右侧 🎙 | 点一下开始录音（按钮变红并计时），再点一下结束并转写 |
| 每条回复的喇叭 | 朗读该回复；再点停止 |
| 设置 → 插件 → 语音输入与播报 | 自动朗读、语速、试听、模型准备、服务状态 |

## 实现说明

- **录音**：浏览器 `getUserMedia` + WebAudio 采集，页内编码为 16 kHz 单声道 16-bit WAV；
- **转写**：Host 把 WAV 写到临时目录，交给常驻的 faster-whisper 工作进程（模型只加载一次，8 秒语音约 2 秒出结果）；
- **插入**：通过会话作用域的 `inputActions.insertText()` 写入草稿，保留撤销历史；
- **朗读**：Host 常驻一个 PowerShell `System.Speech` 工作进程，选中系统中文语音后按需朗读；停止即 `SpeakAsyncCancelAll`；
- **隐私**：音频、转写、朗读都在本机完成；路由走本机回环并做连接鉴权。

## 已知限制

- 仅 Windows（系统中文语音与 PowerShell 依赖）；
- 转写语言固定中文（`zh`），可在 Host 环境变量 `DSH_VOICE_LANGUAGE` 调整；
- 首次使用需要下载模型；离线环境需手动放置模型目录；
- 朗读时长在页面上按字数估算，停止按钮始终可用。

## License

MIT
