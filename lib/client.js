/**
 * Client half for dsh-voice.
 *
 * - Microphone button in the composer: records 16 kHz mono WAV, posts it to the
 *   Host, inserts the transcript into the draft (one undo step).
 * - Speaker button on each finished assistant turn: reads the reply with the
 *   system Chinese voice (speechSynthesis). Optional auto-read for new replies.
 */

;(function () {
  const moduleId = (() => {
  try {
    const entries = globalThis.__DSH_BOOT__ && Array.isArray(globalThis.__DSH_BOOT__.entries)
      ? globalThis.__DSH_BOOT__.entries
      : []
    const entry = entries.find((item) => item && typeof item.url === 'string' && item.url.includes('dsh-voice'))
    if (entry !== undefined && typeof entry.id === 'string' && entry.id !== '') return entry.id
  } catch {
    // Fall through.
  }
  return '@handelxh/dsh-voice'
})()

  window.__ModuleLoader__.load({
    id: moduleId,
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const NS = 'dsh-voice'
    const VERSION = '0.1.0'
    const STORAGE_KEY = 'dsh.voice.v1'
    const TARGET_RATE = 16000
    const DEFAULTS = {
      autoRead: false,
      rate: 1,
      voiceURI: '',
      readReasoning: false,
    }

    // ---------------------------------------------------------------- settings

    function loadSettings() {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY)
        if (raw === null) return { ...DEFAULTS }
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return { ...DEFAULTS }
        return {
          autoRead: parsed.autoRead === true,
          rate: typeof parsed.rate === 'number' && parsed.rate >= 0.5 && parsed.rate <= 2 ? parsed.rate : DEFAULTS.rate,
          voiceURI: typeof parsed.voiceURI === 'string' ? parsed.voiceURI : '',
          readReasoning: parsed.readReasoning === true,
        }
      } catch {
        return { ...DEFAULTS }
      }
    }

    function saveSettings(next) {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      } catch {
        // Ignore quota errors.
      }
    }

    // --------------------------------------------------------------------- TTS

    // Speech goes through the Host: its persistent PowerShell worker speaks with
    // the installed system Chinese voice (Microsoft Huihui), which is far more
    // predictable inside Electron than browser voices.

    async function hostSpeak(text, rate) {
      if (typeof text !== 'string' || text.trim() === '') return { ok: false }
      try {
        const response = await window.fetch(`/plugins/${NS}/speak`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: text.trim(), rate: typeof rate === 'number' ? rate : 1 }),
        })
        const payload = await response.json().catch(() => ({}))
        if (!response.ok) return { ok: false, error: payload.error || `HTTP ${response.status}` }
        return { ok: true, voice: payload.voice }
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : String(error) }
      }
    }

    async function hostStopSpeak() {
      try {
        await window.fetch(`/plugins/${NS}/speak-stop`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      } catch {
        // ignore
      }
    }

    function estimateSpeechMs(text, rate) {
      const characters = typeof text === 'string' ? text.length : 0
      const perCharacter = 200 / Math.max(0.5, rate || 1)
      return Math.min(10 * 60 * 1000, Math.max(2000, Math.round(characters * perCharacter)))
    }
    // ------------------------------------------------------------- recording UI

    function encodeWav(samples, sampleRate) {
      const length = samples.length
      const buffer = new ArrayBuffer(44 + length * 2)
      const view = new DataView(buffer)
      const writeString = (offset, text) => {
        for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index))
      }
      writeString(0, 'RIFF')
      view.setUint32(4, 36 + length * 2, true)
      writeString(8, 'WAVE')
      writeString(12, 'fmt ')
      view.setUint32(16, 16, true)
      view.setUint16(20, 1, true)
      view.setUint16(22, 1, true)
      view.setUint32(24, sampleRate, true)
      view.setUint32(28, sampleRate * 2, true)
      view.setUint16(32, 2, true)
      view.setUint16(34, 16, true)
      writeString(36, 'data')
      view.setUint32(40, length * 2, true)
      let offset = 44
      for (let index = 0; index < length; index += 1) {
        const value = Math.max(-1, Math.min(1, samples[index]))
        view.setInt16(offset, value < 0 ? value * 0x8000 : value * 0x7fff, true)
        offset += 2
      }
      return new Uint8Array(buffer)
    }

    function downsample(samples, fromRate, toRate) {
      if (toRate >= fromRate) return samples
      const ratio = fromRate / toRate
      const result = new Float32Array(Math.floor(samples.length / ratio))
      for (let index = 0; index < result.length; index += 1) {
        const at = Math.floor(index * ratio)
        result[index] = samples[at]
      }
      return result
    }

    function toBase64(bytes) {
      let binary = ''
      const step = 0x8000
      for (let index = 0; index < bytes.length; index += step) {
        binary += String.fromCharCode.apply(null, bytes.subarray(index, index + step))
      }
      return window.btoa(binary)
    }

    function formatSeconds(ms) {
      const total = Math.max(0, Math.round(ms / 1000))
      const minutes = Math.floor(total / 60)
      const seconds = total % 60
      return minutes > 0 ? `${minutes}:${String(seconds).padStart(2, '0')}` : `0:${String(seconds).padStart(2, '0')}`
    }

    const MIC_STYLE = {
      base: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        height: 30,
        minWidth: 30,
        padding: '0 8px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-secondary, rgba(255,255,255,0.16))',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
        fontSize: 12,
        lineHeight: 1,
        whiteSpace: 'nowrap',
      },
      recording: {
        background: 'rgba(220, 60, 60, 0.18)',
        borderColor: 'rgba(220, 60, 60, 0.65)',
        color: '#ff8080',
      },
      busy: {
        opacity: 0.7,
        cursor: 'progress',
      },
    }

    function MicIcon(props) {
      const size = props.size || 15
      return h('svg', { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': true },
        h('path', { d: 'M8 2.2a2.2 2.2 0 0 1 2.2 2.2v3.2a2.2 2.2 0 0 1-4.4 0V4.4A2.2 2.2 0 0 1 8 2.2Z', fill: 'currentColor' }),
        h('path', { d: 'M3.8 7.4v.4a4.2 4.2 0 0 0 8.4 0v-.4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
        h('path', { d: 'M8 12v2', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
      )
    }

    function SpeakerIcon(props) {
      const size = props.size || 15
      return h('svg', { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': true },
        h('path', { d: 'M3 6.2h2.1L8.4 3.6v8.8L5.1 9.8H3a.8.8 0 0 1-.8-.8V7a.8.8 0 0 1 .8-.8Z', fill: 'currentColor' }),
        h('path', { d: 'M10.4 5.6a3.4 3.4 0 0 1 0 4.8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
        h('path', { d: 'M12.2 4a5.6 5.6 0 0 1 0 8', fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
      )
    }

    function MicButton(props) {
      const [phase, setPhase] = React.useState('idle')
      const [elapsed, setElapsed] = React.useState(0)
      const [message, setMessage] = React.useState('')
      const session = React.useRef({ stream: null, context: null, source: null, processor: null, chunks: [], startedAt: 0, timer: null })

      const cleanup = React.useCallback(() => {
        const state = session.current
        if (state.timer !== null) {
          window.clearInterval(state.timer)
          state.timer = null
        }
        try {
          if (state.processor !== null) state.processor.disconnect()
          if (state.source !== null) state.source.disconnect()
        } catch {
          // ignore
        }
        try {
          if (state.stream !== null) state.stream.getTracks().forEach((track) => track.stop())
        } catch {
          // ignore
        }
        try {
          if (state.context !== null) state.context.close()
        } catch {
          // ignore
        }
        session.current = { stream: null, context: null, source: null, processor: null, chunks: [], startedAt: 0, timer: null }
      }, [])

      React.useEffect(() => () => cleanup(), [cleanup])

      const insertText = React.useCallback((text) => {
        const actions = props.inputActions
        if (actions === undefined || actions === null) return false
        try {
          if (typeof actions.insertText === 'function' && typeof actions.captureInsertion === 'function') {
            return actions.insertText(text, actions.captureInsertion()) !== false
          }
          if (typeof actions.setDraft === 'function') {
            actions.setDraft(text)
            return true
          }
        } catch {
          return false
        }
        return false
      }, [props.inputActions])

      const stop = React.useCallback(async () => {
        const state = session.current
        if (state.processor === null) return
        setPhase('transcribing')
        const rate = state.context !== null ? state.context.sampleRate : TARGET_RATE
        const raw = state.chunks
        cleanup()
        let samples = new Float32Array(0)
        const total = raw.reduce((sum, chunk) => sum + chunk.length, 0)
        samples = new Float32Array(total)
        let offset = 0
        for (const chunk of raw) {
          samples.set(chunk, offset)
          offset += chunk.length
        }
        if (samples.length < rate * 0.3) {
          setPhase('idle')
          setMessage('录音太短')
          return
        }
        const wav = encodeWav(downsample(samples, rate, TARGET_RATE), TARGET_RATE)
        try {
          const response = await window.fetch(`/plugins/${NS}/transcribe`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ wav: toBase64(wav), format: 'wav' }),
          })
          const payload = await response.json().catch(() => ({}))
          if (!response.ok || typeof payload.text !== 'string') {
            throw new Error(payload.error || `HTTP ${response.status}`)
          }
          const text = payload.text.trim()
          if (text === '') {
            setMessage('没有识别到语音')
          } else if (!insertText(text)) {
            setMessage('已识别，但无法写入输入框')
            try { void navigator.clipboard?.writeText(text) } catch { /* ignore */ }
          } else {
            setMessage('')
          }
        } catch (error) {
          setMessage(`识别失败：${error && error.message ? error.message : String(error)}`)
        } finally {
          setPhase('idle')
        }
      }, [cleanup, insertText])

      const start = React.useCallback(async () => {
        setMessage('')
        try {
          if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
            throw new Error('当前页面不支持麦克风')
          }
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          })
          const AudioContextClass = window.AudioContext || window.webkitAudioContext
          const context = new AudioContextClass()
          const source = context.createMediaStreamSource(stream)
          const processor = context.createScriptProcessor(4096, 1, 1)
          const chunks = []
          processor.onaudioprocess = (event) => {
            chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)))
          }
          source.connect(processor)
          const mute = context.createGain()
          mute.gain.value = 0
          processor.connect(mute)
          mute.connect(context.destination)
          session.current = { stream, context, source, processor, chunks, startedAt: Date.now(), timer: null }
          session.current.timer = window.setInterval(() => {
            setElapsed(Date.now() - session.current.startedAt)
          }, 250)
          setPhase('recording')
          setElapsed(0)
        } catch (error) {
          setPhase('idle')
          setMessage(`无法开始录音：${error && error.message ? error.message : String(error)}`)
        }
      }, [])

      const onClick = () => {
        if (phase === 'recording') {
          void stop()
        } else if (phase === 'idle') {
          void start()
        }
      }

      const label = phase === 'recording'
        ? `停止录音并转写（${formatSeconds(elapsed)}）`
        : phase === 'transcribing' ? '正在转写…' : '语音输入'
      const style = {
        ...MIC_STYLE.base,
        ...(phase === 'recording' ? MIC_STYLE.recording : {}),
        ...(phase === 'transcribing' ? MIC_STYLE.busy : {}),
      }
      const children = []
      children.push(h(MicIcon, { key: 'icon' }))
      if (phase === 'recording') children.push(h('span', { key: 'time' }, formatSeconds(elapsed)))
      if (message !== '') children.push(h('span', { key: 'msg', style: { color: '#ff9a6a', maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis' } }, message))
      return h('button', {
        type: 'button',
        className: 'dsh-voice-mic',
        title: label,
        'aria-label': label,
        'aria-pressed': phase === 'recording',
        disabled: phase === 'transcribing',
        style,
        onClick,
      }, children)
    }

    // ------------------------------------------------------------- read aloud

    const spoken = new Set()

    function extractTurnText(snapshot, turn) {
      try {
        const keys = snapshot.locations.getTurn(turn)
        if (!Array.isArray(keys)) return ''
        let text = ''
        for (const key of keys) {
          const node = snapshot.nodes.get(key)
          if (node === undefined || node === null) continue
          if (node.kind !== 'assistant-step') continue
          const blocks = node.data && Array.isArray(node.data.blocks) ? node.data.blocks : []
          for (const block of blocks) {
            if (block !== null && block.kind === 'text' && typeof block.text === 'string') text += block.text
          }
        }
        return text.trim()
      } catch {
        return ''
      }
    }

    function ReadAloud(props) {
      const turn = props.turn
      const useChat = props.useChat
      const text = typeof useChat === 'function'
        ? useChat((snapshot) => extractTurnText(snapshot, turn))
        : ''
      const latest = typeof useChat === 'function'
        ? useChat((snapshot) => {
          try {
            return snapshot.timeline.turnOrder[snapshot.timeline.turnOrder.length - 1] === turn
          } catch {
            return false
          }
        })
        : false
      const [speaking, setSpeaking] = React.useState(false)
      const timer = React.useRef(null)
      const settings = loadSettings()

      const stopTimer = React.useCallback(() => {
        if (timer.current !== null) {
          window.clearTimeout(timer.current)
          timer.current = null
        }
      }, [])

      const start = React.useCallback(async (value, rate) => {
        const result = await hostSpeak(value, rate)
        if (!result.ok) return false
        setSpeaking(true)
        stopTimer()
        timer.current = window.setTimeout(() => {
          setSpeaking(false)
          timer.current = null
        }, estimateSpeechMs(value, rate))
        return true
      }, [stopTimer])

      React.useEffect(() => () => stopTimer(), [stopTimer])

      React.useEffect(() => {
        if (settings.autoRead !== true || latest !== true || text === '') return
        if (spoken.has(turn)) return
        spoken.add(turn)
        void start(text, settings.rate)
      }, [latest, text, settings.autoRead, settings.rate, turn])

      if (text === '') return null
      const onClick = () => {
        if (speaking) {
          void hostStopSpeak()
          stopTimer()
          setSpeaking(false)
          return
        }
        void start(text, loadSettings().rate)
      }
      return h('button', {
        type: 'button',
        className: 'dsh-voice-speak',
        title: speaking ? '停止朗读' : '朗读这条回复',
        'aria-label': speaking ? '停止朗读' : '朗读这条回复',
        'aria-pressed': speaking,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 24,
          height: 24,
          padding: 0,
          borderRadius: 6,
          border: 'none',
          background: speaking ? 'rgba(120, 160, 255, 0.22)' : 'transparent',
          color: 'inherit',
          cursor: 'pointer',
          opacity: 0.75,
        },
        onClick,
      }, h(SpeakerIcon))
    }
    // ------------------------------------------------------------------ settings

    function SettingsPage() {
      const [settings, setSettings] = React.useState(() => loadSettings())
      const [health, setHealth] = React.useState(null)
      const [message, setMessage] = React.useState('')


      React.useEffect(() => {
        let alive = true
        window.fetch(`/plugins/${NS}/health`).then((response) => response.json()).then((payload) => {
          if (alive) setHealth(payload)
        }).catch(() => {})
        return () => { alive = false }
      }, [])

      const update = (patch) => {
        const next = { ...settings, ...patch }
        setSettings(next)
        saveSettings(next)
      }

      const row = (label, hint, control) => h('div', {
        style: { display: 'flex', alignItems: 'center', gap: 16, padding: '10px 0', borderBottom: '1px solid var(--dsw-alias-border-secondary, rgba(255,255,255,0.08))' },
      },
      h('div', { style: { flex: 1, minWidth: 0 } },
        h('div', { style: { fontSize: 13 } }, label),
        h('div', { style: { fontSize: 12, opacity: 0.62, marginTop: 2 } }, hint),
      ),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } }, control))

      const toggle = (key) => h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': settings[key] === true,
        onClick: () => update({ [key]: settings[key] !== true }),
        style: {
          width: 38, height: 22, borderRadius: 11, border: 'none', cursor: 'pointer',
          background: settings[key] === true ? 'var(--dsw-alias-accent, #4d7fff)' : 'rgba(255,255,255,0.18)',
          position: 'relative', transition: 'background 120ms',
        },
      }, h('span', {
        style: {
          position: 'absolute', top: 3, left: settings[key] === true ? 19 : 3,
          width: 16, height: 16, borderRadius: 8, background: '#fff', transition: 'left 120ms',
        },
      }))


      const warmup = () => {
        setMessage('正在准备模型（首次需下载约 460MB）…')
        window.fetch(`/plugins/${NS}/warmup`, { method: 'POST' })
          .then((response) => response.json())
          .then((payload) => {
            setMessage(payload.ok ? '模型已就绪。' : `准备失败：${payload.error || '未知错误'}`)
          })
          .catch((error) => setMessage(`准备失败：${error && error.message ? error.message : error}`))
      }

      const rows = []
      rows.push(h('div', { key: 'title', style: { fontSize: 15, fontWeight: 600, marginBottom: 4 } }, '语音输入与播报'))
      rows.push(h('div', { key: 'sub', style: { fontSize: 12, opacity: 0.62, marginBottom: 8 } }, '麦克风录音在本机转写；朗读使用系统中文语音。'))
      rows.push(row('自动朗读新回复', '每个新完成的助手回复自动播报。', toggle('autoRead')))
      rows.push(row('语速', '朗读速度，1.0 为正常。', h('input', {
        type: 'range', min: 0.6, max: 1.8, step: 0.1,
        value: settings.rate,
        onChange: (event) => update({ rate: Number(event.target.value) }),
        style: { width: 140 },
      })))
      rows.push(row('音色', health !== null && health.ttsVoice ? `系统语音：${health.ttsVoice}` : '系统中文语音（Microsoft Huihui）', h('span', { style: { fontSize: 12, opacity: 0.7 } }, health !== null && health.ttsVoice ? '已加载' : '按需加载')))
      rows.push(row('试听', '用当前音色读一句话。', h('button', {
        type: 'button',
        onClick: () => { void hostSpeak('你好，我是 DeepSeek Harness 的语音播报。', settings.rate); setMessage('已发送试听。') },
        style: { padding: '5px 10px', borderRadius: 7, border: '1px solid rgba(255,255,255,0.18)', background: 'transparent', color: 'inherit', cursor: 'pointer' },
      }, '试听')))
      rows.push(row('识别模型', health === null ? '读取中…' : (health.pythonOk ? `就绪（faster-whisper）· 已请求 ${health.requests} 次` : 'Python 或 faster-whisper 未就绪'), h('button', {
        type: 'button',
        onClick: warmup,
        style: { padding: '5px 10px', borderRadius: 7, border: '1px solid rgba(255,255,255,0.18)', background: 'transparent', color: 'inherit', cursor: 'pointer' },
      }, '准备模型')))
      if (health !== null && health.lastError) {
        rows.push(h('div', { key: 'err', style: { fontSize: 12, color: '#ff9a6a', marginTop: 8, wordBreak: 'break-all' } }, health.lastError))
      }
      if (message !== '') rows.push(h('div', { key: 'msg', style: { fontSize: 12, opacity: 0.8, marginTop: 8 } }, message))
      rows.push(h('div', { key: 'ver', style: { fontSize: 11, opacity: 0.5, marginTop: 12 } }, `v${VERSION}`))
      return h('div', { className: 'dsh-voice-settings', style: { padding: '4px 2px' } }, rows)
    }

    // -------------------------------------------------------------------- apply

    function apply(ctx) {
      try {
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: NS,
        }, SettingsPage))
      } catch (error) {
        console.error('[dsh-voice] settings slot failed', error)
      }

      try {
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'dsh-voice-mic',
          order: 10,
        }, MicButton))
      } catch (error) {
        console.error('[dsh-voice] microphone slot failed', error)
      }

      try {
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'dsh-voice-read',
          order: 80,
          label: '朗读',
        }, ReadAloud))
      } catch (error) {
        console.error('[dsh-voice] read-aloud slot failed', error)
      }
    }

    return { name: '@handelxh/dsh-voice', inject: ['slots'], apply }
  },
})

})()
