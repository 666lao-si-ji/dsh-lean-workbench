#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""上下文保险库：只读 DSH 原生会话日志，本地混合检索原话与最终答复。

设计边界（重要）：
- DSH 自己已经把完整会话事件无损追加到 session.v4.jsonl.zstd；本工具不接管压缩、
  不改写日志、不复制工具输出/推理过程，只抽取真正的人话与最终答复建检索索引。
- 检索完全在本机：BGE 小型中文向量模型经 ONNX 推理 + 中文字符二元组 BM25。
  search/index 不读取账号凭据、不访问外网、不调用 DeepSeek 或任何云端模型。
- 主代理主动读取命中仍会消耗主模型上下文 token；控制台直接搜索则完全不经过主代理。
"""
from __future__ import annotations

import argparse
import glob
import json
import math
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time
import zlib
from collections import Counter
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HERE = Path(__file__).resolve().parent
# Portable runtime layout; installer/plugin may override every location through environment.
DATA_DIR = Path(os.environ.get("WB_VAULT_DATA_DIR") or HERE / "data" / "vault")
DB_PATH = Path(os.environ.get("WB_VAULT_DB") or DATA_DIR / "context-vault.sqlite3")
DEPS_DIR = Path(os.environ.get("WB_VAULT_DEPS") or ROOT / ".tools" / "vault-deps")
MODEL_CACHE = Path(os.environ.get("WB_VAULT_MODELS") or ROOT / ".tools" / "vault-models")
MODEL_NAME = "BAAI/bge-small-zh-v1.5"
MODEL_DIM = 512
CHUNK_CHARS = 420
CHUNK_OVERLAP = 72
RRF_SEMANTIC_WEIGHT = 0.65
RRF_LEXICAL_WEIGHT = 0.35
_CLI_ARGV = None
CJK_RUN = re.compile(r"[\u3400-\u9fff]+")
ASCII_TOKEN = re.compile(r"[a-z0-9][a-z0-9_.-]*")


def dsh_data_dir() -> Path:
    return Path(os.environ.get("DSH_HOME") or os.environ.get("WB_DSH_DATA_DIR") or (Path.home() / ".dsh" / "data"))


def sessions_dir() -> Path:
    override = os.environ.get("WB_VAULT_SESSIONS_DIR")
    return Path(override) if override else dsh_data_dir() / "sessions"


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def epoch_to_local(ms) -> str:
    try:
        return datetime.fromtimestamp(float(ms) / 1000.0).astimezone().isoformat(timespec="seconds")
    except Exception:
        return ""


def find_bundled_python() -> str:
    explicit = os.environ.get("WB_VAULT_PYTHON")
    if explicit and Path(explicit).is_file():
        return explicit
    candidates = glob.glob(str(dsh_data_dir() / "dsh-runtimes" / "*" / "dependencies" / "python" / "python.exe"))
    if not candidates:
        return ""
    candidates.sort(key=lambda p: (0 if "primary" in p.lower() else 1, len(p)))
    return candidates[0]


def ensure_runtime() -> None:
    """系统 Python 3.9 只跑控制台；保险库自动切换到项目内 Python 3.12 隔离依赖。"""
    try:
        import zstandard  # noqa: F401
        import numpy  # noqa: F401
        return
    except ModuleNotFoundError:
        pass
    if os.environ.get("WB_VAULT_REEXEC") == "1":
        raise RuntimeError("保险库依赖不可用：请确认 .tools/vault-deps 与 .tools/vault-models 存在")
    py = find_bundled_python()
    if not py:
        raise RuntimeError("找不到 DSH 随附 Python 3.12；设置 WB_VAULT_PYTHON 后重试")
    if not DEPS_DIR.is_dir():
        raise RuntimeError("本地依赖未安装：缺少 .tools/vault-deps")
    env = dict(os.environ)
    env["WB_VAULT_REEXEC"] = "1"
    old = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = str(DEPS_DIR) + (os.pathsep + old if old else "")
    env["HF_HUB_OFFLINE"] = "1"
    env["HF_HUB_DISABLE_SYMLINKS_WARNING"] = "1"
    env["TOKENIZERS_PARALLELISM"] = "false"
    # Windows 上直接 os.execve 替换解释器不稳定（曾触发 0xC0000005）；用隔离子进程交接。
    forwarded = list(_CLI_ARGV) if _CLI_ARGV is not None else sys.argv[1:]
    rc = subprocess.call([py, str(Path(__file__).resolve())] + forwarded, env=env)
    raise SystemExit(rc)


def schema() -> str:
    return """
    CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, native_file TEXT NOT NULL, cwd TEXT, title TEXT,
        created_at INTEGER, file_size INTEGER NOT NULL DEFAULT 0, mtime_ns INTEGER NOT NULL DEFAULT 0,
        raw_records INTEGER NOT NULL DEFAULT 0, processed_at TEXT, warnings TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS docs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user','assistant')), time INTEGER,
        text TEXT NOT NULL, text_sha256 TEXT NOT NULL,
        UNIQUE(session_id, seq, role)
    );
    CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id INTEGER NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL, text TEXT NOT NULL, embedding BLOB NOT NULL,
        model TEXT NOT NULL, dim INTEGER NOT NULL, UNIQUE(doc_id, ordinal)
    );
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE INDEX IF NOT EXISTS idx_docs_role ON docs(role);
    CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id);
    """


def connect() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(DB_PATH), timeout=30.0)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    con.executescript(schema())
    return con


def model_is_cached() -> bool:
    try:
        return any(p.stat().st_size > 1_000_000 for p in MODEL_CACHE.rglob("*.onnx"))
    except OSError:
        return False


def status_snapshot() -> dict:
    """纯标准库、不加载模型、不触碰网络；控制台状态页可安全高频调用。"""
    out = {"ready": False, "semantic_ready": model_is_cached() and DEPS_DIR.is_dir(), "model": MODEL_NAME,
           "dim": MODEL_DIM, "local_only": True, "sessions": 0, "docs": 0, "chunks": 0, "user_docs": 0,
           "assistant_docs": 0, "last_indexed_at": "", "database_bytes": 0, "needs_sync": False,
           "native_files": 0, "native_bytes": 0, "indexed_native_bytes": 0, "engine": "本地 BGE 中文向量 + BM25 混合排序"}
    native = sorted(sessions_dir().glob("*/*/session.v4.jsonl.zstd")) if sessions_dir().is_dir() else []
    out["native_files"] = len(native)
    try:
        out["native_bytes"] = sum(p.stat().st_size for p in native)
    except OSError:
        pass
    if not DB_PATH.is_file():
        return out
    try:
        con = sqlite3.connect("file:" + DB_PATH.as_posix() + "?mode=ro", uri=True, timeout=5.0)
        con.row_factory = sqlite3.Row
        out["sessions"] = con.execute("SELECT COUNT(*) n FROM sessions").fetchone()["n"]
        out["docs"] = con.execute("SELECT COUNT(*) n FROM docs").fetchone()["n"]
        out["chunks"] = con.execute("SELECT COUNT(*) n FROM chunks").fetchone()["n"]
        rows = con.execute("SELECT role, COUNT(*) n FROM docs GROUP BY role").fetchall()
        cnt = {r["role"]: r["n"] for r in rows}
        out["user_docs"], out["assistant_docs"] = cnt.get("user", 0), cnt.get("assistant", 0)
        meta = {r["key"]: r["value"] for r in con.execute("SELECT key,value FROM meta").fetchall()}
        out["last_indexed_at"] = meta.get("last_indexed_at", "")
        indexed = con.execute("SELECT COALESCE(SUM(file_size),0) n FROM sessions").fetchone()["n"]
        out["indexed_native_bytes"] = indexed
        out["needs_sync"] = bool(native) and indexed != out["native_bytes"]
        out["ready"] = out["chunks"] > 0 and out["chunks"] >= out["docs"]
        con.close()
    except sqlite3.Error as exc:
        out["error"] = str(exc)
    try:
        out["database_bytes"] = DB_PATH.stat().st_size
    except OSError:
        pass
    return out


def chunk_text(text: str, limit: int = CHUNK_CHARS, overlap: int = CHUNK_OVERLAP) -> list:
    """有重叠的中文友好切片；只在派生索引中切，原文另存 docs.text 完整供回看。"""
    if not text or not text.strip():
        return []
    if len(text) <= limit:
        return [text]
    chunks, start, n = [], 0, len(text)
    while start < n:
        end = min(start + limit, n)
        if end < n:
            floor = start + limit // 2
            best = -1
            for mark in ("\n\n", "\n", "。", "！", "？", "；", ".;"):
                pos = text.rfind(mark, floor, end)
                if pos >= 0:
                    best = max(best, pos + len(mark))
            if best > start + overlap:
                end = best
        piece = text[start:end].strip()
        if piece:
            chunks.append(piece)
        if end >= n:
            break
        start = max(start + 1, end - overlap)
    return chunks


def lexical_tokens(text: str) -> list:
    """中文用重叠二元组，英文/数字/路径标识用整词，小写。"""
    low = str(text).lower()
    out = []
    for run in CJK_RUN.findall(low):
        if len(run) == 1:
            out.append(run)
        else:
            out.extend(run[i:i + 2] for i in range(len(run) - 1))
    out.extend(ASCII_TOKEN.findall(low))
    return out


def bm25_scores(query_tokens, docs_tokens):
    """返回每个候选的 BM25 原始分；纯 Python、确定性、零外部调用。"""
    if not query_tokens or not docs_tokens:
        return [0.0] * len(docs_tokens)
    q = set(query_tokens)
    N = len(docs_tokens)
    df = Counter()
    for counts in docs_tokens:
        for token in q:
            if token in counts:
                df[token] += 1
    idf = {t: math.log(1.0 + (N - df[t] + 0.5) / (df[t] + 0.5)) for t in q}
    avg = sum(sum(c.values()) for c in docs_tokens) / float(max(1, N))
    result = []
    k1, b = 1.2, 0.75
    for counts in docs_tokens:
        dl = sum(counts.values())
        score = 0.0
        for token in q:
            tf = counts.get(token, 0)
            if tf:
                score += idf[token] * tf * (k1 + 1) / (tf + k1 * (1 - b + b * dl / max(1.0, avg)))
        result.append(score)
    return result


def load_model():
    if not model_is_cached():
        raise RuntimeError("本地向量模型尚未下载；联网执行一次 context_vault.py warmup")
    from fastembed import TextEmbedding
    return TextEmbedding(MODEL_NAME, cache_dir=str(MODEL_CACHE), providers=["CPUExecutionProvider"], local_files_only=True)


def iter_native_records(path: Path):
    """流式读取原生多帧 zstd JSONL；只读打开，不持有写锁、不修改 DSH 落盘。"""
    import zstandard as zstd
    warnings = []
    with path.open("rb") as fh:
        reader = zstd.ZstdDecompressor().stream_reader(fh, read_across_frames=True)
        buf = b""
        try:
            while True:
                chunk = reader.read(1 << 20)
                if not chunk:
                    break
                buf += chunk
                lines = buf.split(b"\n")
                buf = lines.pop()
                for line in lines:
                    if not line.strip():
                        continue
                    try:
                        yield json.loads(line)
                    except (ValueError, UnicodeDecodeError):
                        warnings.append("bad-record")
        except zstd.ZstdError as exc:
            # 正在追加的日志末尾可能暂时不完整；已完整解出的前缀仍可用，下次增量。
            warnings.append("zstd-tail:" + str(exc)[:100])
    if buf.strip():
        try:
            yield json.loads(buf)
        except (ValueError, UnicodeDecodeError):
            warnings.append("bad-tail")


def extract_docs(path: Path):
    """只抽取 source.kind=user 的真正人类消息 + assistant 最终 text 块。
    过滤 runtime-context / skill-catalog / compact-checkpoint / 推理 / 工具调用等机器回声，
    避免把注入内容当成用户要求，也避免索引膨胀。"""
    header, title, docs, raw_count, warnings = {}, "", [], 0, []
    for obj in iter_native_records(path):
        raw_count += 1
        typ = obj.get("type")
        data = obj.get("data") or {}
        if typ == "session":
            header = obj
        elif typ == "session/title":
            if data.get("title"):
                title = str(data["title"])
        elif typ == "user/message":
            if (data.get("source") or {}).get("kind") != "user":
                continue
            text = "\n".join(str(b.get("text", "")) for b in (data.get("content") or []) if isinstance(b, dict) and b.get("type") == "text")
            if text.strip():
                docs.append({"seq": int(obj.get("seq", 0)), "role": "user", "time": int(obj.get("time") or 0), "text": text})
        elif typ == "assistant/message":
            msg = data.get("message") or {}
            content = msg.get("content") or []
            if isinstance(content, list):
                text = "\n".join(str(b.get("text", "")) for b in content if isinstance(b, dict) and b.get("type") == "text")
                if text.strip():
                    docs.append({"seq": int(obj.get("seq", 0)), "role": "assistant", "time": int(obj.get("time") or 0), "text": text})
    return header, title, docs, raw_count, warnings


def _upsert_meta(con, key, value):
    con.execute("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, str(value)))


def index_vault(log=print) -> dict:
    ensure_runtime()
    import numpy as np
    started = time.perf_counter()
    files = sorted(sessions_dir().glob("*/*/session.v4.jsonl.zstd"))
    if not files:
        raise RuntimeError("没有找到 DSH 原生会话日志：" + str(sessions_dir()))
    con = connect()
    stats = {"files": len(files), "changed_files": 0, "skipped_files": 0, "new_user_docs": 0, "new_assistant_docs": 0,
             "embedded_chunks": 0, "warnings": [], "elapsed_seconds": 0.0}
    for path in files:
        try:
            st = path.stat()
            sid = path.parent.name
            row = con.execute("SELECT file_size,mtime_ns FROM sessions WHERE id=?", (sid,)).fetchone()
            if row and row["file_size"] == st.st_size and row["mtime_ns"] == st.st_mtime_ns:
                stats["skipped_files"] += 1
                continue
            header, title, docs, raw_count, warnings = extract_docs(path)
            stats["changed_files"] += 1
            for w in warnings:
                stats["warnings"].append(sid[:8] + ": " + w)
            if not title:
                first = next((d["text"] for d in docs if d["role"] == "user"), "")
                title = (first.replace("\n", " ")[:36] + "…") if len(first) > 36 else (first or sid)
            con.execute("""INSERT INTO sessions(id,native_file,cwd,title,created_at,file_size,mtime_ns,raw_records,processed_at,warnings)
                VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET native_file=excluded.native_file,cwd=excluded.cwd,title=excluded.title,
                created_at=excluded.created_at,file_size=excluded.file_size,mtime_ns=excluded.mtime_ns,raw_records=excluded.raw_records,processed_at=excluded.processed_at,warnings=excluded.warnings""",
                (sid, str(path), str(header.get("cwd") or ""), title[:160], int(header.get("createdAt") or 0), st.st_size, st.st_mtime_ns, raw_count, now_iso(), "; ".join(warnings)[:500]))
            for d in docs:
                cur = con.execute("INSERT OR IGNORE INTO docs(session_id,seq,role,time,text,text_sha256) VALUES(?,?,?,?,?,?)",
                                  (sid, d["seq"], d["role"], d["time"], d["text"], __import__("hashlib").sha256(d["text"].encode("utf-8")).hexdigest()))
                if cur.rowcount:
                    stats["new_user_docs" if d["role"] == "user" else "new_assistant_docs"] += 1
            con.commit()
        except Exception as exc:
            con.rollback()
            stats["warnings"].append(os.path.basename(str(path.parent))[:14] + ": " + str(exc)[:160])
    # 文档已落盘但向量可能因中断而没有：只对缺 chunks 的文档补齐，幂等、增量。
    pending = con.execute("SELECT d.id,d.text FROM docs d WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.doc_id=d.id) ORDER BY d.time,d.id").fetchall()
    if pending:
        log("上下文保险库：正在用本地 %s 编码 %d 条新原文（不联网、不调云端模型）…" % (MODEL_NAME, len(pending)), file=sys.stderr)
        model = load_model()
        all_chunks, owners = [], []
        for row in pending:
            pieces = chunk_text(row["text"])
            for ordinal, piece in enumerate(pieces):
                all_chunks.append(piece)
                owners.append((int(row["id"]), ordinal))
        vectors = list(model.passage_embed(all_chunks))
        if len(vectors) != len(all_chunks):
            raise RuntimeError("本地模型返回向量数与片段数不一致")
        for (doc_id, ordinal), piece, vector in zip(owners, all_chunks, vectors):
            arr = np.asarray(vector, dtype="<f4")
            if arr.shape != (MODEL_DIM,):
                raise RuntimeError("本地向量维度异常：%s" % (arr.shape,))
            con.execute("INSERT OR IGNORE INTO chunks(doc_id,ordinal,text,embedding,model,dim) VALUES(?,?,?,?,?,?)",
                        (doc_id, ordinal, piece, arr.tobytes(), MODEL_NAME, MODEL_DIM))
            stats["embedded_chunks"] += 1
    _upsert_meta(con, "last_indexed_at", now_iso())
    _upsert_meta(con, "model", MODEL_NAME)
    _upsert_meta(con, "dim", MODEL_DIM)
    _upsert_meta(con, "chunk_chars", CHUNK_CHARS)
    con.commit()
    stats["elapsed_seconds"] = round(time.perf_counter() - started, 3)
    con.close()
    stats.update(status_snapshot())
    return stats


def search_vault(query: str, limit: int = 5, mode: str = "hybrid", role: str = "all", session_id: str = "") -> dict:
    ensure_runtime()
    import numpy as np
    query = str(query or "").strip()
    if not query:
        raise ValueError("请输入要找回的原话、要求或关键词")
    if len(query) > 1000:
        raise ValueError("查询最长 1000 字符；请写清要找的决定、要求或关键词")
    if mode not in {"hybrid", "semantic", "keyword"}:
        raise ValueError("mode 只能是 hybrid / semantic / keyword")
    if role not in {"all", "user", "assistant"}:
        raise ValueError("role 只能是 all / user / assistant")
    limit = max(1, min(12, int(limit)))
    if not DB_PATH.is_file():
        raise RuntimeError("保险库还没有索引；先同步：wb.py context index")
    started = time.perf_counter()
    con = sqlite3.connect("file:" + DB_PATH.as_posix() + "?mode=ro", uri=True, timeout=15.0)
    con.row_factory = sqlite3.Row
    clauses, args = [], []
    if role != "all":
        clauses.append("d.role=?"); args.append(role)
    if session_id:
        clauses.append("d.session_id=?"); args.append(str(session_id))
    where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
    rows = con.execute("SELECT c.id chunk_id,c.doc_id,c.ordinal,c.text chunk_text,c.embedding,c.model,d.role,d.seq,d.time,d.session_id,d.text doc_text,s.title,s.cwd,s.created_at FROM chunks c JOIN docs d ON d.id=c.doc_id JOIN sessions s ON s.id=d.session_id" + where + " ORDER BY d.time DESC,c.id", tuple(args)).fetchall()
    con.close()
    if not rows:
        return {"query": query, "mode": mode, "role": role, "session_id": session_id or None, "count": 0, "results": [], "elapsed_ms": round((time.perf_counter() - started) * 1000, 1), "local_only": True}
    docs_tokens = [Counter(lexical_tokens(r["chunk_text"])) for r in rows]
    lex_raw = bm25_scores(lexical_tokens(query), docs_tokens)
    max_lex = max(lex_raw) if lex_raw else 0.0
    sem_sims = None
    if mode in {"hybrid", "semantic"}:
        model = load_model()
        qvec = np.asarray(list(model.query_embed([query]))[0], dtype="<f4")
        sem_sims = [float(np.dot(qvec, np.frombuffer(r["embedding"], dtype="<f4"))) for r in rows]
    scored = []
    for i, r in enumerate(rows):
        lex = lex_raw[i] if max_lex > 0 else 0.0
        lex_norm = lex / max_lex if max_lex > 0 else 0.0
        sem = float(sem_sims[i]) if sem_sims is not None else None
        if mode == "keyword":
            if lex <= 0:
                continue
            score = lex_norm
        elif mode == "semantic":
            score = sem
        else:
            score = RRF_SEMANTIC_WEIGHT * max(0.0, sem) + RRF_LEXICAL_WEIGHT * lex_norm
        scored.append((score, i, sem, lex_norm, lex > 0))
    scored.sort(key=lambda x: (-x[0], -x[2] if x[2] is not None else 0, -x[1]))
    results, seen = [], set()
    for score, i, sem, lex_norm, has_lex in scored:
        r = rows[i]
        if r["doc_id"] in seen:
            continue
        seen.add(r["doc_id"])
        results.append({"doc_id": r["doc_id"], "session_id": r["session_id"], "session_title": r["title"], "project": Path(r["cwd"] or "").name,
                        "role": r["role"], "role_label": "你当时的要求" if r["role"] == "user" else "助手当时答复", "seq": r["seq"],
                        "time": r["time"], "time_label": epoch_to_local(r["time"]), "score": round(float(score), 5),
                        "semantic": round(sem, 5) if sem is not None else None, "keyword": round(lex_norm, 5) if mode != "semantic" else None,
                        "keyword_hit": bool(has_lex), "text": r["chunk_text"], "chunk_ordinal": r["ordinal"] + 1,
                        "doc_chars": len(r["doc_text"]), "full_text": r["doc_text"]})
        if len(results) >= limit:
            break
    for item in results:
        item["score"] = round(item["score"] / max(1e-12, results[0]["score"]), 4) if results and results[0]["score"] > 0 else 0.0
    return {"query": query, "mode": mode, "role": role, "session_id": session_id or None, "count": len(results), "results": results, "candidates": len(rows), "elapsed_ms": round((time.perf_counter() - started) * 1000, 1), "local_only": True, "model": MODEL_NAME, "dim": MODEL_DIM}


def print_search(result: dict):
    labels = {"hybrid": "本地语义 + 关键词", "semantic": "本地语义向量", "keyword": "关键词 BM25"}
    print("上下文保险库 · %s · 命中 %d 条 · 本地耗时 %.0f ms · 未调用任何云端模型" % (labels[result["mode"]], result["count"], result["elapsed_ms"]))
    for i, r in enumerate(result["results"], 1):
        sem = "—" if r["semantic"] is None else ("%.3f" % r["semantic"])
        kw = "—" if r["keyword"] is None else ("%.2f" % r["keyword"])
        print("\n[%d] %s · %s · 语义 %s / 关键词 %s" % (i, r["role_label"], r["time_label"], sem, kw))
        print("    项目：%s · 会话：%s · 第 %d 条原始事件" % (r["project"] or "—", (r["session_title"] or r["session_id"])[:60], r["seq"]))
        text = r["full_text"] if len(r["full_text"]) <= 1100 else r["text"]
        if len(text) > 1100:
            text = text[:1100] + "…（片段；原文更长，可在控制台展开）"
        print("    " + text.replace("\n", "\n    "))
    if not result["results"]:
        print("\n没有命中。可先在控制台点“同步最新日志”，或换更宽泛的关键词。")
    print("\n提示：保险库只负责找原文；真正作答仍需读取命中并判断，主模型答复本身会消耗当前上下文 token。")


def warmup():
    ensure_runtime()
    if model_is_cached():
        model = load_model()
    else:
        # One-time online bootstrap only. Searches remain offline/local afterwards.
        from fastembed import TextEmbedding
        MODEL_CACHE.mkdir(parents=True, exist_ok=True)
        model = TextEmbedding(MODEL_NAME, cache_dir=str(MODEL_CACHE), providers=["CPUExecutionProvider"])
    return {"ok": True, "model": MODEL_NAME, "dim": len(list(model.embed(["测试"]))[0]), "cache": str(MODEL_CACHE)}


def main(argv=None):
    global _CLI_ARGV
    _CLI_ARGV = list(argv) if argv is not None else list(sys.argv[1:])
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    parser = argparse.ArgumentParser(prog="context_vault", description="上下文保险库：只读 DSH 原生日志的本地模型检索（零云端 token）")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("index", aliases=["sync"], help="增量同步原生日志并嵌入新原话/最终答复"); p.add_argument("--json", action="store_true")
    p = sub.add_parser("search", help="检索已保存的原话与答复，返回原文证据"); p.add_argument("query", nargs="+"); p.add_argument("--limit", type=int, default=5); p.add_argument("--mode", choices=["hybrid", "semantic", "keyword"], default="hybrid"); p.add_argument("--role", choices=["all", "user", "assistant"], default="all"); p.add_argument("--session", default="", help="只搜指定 DSH 会话 ID（原生工具强制隔离）"); p.add_argument("--json", action="store_true")
    p = sub.add_parser("status", help="查看索引覆盖、模型是否就绪（不调用模型）"); p.add_argument("--json", action="store_true")
    sub.add_parser("warmup", help="首次下载/校验本地向量模型（本机已预热，一般无需运行）")
    args = parser.parse_args(argv)
    try:
        if args.cmd in {"index", "sync"}:
            result = index_vault()
            if args.json:
                print(json.dumps(result, ensure_ascii=False))
            else:
                print("上下文保险库已同步：%d 个会话文件（变化 %d / 未变 %d）" % (result["files"], result["changed_files"], result["skipped_files"]))
                print("新增：你的原话 %d 条、助手最终答复 %d 条；新嵌入 %d 个片段，耗时 %.2fs" % (result["new_user_docs"], result["new_assistant_docs"], result["embedded_chunks"], result["elapsed_seconds"]))
                print("现有索引：%d 条消息 / %d 个片段 · 模型 %s · 完全本机" % (result["docs"], result["chunks"], result["model"]))
                for warning in result.get("warnings", []):
                    print("提示：" + warning)
            return 0
        if args.cmd == "search":
            result = search_vault(" ".join(args.query), limit=args.limit, mode=args.mode, role=args.role, session_id=args.session)
            if args.json:
                print(json.dumps(result, ensure_ascii=False))
            else:
                print_search(result)
            return 0
        if args.cmd == "status":
            result = status_snapshot()
            if args.json:
                print(json.dumps(result, ensure_ascii=False))
            else:
                print("上下文保险库：" + ("可用" if result["ready"] else "尚未就绪") + " · 模型" + ("已缓存" if result["semantic_ready"] else "缺失"))
                print("已索引：%d 个会话 · 你的原话 %d 条 · 助手最终答复 %d 条 · %d 个片段" % (result["sessions"], result["user_docs"], result["assistant_docs"], result["chunks"]))
                print("上次同步：%s%s" % (result["last_indexed_at"] or "—", " · 有新增日志，建议同步" if result["needs_sync"] else ""))
            return 0 if result["ready"] else 1
        if args.cmd == "warmup":
            print(json.dumps(warmup(), ensure_ascii=False))
            return 0
    except (RuntimeError, ValueError, sqlite3.Error, OSError) as exc:
        if getattr(args, "json", False):
            print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        else:
            print("context_vault: " + str(exc), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
