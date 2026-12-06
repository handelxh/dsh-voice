#!/usr/bin/env python3
"""Transcribe one mono PCM WAV with faster-whisper and print one JSON line.

The Host writes the browser recording as 16 kHz mono 16-bit WAV. Decoding it with
the standard library avoids the PyAV API drift that some faster-whisper releases
hit, so only numpy and faster-whisper are required.
"""

import json
import os
import sys
import time
import wave

import numpy as np


def load_wav(path, target_rate=16000):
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
    if rate != target_rate and audio.size > 0:
        duration = audio.size / rate
        source_positions = np.linspace(0.0, duration, num=audio.size, endpoint=False)
        target_positions = np.linspace(0.0, duration, num=max(1, int(duration * target_rate)), endpoint=False)
        audio = np.interp(target_positions, source_positions, audio).astype(np.float32)
    return audio


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"error": "usage: stt.py <wav>"}, ensure_ascii=False))
        return 2

    wav_path = sys.argv[1]
    model_name = os.environ.get("DSH_VOICE_MODEL", "small")
    model_dir = os.environ.get(
        "DSH_VOICE_MODEL_DIR",
        os.path.join(os.path.expanduser("~"), ".dsh", "storages", "dsh-voice", "models"),
    )
    language = os.environ.get("DSH_VOICE_LANGUAGE", "zh")
    device = os.environ.get("DSH_VOICE_DEVICE", "cpu")
    compute_type = os.environ.get("DSH_VOICE_COMPUTE", "int8")

    started = time.time()
    try:
        from faster_whisper import WhisperModel

        audio = load_wav(wav_path)
        if audio.size == 0:
            print(json.dumps({"error": "recording is empty"}, ensure_ascii=False), flush=True)
            return 1

        model = WhisperModel(
            model_name,
            device=device,
            compute_type=compute_type,
            download_root=model_dir,
        )
        loaded = time.time()
        segments, info = model.transcribe(
            audio,
            language=language,
            vad_filter=True,
            beam_size=5,
            initial_prompt="以下是普通话的句子，使用简体中文和标点符号。",
        )
        parts = []
        for segment in segments:
            text = segment.text.strip()
            if text:
                parts.append(text)
        finished = time.time()
        print(
            json.dumps(
                {
                    "text": "".join(parts),
                    "language": info.language,
                    "duration": round(float(info.duration), 2),
                    "loadSec": round(loaded - started, 2),
                    "runSec": round(finished - loaded, 2),
                },
                ensure_ascii=False,
            ),
            flush=True,
        )
        return 0
    except Exception as error:  # noqa: BLE001 - one JSON line is the contract
        print(json.dumps({"error": f"{type(error).__name__}: {error}"}, ensure_ascii=False), flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
