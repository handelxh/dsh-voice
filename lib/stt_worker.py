#!/usr/bin/env python3
"""Persistent faster-whisper worker for dsh-voice.

The model is loaded once; the Host then writes one JSON request per line
({"id": "...", "wav": "C:/...wav"}) and reads one JSON response per line.
Keeping the process alive turns a 3-second model load into a one-time cost.
"""

import json
import os
import sys
import wave

import numpy as np

TARGET_RATE = 16000
INITIAL_PROMPTS = {
    "zh": "以下是普通话的句子，使用简体中文和标点符号。",
    "en": "The following is an English sentence with punctuation.",
}


def load_wav(path):
    with wave.open(path, "rb") as handle:
        channels = handle.getnchannels()
        width = handle.getsampwidth()
        rate = handle.getframerate()
        frames = handle.readframes(handle.getnframes())
    if width != 2:
        raise ValueError(f"expected 16-bit PCM, got sample width {width}")
    audio = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        audio = audio.reshape(-1, channels).mean(axis=1)
    if rate != TARGET_RATE and audio.size > 0:
        duration = audio.size / rate
        source = np.linspace(0.0, duration, num=audio.size, endpoint=False)
        target = np.linspace(0.0, duration, num=max(1, int(duration * TARGET_RATE)), endpoint=False)
        audio = np.interp(target, source, audio).astype(np.float32)
    return audio


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main() -> int:
    model_name = os.environ.get("DSH_VOICE_MODEL", "small")
    model_dir = os.environ.get(
        "DSH_VOICE_MODEL_DIR",
        os.path.join(os.path.expanduser("~"), ".dsh", "storages", "dsh-voice", "models"),
    )
    language = os.environ.get("DSH_VOICE_LANGUAGE", "zh")
    device = os.environ.get("DSH_VOICE_DEVICE", "cpu")
    compute_type = os.environ.get("DSH_VOICE_COMPUTE", "int8")

    try:
        from faster_whisper import WhisperModel

        model = WhisperModel(model_name, device=device, compute_type=compute_type, download_root=model_dir)
    except Exception as error:  # noqa: BLE001 - report once and exit
        emit({"error": f"{type(error).__name__}: {error}", "fatal": True})
        return 1

    emit({"ready": True, "model": model_name})
    for raw in sys.stdin:
        line = raw.strip()
        if line == "":
            continue
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            if request.get("ping") is True:
                emit({"id": request_id, "pong": True})
                continue
            audio = load_wav(str(request["wav"]))
            requested = request.get("language")
            request_language = requested if isinstance(requested, str) and requested not in ("", "auto") else None
            segments, info = model.transcribe(
                audio,
                language=request_language,
                vad_filter=True,
                beam_size=5,
                initial_prompt=INITIAL_PROMPTS.get(request_language),
            )
            text = "".join(segment.text.strip() for segment in segments if segment.text.strip())
            if str(info.language).startswith("zh") and text:
                try:
                    import zhconv

                    text = zhconv.convert(text, "zh-cn")
                except Exception:
                    pass
            emit(
                {
                    "id": request_id,
                    "text": text,
                    "language": info.language,
                    "duration": round(float(info.duration), 2),
                }
            )
        except Exception as error:  # noqa: BLE001 - keep the worker alive
            emit({"id": request_id, "error": f"{type(error).__name__}: {error}"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
