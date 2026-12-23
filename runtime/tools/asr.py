#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Local SenseVoice transcription. Runs offline on CPU with DSH's bundled model; outputs metadata JSON."""
import argparse
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / ".tools" / "asr"))


def main():
    parser = argparse.ArgumentParser(description="本地 SenseVoice 音视频转写（内部工具，建议用 wb.py asr 调用）")
    parser.add_argument("input")
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--out")
    parser.add_argument("--start", type=float)
    parser.add_argument("--end", type=float)
    parser.add_argument("--chunk-seconds", type=int, default=24)
    parser.add_argument("--language", default="zh")
    parser.add_argument("--threads", type=int, default=4)
    args = parser.parse_args()
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    try:
        import av
        import numpy as np
        import sherpa_onnx
    except ImportError as exc:
        print("缺少本地 ASR 依赖：%s。请用 DSH 自带 Python 3.12 运行，或将 sherpa-onnx、av 安装到 .tools/asr。" % exc, file=sys.stderr)
        return 2
    source = Path(args.input).expanduser().resolve()
    if not source.is_file():
        print("找不到输入文件：%s" % source, file=sys.stderr)
        return 2
    model_dir = Path(args.model_dir)
    model = model_dir / "model.int8.onnx"
    tokens = model_dir / "tokens.txt"
    if not model.is_file() or not tokens.is_file():
        print("SenseVoice 模型不完整：%s 下需要 model.int8.onnx 与 tokens.txt" % model_dir, file=sys.stderr)
        return 2
    if args.chunk_seconds < 5 or args.chunk_seconds > 30:
        print("--chunk-seconds 必须在 5..30 秒之间（SenseVoice 适合短音频）。", file=sys.stderr)
        return 2
    out = Path(args.out) if args.out else source.with_suffix(".transcript.txt")
    if not out.is_absolute():
        out = Path.cwd() / out
    started = time.time()
    try:
        container = av.open(str(source))
        stream = container.streams.audio[0]
        resampler = av.AudioResampler(format="flt", layout="mono", rate=16000)
        pieces = []
        for frame in container.decode(stream):
            for converted in resampler.resample(frame):
                pieces.append(converted.to_ndarray().reshape(-1).astype(np.float32))
        for converted in resampler.resample(None):
            pieces.append(converted.to_ndarray().reshape(-1).astype(np.float32))
        samples = np.concatenate(pieces) if pieces else np.zeros(0, dtype=np.float32)
    except Exception as exc:
        print("音频解码失败：%s" % exc, file=sys.stderr)
        return 2
    sample_rate = 16000
    start_index = max(0, int((args.start or 0) * sample_rate))
    end_index = min(len(samples), int(args.end * sample_rate)) if args.end is not None else len(samples)
    if end_index <= start_index:
        print("选定的时间段没有音频。", file=sys.stderr)
        return 2
    samples = samples[start_index:end_index]
    try:
        recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(model=str(model), tokens=str(tokens), num_threads=max(1, args.threads), use_itn=True, language=args.language, debug=False)
    except Exception as exc:
        print("加载 SenseVoice 失败：%s" % exc, file=sys.stderr)
        return 2
    span = int(args.chunk_seconds) * sample_rate
    base_seconds = start_index // sample_rate
    rows = []
    for offset in range(0, len(samples), span):
        part = samples[offset:offset + span]
        if len(part) < int(0.2 * sample_rate):
            continue
        stream_obj = recognizer.create_stream()
        stream_obj.accept_waveform(sample_rate, part)
        recognizer.decode_stream(stream_obj)
        text = stream_obj.result.text.strip()
        left = base_seconds + offset // sample_rate
        right = min(len(samples), offset + len(part)) // sample_rate + base_seconds
        rows.append((left, right, text))
    out.parent.mkdir(parents=True, exist_ok=True)
    content = "\n".join("[%d-%ds] %s" % (left, right, text) for left, right, text in rows) + "\n"
    tmp = out.with_name(out.name + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(content)
    tmp.replace(out)
    meta = {"out": str(out), "audio_seconds": round(len(samples) / sample_rate, 1), "chunks": len(rows), "chars": sum(len(text) for _l, _r, text in rows),
            "elapsed_seconds": round(time.time() - started, 1), "language": args.language, "chunk_seconds": args.chunk_seconds,
            "start": args.start, "end": args.end, "model": "SenseVoiceSmall int8 (local)", "cost": "0 API tokens"}
    print(json.dumps(meta, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
