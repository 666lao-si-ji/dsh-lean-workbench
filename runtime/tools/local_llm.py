#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Offline tiny-model worker. Reads one JSON job from stdin, writes one JSON result to stdout. No network."""
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
# 0.3.36 baseline CPU build is verified on this machine; 0.3.38 crashed with illegal instruction.
sys.path.insert(0, str(ROOT / ".tools" / "llm"))
sys.path.insert(0, str(ROOT / ".tools" / "llm036"))

def main():
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    try:
        job = json.loads(sys.stdin.read())
        from llama_cpp import Llama
    except Exception as exc:
        print(json.dumps({"error": "无法加载本地模型运行时：" + str(exc)}, ensure_ascii=False))
        return 2
    model_path = Path(job["model_path"])
    if not model_path.is_file():
        print(json.dumps({"error": "本地模型文件不存在：" + str(model_path)}, ensure_ascii=False))
        return 2
    messages = []
    if job.get("system"):
        messages.append({"role": "system", "content": job["system"]})
    messages.append({"role": "user", "content": job["prompt"]})
    started = time.time()
    try:
        llm = Llama(model_path=str(model_path), n_ctx=int(job.get("n_ctx", 2048)), n_threads=int(job.get("threads", 4)),
                    n_batch=128, verbose=False, seed=42)
        out = llm.create_chat_completion(messages=messages, max_tokens=int(job.get("max_tokens", 300)),
                                         temperature=float(job.get("temperature", 0.2)), top_p=0.9)
        content = (out.get("choices") or [{}])[0].get("message", {}).get("content", "").strip()
        usage = out.get("usage") or {}
        if not content:
            print(json.dumps({"error": "本地模型返回空内容"}, ensure_ascii=False))
            return 3
        print(json.dumps({"content": content, "usage": usage, "elapsed_ms": int((time.time() - started) * 1000), "model_path": str(model_path)}, ensure_ascii=False))
        return 0
    except Exception as exc:
        print(json.dumps({"error": "本地模型推理失败：" + str(exc)}, ensure_ascii=False))
        return 3


if __name__ == "__main__":
    sys.exit(main())
