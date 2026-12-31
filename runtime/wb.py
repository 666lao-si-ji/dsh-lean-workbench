#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""省钱工作台：文件即记忆，确定性工具优先，主代理只做高价值判断。仅用标准库。"""
import argparse
import copy
import html
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime, timezone
from pathlib import Path

from credentials import get_secret, VaultError

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")

WORKBENCH = Path(__file__).resolve().parent
WORKSPACE = WORKBENCH.parent
HANDOFF_START = "<!-- HANDOFF:START -->"
HANDOFF_END = "<!-- HANDOFF:END -->"
MISSING = "（待主代理填写）"
DEFAULT_CONFIG = {
    "version": 1,
    "limits": {"memory_bytes": 25600, "handoff_bytes": 4096, "constitution_bytes": 4500,
               "experience_lesson_chars": 900, "experience_title_chars": 120},
    "dashboard_output": "dashboard.html",
    "workers": {
        "text": [
            {"id": "deepseek-web", "label": "DeepSeek网页版（已登录，免费文字层首选）", "type": "deepseek-web", "enabled": True,
             "script": "tools/deepseek_web.mjs", "node": "D:/Download/DSH/data/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe", "model": "deepseek-web",
             "cooldown_seconds": 0, "timeout_seconds": 150, "max_tokens": 4096, "daily_call_limit": 120, "max_prompt_chars": 6000},
            {"id": "doubao-free", "label": "豆包（本机免费中继，首选文本/代码/分析工人）", "type": "openai-compatible", "enabled": True,
             "base_url": "http://127.0.0.1:8793/v1/chat/completions", "model": "doubao-auto", "requires_key": False,
             "cooldown_seconds": 1, "timeout_seconds": 150, "max_tokens": 4096, "daily_call_limit": 120, "max_prompt_chars": 11000},
            {"id": "doubao-desktop", "label": "豆包工作桌面（已登录本地电脑代理，会真实写文件/执行）", "type": "doubao-desktop", "enabled": True,
             "script": "tools/doubao_desktop.mjs", "node": "D:/Download/DSH/data/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe", "model": "doubao-desktop-work",
             "cooldown_seconds": 0, "timeout_seconds": 300, "max_tokens": 4096, "daily_call_limit": 30, "max_prompt_chars": 12000},
            {"id": "pollinations-anon", "label": "Pollinations 匿名免费（实验）", "type": "pollinations-text", "enabled": False,
             "disabled_reason": "2026-12-23 实测匿名上游返回 BAD_REQUEST: Invalid model or alias，停用避免误调用",
             "base_url": "https://text.pollinations.ai", "model": "openai-fast", "requires_key": False,
             "cooldown_seconds": 46, "timeout_seconds": 90, "max_tokens": 900, "daily_call_limit": 12, "max_prompt_chars": 1800},
            {"id": "custom-free", "label": "自定义免费 OpenAI 兼容端点", "type": "openai-compatible", "enabled": True,
             "optional": True, "base_url_env": "WB_FREE_BASE_URL", "model_env": "WB_FREE_MODEL",
             "api_key_env": "WB_FREE_API_KEY", "cooldown_seconds": 1, "timeout_seconds": 60,
             "max_tokens": 1200, "daily_call_limit": 50}
        ],
        "asr": {"id": "sensevoice-local", "label": "本地 SenseVoice", "enabled": True, "script": "tools/asr.py",
                "python": "D:/Download/DSH/data/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe",
                "model_dir": "D:/Download/DSH/data/speech-to-text/sensevoice/models/sensevoice-onnx",
                "sample_rate": 16000, "chunk_seconds": 24, "language": "zh"}
    }
}


class WBError(Exception):
    pass


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def default_config():
    return copy.deepcopy(DEFAULT_CONFIG)


def read_json(path, default):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return copy.deepcopy(default)


def write_text_atomic(path, text):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
    os.replace(str(tmp), str(path))


def write_json(path, data):
    write_text_atomic(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def clean_one_line(value, limit=None):
    value = re.sub(r"\s+", " ", str(value or "")).strip()
    if limit and len(value) > limit:
        raise WBError("内容过长：%d 字符，上限 %d；请压缩为可执行的一句话。" % (len(value), limit))
    return value


def byte_len(text):
    return len(text.encode("utf-8"))


class Workbench:
    def __init__(self, root=None, workspace=None):
        explicit_root = root if root is not None else os.environ.get("WB_HOME")
        self.root = Path(explicit_root or WORKBENCH).resolve()
        self.workspace = Path(workspace or (self.root.parent if explicit_root else WORKSPACE)).resolve()
        self.data = self.root / "data"
        self.scenes_dir = self.data / "scenes"
        self.config_path = self.root / "config.json"
        self.ledger_path = self.data / "experiences.jsonl"
        self.usage_path = self.data / "usage.json"
        self.state_path = self.data / "state.json"
        self.worker_state_path = self.data / "runtime" / "worker_state.json"
        self.worker_log_path = self.data / "runtime" / "worker_calls.jsonl"
        self.cfg = self.load_config()

    def load_config(self):
        cfg = default_config()
        if self.config_path.exists():
            try:
                loaded = json.loads(self.config_path.read_text(encoding="utf-8"))
            except ValueError as exc:
                raise WBError("config.json 不是合法 JSON：%s" % exc)
            for key, value in loaded.items():
                if isinstance(value, dict) and isinstance(cfg.get(key), dict):
                    cfg[key].update(value)
                else:
                    cfg[key] = value
            cfg.setdefault("workers", {})
        return cfg

    @property
    def limits(self):
        merged = default_config()["limits"]
        merged.update(self.cfg.get("limits", {}))
        return merged

    def ensure(self, with_config=True):
        for d in (self.scenes_dir, self.data / "runtime", self.data / "reports", self.root / "outbox"):
            d.mkdir(parents=True, exist_ok=True)
        if with_config and not self.config_path.exists():
            write_json(self.config_path, self.cfg)

    # ---------------- scenes: one project = one scene ----------------
    def scene_ids(self):
        if not self.scenes_dir.exists():
            return []
        return sorted(p.name for p in self.scenes_dir.iterdir() if p.is_dir())

    def active_scene(self):
        state = read_json(self.state_path, {})
        scene_id = state.get("active_scene")
        if scene_id and (self.scenes_dir / scene_id / "identity.md").exists():
            return scene_id
        return None

    def require_scene(self, scene_id):
        if not re.match(r"^[a-z0-9][a-z0-9-]{0,31}$", scene_id or ""):
            raise WBError("场景 id 只能是小写字母、数字、连字符，最长 32 字符。")
        scene_dir = self.scenes_dir / scene_id
        if not (scene_dir / "identity.md").is_file():
            raise WBError("场景不存在：%s。先运行 wb.py scene list 查看，或 wb.py scene new 创建。" % scene_id)
        return scene_dir

    def scene_title(self, scene_id):
        path = self.scenes_dir / scene_id / "identity.md"
        try:
            text = path.read_text(encoding="utf-8")
        except OSError:
            return scene_id
        match = re.search(r"^#\s*身份卡[｜|]\s*(.+)$", text, re.M)
        return match.group(1).strip() if match else scene_id

    def new_scene(self, scene_id, title, role=None, activate=False):
        if not re.match(r"^[a-z0-9][a-z0-9-]{0,31}$", scene_id or ""):
            raise WBError("场景 id 只能是小写字母、数字、连字符，最长 32 字符。")
        if not (title or "").strip():
            raise WBError("场景需要一个标题。")
        self.ensure()
        scene_dir = self.scenes_dir / scene_id
        if scene_dir.exists():
            raise WBError("场景已存在：%s" % scene_id)
        title = clean_one_line(title, 60)
        role = clean_one_line(role or "项目负责人", 120)
        scene_dir.mkdir(parents=True)
        (scene_dir / "archive").mkdir()
        identity = "# 身份卡｜%s\n\n- 场景：%s\n- 角色：%s\n- 使命：推进「%s」；先读当前交接，再按需查索引与经验。\n- 边界：只做本场景授权内的事；未经主代理验收不得写入长期记忆。\n" % (title, scene_id, role, title)
        write_text_atomic(scene_dir / "identity.md", identity)
        memory = (
            "# 项目记忆｜%s\n\n## 当前交接（≤4KB）\n%s\n%s\n%s\n\n"
            "## 长期事实\n（只写已验证、跨会话仍有用的项目事实；细节放文档并登记到 index.md。）\n"
        ) % (title, HANDOFF_START, "尚未交接：写清目标、已做、下一步、证据。", HANDOFF_END)
        write_text_atomic(scene_dir / "memory.md", memory)
        self.refresh_index(scene_id)
        if activate or self.active_scene() is None:
            self.set_active(scene_id)
        return scene_dir

    def set_active(self, scene_id):
        self.require_scene(scene_id)
        self.ensure()
        state = read_json(self.state_path, {})
        state["active_scene"] = scene_id
        state["updated_at"] = now_iso()
        write_json(self.state_path, state)

    def list_scenes(self):
        rows = []
        for scene_id in self.scene_ids():
            scene_dir = self.scenes_dir / scene_id
            memory_path = scene_dir / "memory.md"
            memory_bytes = memory_path.stat().st_size if memory_path.exists() else 0
            try:
                handoff_bytes = byte_len(self.extract_handoff(memory_path.read_text(encoding="utf-8")))
            except (OSError, WBError):
                handoff_bytes = -1
            rows.append({"id": scene_id, "title": self.scene_title(scene_id), "memory_bytes": memory_bytes,
                         "handoff_bytes": handoff_bytes, "active": scene_id == self.active_scene()})
        return rows

    @staticmethod
    def extract_handoff(memory_text):
        if HANDOFF_START not in memory_text or HANDOFF_END not in memory_text:
            raise WBError("memory.md 缺少 HANDOFF 标记，无法定位当前交接。")
        start_marker = memory_text.index(HANDOFF_START) + len(HANDOFF_START)
        end = memory_text.find(HANDOFF_END, start_marker)
        if end < 0 or end <= start_marker:
            raise WBError("memory.md 的 HANDOFF 标记顺序无效（结束标记须在开始标记之后且内容非空）。")
        start = start_marker
        return memory_text[start:end].strip()

    def set_handoff(self, scene_id, text):
        scene_id = scene_id or self.active_scene()
        if not scene_id:
            raise WBError("没有活动场景；请指定场景或先 wb.py scene new。")
        scene_dir = self.require_scene(scene_id)
        text = str(text).replace("\r\n", "\n").strip()
        if not text:
            raise WBError("交接内容不能为空。")
        limit = self.limits["handoff_bytes"]
        size = byte_len(text)
        if size > limit:
            raise WBError("当前交接 %d 字节，超过红线 %d 字节；请只保留进度、下一步、关键证据。" % (size, limit))
        if HANDOFF_START in text or HANDOFF_END in text:
            raise WBError("交接正文不能包含 HANDOFF 标记。")
        path = scene_dir / "memory.md"
        memory = path.read_text(encoding="utf-8")
        self.extract_handoff(memory)
        pattern = re.compile(re.escape(HANDOFF_START) + r".*?" + re.escape(HANDOFF_END), re.S)
        memory = pattern.sub(lambda _m: HANDOFF_START + "\n" + text + "\n" + HANDOFF_END, memory, count=1)
        write_text_atomic(path, memory)
        self.refresh_index(scene_id)
        return {"scene": scene_id, "handoff_bytes": size, "memory_bytes": byte_len(memory)}

    def archive_scene(self, scene_id, keep=""):
        scene_dir = self.require_scene(scene_id)
        path = scene_dir / "memory.md"
        old = path.read_text(encoding="utf-8")
        handoff = self.extract_handoff(old)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
        archive_path = scene_dir / "archive" / ("memory-%s.md" % stamp)
        write_text_atomic(archive_path, old)
        keep = str(keep or "").strip()
        if not keep:
            keep = "旧记忆已完整归档到 archive/%s；需要细节时按索引定点查阅，不整读。" % archive_path.name
        title = self.scene_title(scene_id)
        memory = (
            "# 项目记忆｜%s\n\n## 当前交接（≤4KB）\n%s\n%s\n%s\n\n"
            "## 长期事实（压缩后）\n%s\n\n> 归档：archive/%s\n"
        ) % (title, HANDOFF_START, handoff, HANDOFF_END, keep, archive_path.name)
        if byte_len(memory) > self.limits["memory_bytes"]:
            raise WBError("压缩后仍超过主记忆红线；请缩短 --keep 摘要。")
        write_text_atomic(path, memory)
        self.refresh_index(scene_id)
        return {"scene": scene_id, "archive": str(archive_path), "memory_bytes": byte_len(memory)}

    # ---------------- progressive-disclosure index ----------------
    def _scene_files(self, scene_dir):
        skip = {"index.md", "index.json"}
        for path in sorted(scene_dir.rglob("*")):
            if not path.is_file():
                continue
            rel = path.relative_to(scene_dir)
            if any(part in {"archive", "__pycache__", ".git"} or part.startswith(".") for part in rel.parts):
                continue
            if path.name in skip or path.name.endswith(".tmp"):
                continue
            yield path, rel

    @staticmethod
    def _brief_title(path):
        try:
            raw = path.read_bytes()[:8192]
            if b"\x00" in raw:
                return "（二进制文件）"
            text = raw.decode("utf-8", errors="replace")
        except OSError:
            return "（不可读）"
        for line in text.splitlines():
            match = re.match(r"^\s{0,3}#{1,6}\s+(.+?)\s*$", line)
            if match:
                return match.group(1)[:72]
        for line in text.splitlines():
            if line.strip():
                return line.strip()[:72]
        return ""

    def refresh_index(self, scene_id):
        scene_dir = self.require_scene(scene_id)
        entries = {}
        for path, rel in self._scene_files(scene_dir):
            try:
                stat = path.stat()
            except OSError:
                continue
            entries[rel.as_posix()] = {"size": stat.st_size, "mtime_ns": stat.st_mtime_ns, "title": self._brief_title(path)}
        write_json(scene_dir / "index.json", {"generated_at": now_iso(), "files": entries})
        lines = ["# 场景索引｜%s" % self.scene_title(scene_id), "",
                 "> 目录地图，不是阅读清单。只按需打开命中的文件，不要整读整个场景。", "",
                 "| 文件 | 字节 | 标题 / 首行 |", "| --- | ---: | --- |"]
        for rel in sorted(entries):
            item = entries[rel]
            title = item["title"].replace("|", "／").replace("\n", " ")
            lines.append("| %s | %d | %s |" % (rel, item["size"], title))
        write_text_atomic(scene_dir / "index.md", "\n".join(lines) + "\n")
        return len(entries)

    def index_stale(self, scene_id):
        scene_dir = self.require_scene(scene_id)
        meta_path = scene_dir / "index.json"
        if not meta_path.exists() or not (scene_dir / "index.md").exists():
            return ["索引尚未建立"]
        meta = read_json(meta_path, {})
        recorded = meta.get("files", {})
        current = {}
        for path, rel in self._scene_files(scene_dir):
            stat = path.stat()
            current[rel.as_posix()] = {"size": stat.st_size, "mtime_ns": stat.st_mtime_ns}
        issues = []
        for rel in sorted(set(current) - set(recorded)):
            issues.append("新文件 " + rel)
        for rel in sorted(set(recorded) - set(current)):
            issues.append("缺少 " + rel)
        for rel in sorted(set(current) & set(recorded)):
            if any(current[rel][k] != recorded[rel].get(k) for k in ("size", "mtime_ns")):
                issues.append("已变化 " + rel)
        return issues

    def find_files(self, query, scene_id=None, limit=8):
        scene_id = scene_id or self.active_scene()
        scene_dir = self.require_scene(scene_id)
        meta_path = scene_dir / "index.json"
        if not meta_path.exists():
            raise WBError("尚未建立索引；先运行 wb.py index。")
        features = text_features(query)
        scored = []
        for rel, item in read_json(meta_path, {}).get("files", {}).items():
            title_features = text_features(item.get("title", ""))
            path_features = text_features(rel)
            score = 3 * len(features & title_features) + len(features & path_features)
            if score:
                scored.append((score, rel, item))
        scored.sort(key=lambda x: (-x[0], x[1]))
        results = [{"path": rel, "score": score, "size": item.get("size"), "title": item.get("title", "")} for score, rel, item in scored[:limit]]
        return {"scene": scene_id, "stale": bool(self.index_stale(scene_id)), "query": query, "results": results}

    # ---------------- experience ledger: verified lessons only ----------------
    def _read_ledger(self):
        active, order, retired, errors = {}, [], set(), []
        if not self.ledger_path.exists():
            return active, order, retired, errors
        for lineno, line in enumerate(self.ledger_path.read_text(encoding="utf-8").splitlines(), 1):
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                errors.append("第 %d 行不是合法 JSON" % lineno)
                continue
            if not isinstance(obj, dict):
                errors.append("第 %d 行不是对象" % lineno)
                continue
            if obj.get("type") == "retire":
                retired.add(obj.get("target"))
                continue
            missing = [key for key in ("id", "scope", "title", "lesson", "created_at") if not obj.get(key)]
            if missing:
                errors.append("第 %d 行缺字段 %s" % (lineno, ",".join(missing)))
                continue
            if obj["id"] in active:
                errors.append("经验 id 重复：" + obj["id"])
                continue
            active[obj["id"]] = obj
            order.append(obj["id"])
        return active, order, retired, errors

    def active_experiences(self):
        active, order, retired, _errors = self._read_ledger()
        return [active[i] for i in order if i not in retired]

    def usage(self):
        return read_json(self.usage_path, {})

    def add_experience(self, scope, title, lesson, when="", evidence="", source="lead"):
        self.ensure()
        scope = (scope or "global").strip().lower()
        if not re.match(r"^[a-z0-9][a-z0-9_-]{0,31}$", scope):
            raise WBError("scope 只能用小写字母、数字、下划线或连字符（例如 global 或场景 id）。")
        title = clean_one_line(title, int(self.limits["experience_title_chars"]))
        lesson = clean_one_line(lesson, int(self.limits["experience_lesson_chars"]))
        when = clean_one_line(when, 300)
        evidence = clean_one_line(evidence, 500)
        if not title or not lesson:
            raise WBError("经验需要标题和可执行规则。")
        active, order, retired, _errors = self._read_ledger()
        norm_title = re.sub(r"\W+", "", title.lower())
        for existing in active.values():
            if existing["id"] in retired:
                continue
            if existing["scope"] == scope and re.sub(r"\W+", "", existing["title"].lower()) == norm_title:
                return existing, False
        max_no = 0
        for exp_id in active:
            match = re.match(r"^exp-(\d+)$", exp_id)
            if match:
                max_no = max(max_no, int(match.group(1)))
        entry = {"id": "exp-%04d" % (max_no + 1), "created_at": now_iso(), "scope": scope, "title": title,
                 "when": when, "lesson": lesson, "evidence": evidence, "source": source, "status": "verified"}
        self.ledger_path.parent.mkdir(parents=True, exist_ok=True)
        with self.ledger_path.open("a", encoding="utf-8", newline="\n") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
        return entry, True

    def retire_experience(self, exp_id, reason=""):
        self.ensure()
        active, _order, _retired, _errors = self._read_ledger()
        if exp_id not in active:
            raise WBError("没有可退役的经验：" + exp_id)
        record = {"type": "retire", "target": exp_id, "retired_at": now_iso(), "reason": clean_one_line(reason, 160)}
        with self.ledger_path.open("a", encoding="utf-8", newline="\n") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        return record

    def search_experiences(self, query, scope=None, limit=5, record_hits=True):
        features = text_features(query)
        scored = []
        for entry in self.active_experiences():
            if scope and entry["scope"] != scope:
                continue
            score = 0.0
            weights = (("title", 3.0), ("when", 2.0), ("lesson", 1.0), ("evidence", 0.5))
            for key, weight in weights:
                score += weight * len(features & text_features(entry.get(key, "")))
            if entry["scope"] in query.lower():
                score += 1.5
            if score > 0:
                scored.append((score, entry))
        scored.sort(key=lambda pair: (-pair[0], pair[1]["id"]))
        selected = scored[:max(1, int(limit))]
        if record_hits and selected:
            usage = self.usage()
            stamp = now_iso()
            for _score, entry in selected:
                stat = usage.setdefault(entry["id"], {"hits": 0, "last_hit": None})
                stat["hits"] = int(stat.get("hits", 0)) + 1
                stat["last_hit"] = stamp
            write_json(self.usage_path, usage)
        return [(score, entry) for score, entry in selected]

    # ---------------- health: deterministic, no model calls ----------------
    def build_health(self):
        checks = []
        limits = self.limits

        def add(name, issues, ok_detail):
            checks.append({"name": name, "ok": not issues, "detail": "；".join(issues) if issues else ok_detail})

        constitution = self.workspace / "AGENTS.md"
        issues = []
        if not constitution.is_file():
            issues.append("缺少 AGENTS.md")
        else:
            size = constitution.stat().st_size
            if size > limits["constitution_bytes"]:
                issues.append("常驻宪法 %d 字节，超过 %d 字节红线" % (size, limits["constitution_bytes"]))
        add("宪法", issues, "AGENTS.md %d/%d 字节" % (constitution.stat().st_size if constitution.is_file() else 0, limits["constitution_bytes"]))

        scenes = self.scene_ids()
        issues = []
        if not scenes:
            issues.append("还没有场景")
        active = self.active_scene()
        if scenes and not active:
            issues.append("场景表没有有效活动场景")
        for scene_id in scenes:
            identity = self.scenes_dir / scene_id / "identity.md"
            if not identity.is_file() or not identity.read_text(encoding="utf-8").strip():
                issues.append("%s 缺身份卡" % scene_id)
        add("场景表与身份卡", issues, "%d 个场景，活动场景 %s，身份卡齐全" % (len(scenes), active or "无"))

        issues = []
        details = []
        for scene_id in scenes:
            try:
                text = (self.scenes_dir / scene_id / "memory.md").read_text(encoding="utf-8")
                handoff = self.extract_handoff(text)
                size = byte_len(handoff)
                details.append("%s %d/%d 字节" % (scene_id, size, limits["handoff_bytes"]))
                if size > limits["handoff_bytes"]:
                    issues.append("%s 当前交接 %d 字节超过 %d" % (scene_id, size, limits["handoff_bytes"]))
                if "尚未交接" in handoff:
                    issues.append("%s 尚未填写当前交接" % scene_id)
            except (OSError, WBError) as exc:
                issues.append("%s：%s" % (scene_id, exc))
        add("当前交接", issues, "；".join(details) if details else "无场景")

        issues, details = [], []
        for scene_id in scenes:
            path = self.scenes_dir / scene_id / "memory.md"
            if not path.exists():
                issues.append("%s 缺 memory.md" % scene_id)
                continue
            size = path.stat().st_size
            details.append("%s %d/%d 字节" % (scene_id, size, limits["memory_bytes"]))
            if size > limits["memory_bytes"]:
                issues.append("%s 主记忆 %d 字节超过 %d，先归档压缩" % (scene_id, size, limits["memory_bytes"]))
        add("主记忆红线", issues, "；".join(details) if details else "无场景")

        issues, details = [], []
        for scene_id in scenes:
            stale = self.index_stale(scene_id)
            if stale:
                issues.append("%s：%s" % (scene_id, "，".join(stale[:4]) + (" 等" if len(stale) > 4 else "")))
            else:
                count = len(read_json(self.scenes_dir / scene_id / "index.json", {}).get("files", {}))
                details.append("%s %d 条" % (scene_id, count))
        add("记忆索引", issues, "索引新鲜：" + ("、".join(details) if details else "无场景"))

        active_exp, _order, retired, errors = self._read_ledger()
        live = [e for i, e in active_exp.items() if i not in retired]
        add("经验账本", errors, "%d 条已验证经验，%d 条已退役" % (len(live), len(retired)))

        skill = self.workspace / ".dsh" / "skills" / "lean-workbench" / "SKILL.md"
        issues = []
        if not skill.is_file():
            issues.append("缺少按需技能 lean-workbench")
        else:
            text = skill.read_text(encoding="utf-8")
            match = re.match(r"^---\s*\n(.*?)\n---\s*\n", text, re.S)
            if not match:
                issues.append("SKILL.md 缺 frontmatter")
            else:
                front = match.group(1)
                name = re.search(r"^name:\s*(.+)$", front, re.M)
                desc = re.search(r"^description:\s*(.+)$", front, re.M)
                if not name or name.group(1).strip() != "lean-workbench":
                    issues.append("技能 name 应为 lean-workbench")
                if not desc or not desc.group(1).strip():
                    issues.append("技能缺 description")
                elif len(desc.group(1).strip()) > 200:
                    issues.append("技能目录描述过长，增加每轮固定开销")
        add("按需技能", issues, "lean-workbench 可用，目录仅一行描述")

        issues, details = [], []
        text_workers = [p for p in self.cfg.get("workers", {}).get("text", []) if p.get("enabled", True)]
        fixed = [p for p in text_workers if not p.get("optional")]
        for provider in fixed:
            kind = provider.get("type")
            if kind == "local-llama":
                script = self.root / provider.get("script", "tools/local_llm.py")
                py = Path(os.environ.get("WB_LOCAL_LLM_PYTHON") or provider.get("python") or "")
                model_path = self._local_model_path(provider)
                if not script.is_file():
                    issues.append("%s 推理脚本缺失" % provider.get("id", "?"))
                elif not (self.workspace / ".tools" / "llm" / "llama_cpp").exists():
                    issues.append("llama-cpp-python 未安装到 .tools/llm")
                elif not model_path.is_file():
                    issues.append("%s 本地模型文件缺失" % provider.get("id", "?"))
                elif not py.exists():
                    issues.append("本地模型 Python 运行时不存在")
                else:
                    details.append("%s 就绪" % provider.get("label", provider.get("id", "本地模型")))
            elif kind == "doubao-desktop":
                script = self.root / provider.get("script", "tools/doubao_desktop.mjs")
                if not script.is_file() or not Path(provider.get("node", "")).is_file():
                    issues.append("%s 需要可用的 Node 与桌面工作桥脚本" % provider.get("id", "?"))
                else:
                    details.append("%s 桥接脚本与 Node 就绪（需已登录桌面工作运行；按需确认，不自动批准）" % provider.get("label", provider.get("id", "豆包桌面")))
            elif kind == "deepseek-web":
                script = self.root / provider.get("script", "tools/deepseek_web.mjs")
                if not script.is_file() or not Path(provider.get("node", "")).is_file():
                    issues.append("%s 需要可用的 Node 与网页工作线程脚本" % provider.get("id", "?"))
                else:
                    details.append("%s 脚本与 Node 就绪（已登录网页通道）" % provider.get("label", provider.get("id", "DeepSeek网页版")))
            elif kind == "pollinations-text":
                if not provider.get("base_url") or not provider.get("model"):
                    issues.append("%s 配置不完整" % provider.get("id", "?"))
                else:
                    details.append("%s 已配置（匿名远端可能有额度限制）" % provider.get("id", "?"))
            elif not (provider.get("base_url") or provider.get("base_url_env")) or not (provider.get("model") or provider.get("model_env")):
                issues.append("%s 配置不完整" % provider.get("id", "?"))
            else:
                details.append("%s 已配置" % provider.get("id", "?"))
        if not fixed:
            issues.append("没有启用的文本工人")
        elif not details:
            issues.append("文本工人不可用")
        asr = self.cfg.get("workers", {}).get("asr", {})
        script = self.root / asr.get("script", "tools/asr.py")
        model_dir = Path(os.environ.get("SENSEVOICE_MODEL_DIR") or asr.get("model_dir", ""))
        asr_python = Path(os.environ.get("WB_ASR_PYTHON") or asr.get("python", ""))
        if not asr.get("enabled") or not script.is_file():
            issues.append("本地 ASR 脚本缺失")
        elif not model_dir.exists():
            issues.append("SenseVoice 模型目录不存在")
        elif not (self.workspace / ".tools" / "asr" / "sherpa_onnx").exists():
            issues.append("ASR 依赖未安装到 .tools/asr")
        elif not asr_python.exists():
            issues.append("ASR 的 Python 运行时不存在")
        else:
            details.append("本地 SenseVoice 就绪")
        add("外挂配置", issues, "，".join(details))

        result = {"at": now_iso(), "ok": all(c["ok"] for c in checks), "passed": sum(1 for c in checks if c["ok"]),
                  "total": len(checks), "checks": checks}
        try:
            write_json(self.data / "reports" / "latest-health.json", result)
        except OSError:
            pass
        return result


# ---------------- T1: free text workers are rate-limited draft producers ----------------
    def _local_model_path(self, provider):
        raw = os.environ.get("WB_LOCAL_MODEL") or provider.get("model_path", "")
        path = Path(raw)
        return path if path.is_absolute() else (self.workspace / path)

    def provider_available(self, provider):
        if not provider.get("enabled", True):
            return False
        if provider.get("type") in ("deepseek-web", "doubao-desktop"):
            node = Path(provider.get("node", ""))
            default_script = "tools/deepseek_web.mjs" if provider.get("type") == "deepseek-web" else "tools/doubao_desktop.mjs"
            script = self.root / provider.get("script", default_script)
            return bool(script.is_file() and node.is_file())
        if provider.get("type") == "local-llama":
            script = self.root / provider.get("script", "tools/local_llm.py")
            python = Path(os.environ.get("WB_LOCAL_LLM_PYTHON") or provider.get("python") or sys.executable)
            runtime = self.workspace / ".tools" / "llm" / "llama_cpp"
            return bool(script.is_file() and python.exists() and runtime.exists() and self._local_model_path(provider).is_file())
        if provider.get("optional"):
            return bool(os.environ.get(provider.get("base_url_env", ""), "") and os.environ.get(provider.get("model_env", ""), ""))
        return bool(provider.get("base_url") and provider.get("model"))

    def _run_local_llm(self, provider, prompt, system, max_tokens, timeout):
        script = self.root / provider.get("script", "tools/local_llm.py")
        python = Path(os.environ.get("WB_LOCAL_LLM_PYTHON") or provider.get("python") or sys.executable)
        if not python.exists():
            python = Path(sys.executable)
        job = {"model_path": str(self._local_model_path(provider)), "prompt": prompt, "system": system or "", "max_tokens": int(max_tokens),
               "n_ctx": int(provider.get("n_ctx", 2048)), "threads": int(provider.get("threads", 4)), "temperature": 0.2}
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"
        try:
            proc = subprocess.run([str(python), str(script)], input=json.dumps(job, ensure_ascii=False), capture_output=True, text=True,
                                  encoding="utf-8", errors="replace", env=env, timeout=timeout)
        except subprocess.TimeoutExpired:
            raise WBError("本地模型推理超时（%ss）" % timeout)
        except OSError as exc:
            raise WBError("无法启动本地模型：%s" % exc)
        lines = [line for line in proc.stdout.splitlines() if line.strip()]
        data = None
        for line in reversed(lines):
            try:
                data = json.loads(line)
                break
            except ValueError:
                continue
        if not isinstance(data, dict):
            tail = (proc.stderr or proc.stdout or "").strip()[-300:]
            raise WBError("本地模型没有返回 JSON（exit %d）：%s" % (proc.returncode, tail))
        if data.get("error") or proc.returncode != 0:
            raise WBError(str(data.get("error") or "本地模型异常退出"))
        data["content"] = str(data.get("content", "")).strip()
        return data

    def _run_deepseek_web(self, provider, prompt, system, timeout):
        script = self.root / provider.get("script", "tools/deepseek_web.mjs")
        node = Path(provider.get("node", ""))
        if not script.is_file() or not node.is_file():
            raise WBError("DeepSeek 网页工作线程缺少脚本或 Node")
        combined = ((str(system).strip() + chr(10) + chr(10)) if system else "") + prompt
        env = dict(os.environ); env["PYTHONIOENCODING"] = "utf-8"
        try:
            proc = subprocess.run([str(node), str(script), "--timeout-ms", str(int(timeout * 1000))], input=combined, capture_output=True, text=True, encoding="utf-8", errors="replace", env=env, timeout=timeout + 45)
        except subprocess.TimeoutExpired:
            raise WBError("DeepSeek 网页启动或答复超时（含专用 Edge 冷启动宽限 45 秒）")
        except OSError as exc:
            raise WBError("无法启动 DeepSeek 网页工作线程：%s" % exc)
        lines = [line for line in (proc.stdout or "").splitlines() if line.strip()]
        data = None
        for line in reversed(lines):
            try:
                data = json.loads(line); break
            except ValueError:
                continue
        if not isinstance(data, dict):
            raise WBError("DeepSeek 网页工作线程无 JSON（exit %s）：%s" % (proc.returncode, (proc.stderr or proc.stdout or "")[-220:]))
        if not data.get("ok") or proc.returncode != 0:
            raise WBError(str(data.get("error") or "DeepSeek 网页调用失败"))
        text = str(data.get("text", "")).strip()
        if not text:
            raise WBError("DeepSeek 网页返回空内容")
        return {"content": text, "usage": {}, "latency_ms": data.get("ms"), "url": data.get("url") or ""}

    def _run_doubao_desktop(self, provider, prompt, system, timeout):
        script = self.root / provider.get("script", "tools/doubao_desktop.mjs")
        node = Path(provider.get("node", ""))
        if not script.is_file() or not node.is_file():
            raise WBError("豆包桌面工作桥缺少脚本或 Node")
        combined = ((str(system).strip() + chr(10) + chr(10)) if system else "") + prompt
        env = dict(os.environ); env["PYTHONIOENCODING"] = "utf-8"
        # The bridge auto-starts the Doubao desktop app on a real request. A cold launch / CDP
        # hydration is infrastructure time separate from the desktop task's own timeout.
        if provider.get("exePath"):
            env["DOUBAO_EXE"] = str(provider["exePath"])
        if provider.get("autoStart") is False:
            env["DOUBAO_AUTO_START"] = "0"
        if provider.get("restartExisting") is True:
            env["DOUBAO_RESTART_EXISTING"] = "1"
        elif provider.get("restartExisting") is False:
            env.pop("DOUBAO_RESTART_EXISTING", None)
        if provider.get("startTimeoutMs"):
            env["DOUBAO_START_TIMEOUT_MS"] = str(int(provider["startTimeoutMs"]))
        try:
            proc = subprocess.run([str(node), str(script), "--timeout-ms", str(int(timeout * 1000))], input=combined, capture_output=True, text=True, encoding="utf-8", errors="replace", env=env, timeout=timeout + 80)
        except subprocess.TimeoutExpired:
            raise WBError("等待豆包桌面工作桥超时；桌面任务可能仍在运行，不要并发改同一文件")
        except OSError as exc:
            raise WBError("无法启动豆包桌面工作桥：%s" % exc)
        lines = [line for line in (proc.stdout or "").splitlines() if line.strip()]
        data = None
        for line in reversed(lines):
            try:
                data = json.loads(line); break
            except ValueError:
                continue
        if not isinstance(data, dict):
            raise WBError("豆包桌面工作桥无 JSON（exit %s）：%s" % (proc.returncode, (proc.stderr or proc.stdout or "")[-220:]))
        if not data.get("ok") or proc.returncode != 0:
            extra = ""
            if data.get("needsHuman"): extra += "（等待用户授权，任务可能仍在运行）"
            if data.get("stillRunning"): extra += "（仍在运行，勿并发修改）"
            # Preserve the bridge's needsLogin message verbatim so CLI/API callers can tell the user to log in.
            raise WBError(str(data.get("error") or "豆包桌面调用失败") + extra)
        text = str(data.get("text", "")).strip()
        if not text:
            raise WBError("豆包桌面没有回传最终正文")
        return {"content": text, "usage": {}, "latency_ms": data.get("ms"), "href": data.get("href") or "", "desktop": True}

    def resolve_provider(self, provider):
        resolved = dict(provider)
        if provider.get("base_url_env"):
            resolved["base_url"] = os.environ.get(provider["base_url_env"], "")
        if provider.get("model_env"):
            resolved["model"] = os.environ.get(provider["model_env"], "")
        key_env = provider.get("api_key_env")
        resolved["_api_key"] = os.environ.get(key_env, "") if key_env else ""
        if not resolved["_api_key"] and provider.get("api_key_ref"):
            try:
                resolved["_api_key"] = get_secret(self.data, provider["api_key_ref"])
            except VaultError as exc:
                raise WBError(str(exc))
        return resolved

    def text_providers(self, only_available=False):
        providers = self.cfg.get("workers", {}).get("text", [])
        return [p for p in providers if self.provider_available(p)] if only_available else providers

    def worker_status(self, provider):
        state = read_json(self.worker_state_path, {}).get(provider["id"], {})
        now = time.time()
        last = float(state.get("last_attempt") or 0)
        remaining = max(0, int(provider.get("cooldown_seconds", 0) - (now - last) + 0.999)) if last else 0
        return state, remaining

    def _http_post_json(self, url, payload, headers, timeout):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read()

    def _http_get_text(self, url, headers, timeout):
        request = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read()

    @staticmethod
    def _remote_error(raw, status):
        text = raw.decode("utf-8", errors="replace")
        try:
            body = json.loads(text)
            error = body.get("error")
            if isinstance(error, dict):
                message = error.get("message") or str(error)
                if error.get("code"):
                    message = str(error["code"]) + " / " + message
            elif error:
                message = str(error)
            else:
                message = body.get("message") or text
        except ValueError:
            message = text
        return ("HTTP %s: %s" % (status, message or "无错误详情"))[:500]

    def ask_worker(self, prompt, provider_id=None, system=None, max_tokens=None, out_path=None, wait=False, timeout=None):
        prompt = (prompt or "").strip()
        if not prompt:
            raise WBError("工人提示词为空。")
        if len(prompt) > 12000:
            raise WBError("提示词 %d 字符，超过 12000；原始长文留在文件里，只派发必要片段。" % len(prompt))
        providers = self.text_providers(only_available=True)
        if provider_id:
            providers = [p for p in providers if p["id"] == provider_id]
        if not providers:
            raise WBError("没有可用的免费文本工人；检查 config.json，或设置 WB_FREE_BASE_URL / WB_FREE_MODEL（以及需要时的 WB_FREE_API_KEY）。")
        provider = self.resolve_provider(providers[0])
        cooldown = float(provider.get("cooldown_seconds", 0))
        state_all = read_json(self.worker_state_path, {})
        pstate = state_all.setdefault(provider["id"], {})
        now = time.time()
        last = float(pstate.get("last_attempt") or 0)
        remaining = max(0, int(cooldown - (now - last) + 0.999)) if last else 0
        if remaining > 0 and not wait:
            raise WBError("免费工人 %s 冷却中，约需 %ds；不要连点。先用零 token 工具，或明确值得时稍后重试；不静默改由主模型硬做。" % (provider["id"], remaining))
        if remaining > 0:
            if remaining > 180:
                raise WBError("冷却时间异常（%ds），拒绝长睡；请稍后手动重试或降级。" % remaining)
            time.sleep(remaining + 0.2)
        now = time.time()
        day = time.strftime("%Y-%m-%d", time.gmtime(now))
        if pstate.get("day") != day:
            pstate["day"] = day
            pstate["day_calls"] = 0
        limit = int(provider.get("daily_call_limit", 12))
        if int(pstate.get("day_calls", 0)) >= limit:
            raise WBError("免费工人 %s 今日已调用 %d 次，达到上限；改用零 token 工具/主代理。" % (provider["id"], limit))
        pstate["day_calls"] = int(pstate.get("day_calls", 0)) + 1
        pstate["last_attempt"] = now
        pstate["last_model"] = provider.get("model")
        max_allowed = int(provider.get("max_tokens", 900))
        chosen_tokens = min(int(max_tokens or max_allowed), max_allowed)
        chosen_tokens = max(16, chosen_tokens)
        chosen_timeout = float(timeout or provider.get("timeout_seconds", 60))
        prompt_limit = int(provider.get("max_prompt_chars", 12000))
        if len(prompt) + len(system or "") > prompt_limit:
            raise WBError("该工人的提示词+系统约束共 %d 字符，超过上限 %d；先把资料用 T0 工具压成必要片段。" % (len(prompt) + len(system or ""), prompt_limit))
        messages = []
        if system:
            messages.append({"role": "system", "content": str(system)})
        messages.append({"role": "user", "content": prompt})
        payload = {"model": provider["model"], "messages": messages, "max_tokens": chosen_tokens, "temperature": 0.2}
        headers = {"Content-Type": "application/json", "Accept": "application/json", "User-Agent": "DSH-Lean-Workbench/1.0"}
        if provider.get("_api_key"):
            headers["Authorization"] = "Bearer " + provider["_api_key"]
        started = time.time()
        status = None
        raw = b""
        content = ""
        usage = {}
        error = None
        try:
            if provider.get("type") == "deepseek-web":
                result = self._run_deepseek_web(provider, prompt, system, chosen_timeout)
                content = result["content"]; usage = result.get("usage") or {}
            elif provider.get("type") == "doubao-desktop":
                result = self._run_doubao_desktop(provider, prompt, system, chosen_timeout)
                content = result["content"]; usage = result.get("usage") or {}
            elif provider.get("type") == "local-llama":
                local = self._run_local_llm(provider, prompt, system, chosen_tokens, chosen_timeout)
                content = local["content"]
                usage = local.get("usage") if isinstance(local.get("usage"), dict) else {}
                if not content:
                    error = "本地模型返回空内容"
            elif provider.get("type") == "pollinations-text":
                # The anonymous plain-text route works without a model/query string; explicit model aliases currently fail upstream.
                combined = ((str(system).strip() + chr(10) + chr(10)) if system else "") + prompt
                url = provider["base_url"].rstrip("/") + "/" + urllib.parse.quote(combined, safe="")
                status, raw = self._http_get_text(url, {"Accept": "text/plain", "User-Agent": "DSH-Lean-Workbench/1.0"}, chosen_timeout)
                if status >= 400:
                    error = self._remote_error(raw, status)
                else:
                    content = raw.decode("utf-8", errors="replace").strip()
                    if not content:
                        error = "响应正文为空"
            else:
                status, raw = self._http_post_json(provider["base_url"], payload, headers, chosen_timeout)
                if status >= 400:
                    error = self._remote_error(raw, status)
                else:
                    try:
                        body = json.loads(raw.decode("utf-8"))
                    except ValueError:
                        body = None
                        error = "响应不是 JSON：" + raw.decode("utf-8", errors="replace")[:300]
                    if body is not None:
                        choices = body.get("choices") or []
                        if choices:
                            message = choices[0].get("message") or {}
                            content = message.get("content") or ""
                            if isinstance(content, list):
                                content = "".join(part.get("text", "") if isinstance(part, dict) else str(part) for part in content)
                            content = str(content).strip()
                        if not content and not error:
                            error = "响应中没有 choices/message/content"
                        usage = body.get("usage") if isinstance(body.get("usage"), dict) else {}
        except WBError as exc:
            error = "本地模型：" + str(exc)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            error = "网络/超时：%s" % exc
        elapsed_ms = int((time.time() - started) * 1000)
        if error:
            pstate["last_error"] = error
            pstate["last_error_at"] = now_iso()
            pstate["last_success"] = pstate.get("last_success")
        else:
            pstate["last_success"] = now_iso()
            pstate["last_latency_ms"] = elapsed_ms
            pstate["last_output_chars"] = len(content)
            pstate.pop("last_error", None)
            pstate.pop("last_error_at", None)
        write_json(self.worker_state_path, state_all)
        record = {"at": now_iso(), "provider": provider["id"], "model": provider.get("model"), "status": "ok" if not error else "error",
                  "latency_ms": elapsed_ms, "prompt_chars": len(prompt), "output_chars": len(content), "usage": usage,
                  "error": error, "out": str(out_path) if out_path else None}
        self.worker_log_path.parent.mkdir(parents=True, exist_ok=True)
        with self.worker_log_path.open("a", encoding="utf-8", newline="\n") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        if error:
            lowered = error.lower()
            if any(word in lowered for word in ("402", "429", "free_limit", "rate limit", "quota", "insufficient", "balance", "unauthorized", "401", "403")):
                raise WBError("免费工人 %s 额度/限频/鉴权失败，已硬停，不自动重试：%s。改用零 token 工具或如实告知额度问题，不静默改由付费主模型。" % (provider["id"], error))
            raise WBError("免费工人 %s 调用失败，已停止，不自动重试：%s" % (provider["id"], error))
        if out_path:
            target = Path(out_path)
            if not target.is_absolute():
                target = Path.cwd() / target
            write_text_atomic(target, content + "\n")
        return {"provider": provider["id"], "model": provider.get("model"), "content": content, "out": str(out_path) if out_path else None,
                "latency_ms": elapsed_ms, "chars": len(content), "usage": usage}

    # ---------------- zero-token local ASR wrapper ----------------
    def run_asr(self, input_path, out_path=None, start=None, end=None, chunk_seconds=None, language=None):
        asr = self.cfg.get("workers", {}).get("asr", {})
        if not asr.get("enabled", True):
            raise WBError("本地 ASR 已禁用。")
        source = Path(input_path)
        if not source.is_file():
            raise WBError("音频/视频文件不存在：" + str(input_path))
        script = Path(asr.get("script", "tools/asr.py"))
        if not script.is_absolute():
            script = self.root / script
        python = Path(os.environ.get("WB_ASR_PYTHON") or asr.get("python") or sys.executable)
        if not script.is_file():
            raise WBError("缺少 ASR 脚本：" + str(script))
        if not python.exists():
            python = Path(sys.executable)
        model_dir = os.environ.get("SENSEVOICE_MODEL_DIR") or asr.get("model_dir")
        if not model_dir or not Path(model_dir).exists():
            raise WBError("SenseVoice 模型目录不存在；设置 SENSEVOICE_MODEL_DIR 或检查 config.json。")
        if out_path is None:
            out_path = str(source.with_suffix(".transcript.txt"))
        command = [str(python), str(script), str(source), "--model-dir", str(model_dir), "--out", str(out_path),
                   "--chunk-seconds", str(chunk_seconds or asr.get("chunk_seconds", 24)),
                   "--language", str(language or asr.get("language", "zh"))]
        if start is not None:
            command += ["--start", str(start)]
        if end is not None:
            command += ["--end", str(end)]
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"
        try:
            proc = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace", env=env)
        except OSError as exc:
            raise WBError("无法启动本地 ASR：%s" % exc)
        if proc.returncode != 0:
            tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-6:]
            raise WBError("本地 ASR 失败（exit %d）：%s" % (proc.returncode, " / ".join(tail)))
        lines = [line for line in proc.stdout.splitlines() if line.strip()]
        try:
            return json.loads(lines[-1])
        except (IndexError, ValueError):
            raise WBError("ASR 已结束但没有返回元数据：" + proc.stdout[-300:])


# ---------------- multilingual keyword features for local retrieval ----------------
def text_features(text):
    text = (text or "").lower()
    features = set()
    for token in re.findall(r"[a-z0-9][a-z0-9_.:+-]*", text):
        if len(token) >= 2:
            features.add(token)
    text = re.sub(r"[\u4e00-\u9fff]+", lambda m: m.group(0), text)
    for sequence in re.findall(r"[\u4e00-\u9fff]+", text):
        if len(sequence) == 1:
            features.add(sequence)
        else:
            for index in range(len(sequence) - 1):
                features.add(sequence[index:index + 2])
    return features


# ---------------- dashboard: a generated, dependency-free window into file state ----------------
DASHBOARD_CSS = """
:root{--bg:#07101c;--panel:rgba(15,27,45,.82);--line:rgba(148,180,214,.16);--ink:#e8f1fb;--muted:#8ba1b9;--mint:#5eead4;--sky:#60a5fa;--amber:#fbbf24;--rose:#fb7185;--violet:#a78bfa}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;color:var(--ink);font-family:"Microsoft YaHei UI","PingFang SC","Noto Sans SC",system-ui,sans-serif;background:radial-gradient(900px 500px at 8% -8%,rgba(94,234,212,.16),transparent 65%),radial-gradient(850px 520px at 100% 0,rgba(96,165,250,.15),transparent 62%),linear-gradient(180deg,#07101c 0%,#081321 55%,#060d17 100%);min-height:100vh}
body:before{content:"";position:fixed;inset:0;pointer-events:none;opacity:.38;background-image:linear-gradient(rgba(148,180,214,.05) 1px,transparent 1px),linear-gradient(90deg,rgba(148,180,214,.05) 1px,transparent 1px);background-size:44px 44px;mask-image:linear-gradient(180deg,#000,transparent 78%)}
.shell{max-width:1180px;margin:0 auto;padding:46px 24px 64px;position:relative}
.hero{padding:8px 2px 30px}
.eyebrow{display:inline-flex;align-items:center;gap:9px;color:var(--mint);font-size:12px;font-weight:700;letter-spacing:.16em}
.spark{width:8px;height:8px;border-radius:50%;background:var(--mint);box-shadow:0 0 18px var(--mint)}
h1{font-size:clamp(38px,6vw,68px);line-height:1.08;letter-spacing:-.045em;margin:20px 0 14px;font-weight:800}
h1 .accent{color:var(--mint);text-shadow:0 0 28px rgba(94,234,212,.42)}
.lead{max-width:720px;margin:0;color:#b8cae0;font-size:16px;line-height:1.8}
.pills{display:flex;flex-wrap:wrap;gap:10px;margin-top:24px}
.pill{display:inline-flex;align-items:center;gap:7px;padding:7px 13px;border:1px solid var(--line);border-radius:999px;background:rgba(10,21,36,.58);font-size:12px;color:#bfd0e4}
.pill.good{color:#9df3e4;border-color:rgba(94,234,212,.28);background:rgba(94,234,212,.07)}
.pill.bad{color:#ffc4cd;border-color:rgba(251,113,133,.32);background:rgba(251,113,133,.08)}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin:10px 0 34px}
.stat{background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:20px 20px 18px;min-height:132px;position:relative;overflow:hidden;backdrop-filter:blur(10px)}
.stat:after{content:"";position:absolute;right:-28px;top:-34px;width:100px;height:100px;border-radius:50%;background:radial-gradient(circle,rgba(94,234,212,.16),transparent 68%)}
.stat .label{font-size:12px;color:var(--muted);letter-spacing:.08em}
.stat .value{font-size:29px;line-height:1.15;font-weight:750;margin:13px 0 6px;letter-spacing:-.02em;overflow-wrap:anywhere}
.stat .hint{font-size:12px;color:#8fa8c2}
.stat.teal .value{color:var(--mint)}.stat.blue .value{color:#93c5fd}.stat.violet .value{color:#c4b5fd}.stat.amber .value{color:#fde68a}
section{margin-top:34px}
.section-head{display:flex;align-items:baseline;gap:13px;margin:0 2px 15px}
.section-head h2{font-size:21px;margin:0;letter-spacing:.01em}
.section-head span{font-size:12px;color:var(--muted)}
.scene-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(330px,1fr));gap:16px}
.scene{background:var(--panel);border:1px solid var(--line);border-radius:20px;padding:22px;position:relative;overflow:hidden}
.scene.active{border-color:rgba(94,234,212,.38);box-shadow:0 0 0 1px rgba(94,234,212,.06),0 18px 60px rgba(0,0,0,.22)}
.scene.active:before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:linear-gradient(var(--mint),var(--sky))}
.scene-top{display:flex;justify-content:space-between;align-items:flex-start;gap:14px}
.scene h3{margin:0 0 5px;font-size:22px}
.scene .id{font-size:12px;color:var(--muted);font-family:Consolas,monospace}
.badge{font-size:11px;padding:4px 9px;border-radius:999px;border:1px solid rgba(148,180,214,.24);color:#a9bfd7;white-space:nowrap}
.badge.on{color:#06231f;background:var(--mint);border-color:var(--mint);font-weight:700}
.role{font-size:13px;color:#a9bfd7;margin:13px 0 18px;line-height:1.65}
.meter{margin-top:11px}
.meter-head{display:flex;justify-content:space-between;font-size:12px;color:#a7bdd5;margin-bottom:6px}
.track{height:7px;border-radius:99px;background:rgba(148,180,214,.12);overflow:hidden}
.fill{height:100%;border-radius:99px;background:linear-gradient(90deg,var(--mint),var(--sky));box-shadow:0 0 12px rgba(94,234,212,.3)}
.fill.warm{background:linear-gradient(90deg,var(--amber),var(--rose))}
.handoff-box{margin-top:17px;border-radius:13px;border:1px solid rgba(148,180,214,.13);background:rgba(4,10,19,.45);padding:13px 14px}
.handoff-box .cap{font-size:10px;letter-spacing:.13em;color:var(--mint);margin-bottom:7px}
pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.72 "Microsoft YaHei UI","PingFang SC",sans-serif;color:#c5d5e7}
.exp-list{display:grid;gap:12px}
.exp{background:var(--panel);border:1px solid var(--line);border-radius:17px;padding:18px 20px;position:relative}
.exp-top{display:flex;justify-content:space-between;gap:10px;align-items:center;margin-bottom:8px}
.scope{font:11px/1 Consolas,monospace;color:#7dd3fc;background:rgba(96,165,250,.1);border:1px solid rgba(96,165,250,.22);padding:5px 9px;border-radius:6px}
.hits{font-size:11px;color:var(--muted)}
.exp h3{margin:0 0 7px;font-size:16px;font-weight:680}
.rule{margin:0;color:#d5e2f1;font-size:14px;line-height:1.75}
.trigger{font-size:12px;color:#88a4bf;margin:8px 0 0;line-height:1.65}
.evidence{font-size:12px;color:#7891aa;margin:6px 0 0;line-height:1.65}
.lanes{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}
.lane{background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:19px}
.lane .tier{font:700 12px/1 Consolas,monospace;letter-spacing:.08em;color:var(--mint)}
.lane h3{font-size:17px;margin:10px 0 6px}
.lane p{font-size:12.5px;color:#9db4cd;line-height:1.7;margin:0 0 12px}
.tool-status{display:flex;gap:8px;align-items:flex-start;font-size:12px;color:#b8cae0;line-height:1.6;padding-top:9px;border-top:1px dashed rgba(148,180,214,.15)}
.dot{width:7px;height:7px;border-radius:50%;background:var(--mint);flex:none;margin-top:5px;box-shadow:0 0 9px rgba(94,234,212,.5)}
.dot.warn{background:var(--amber);box-shadow:0 0 9px rgba(251,191,36,.42)}
.health-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:11px}
.check{display:flex;gap:11px;align-items:flex-start;padding:14px;border-radius:14px;background:rgba(15,27,45,.66);border:1px solid var(--line)}
.check .mark{width:23px;height:23px;border-radius:50%;display:grid;place-items:center;flex:none;font-size:12px;font-weight:800;color:#05221e;background:var(--mint)}
.check.fail .mark{color:#2b0710;background:var(--rose)}
.check strong{display:block;font-size:13px;margin:1px 0 4px}
.check small{display:block;font-size:11px;color:#8fa8c2;line-height:1.55;overflow-wrap:anywhere}
.empty{padding:26px;border:1px dashed var(--line);border-radius:16px;color:var(--muted);font-size:13px}
footer{margin-top:40px;padding-top:18px;border-top:1px solid var(--line);display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;color:#6f8aa5;font-size:12px;line-height:1.8}
code{font-family:Consolas,monospace;color:#a5e8dd}
@media(max-width:900px){.stats{grid-template-columns:repeat(2,1fr)}.lanes{grid-template-columns:1fr}.health-grid{grid-template-columns:repeat(2,1fr)}}
@media(max-width:560px){.shell{padding:30px 15px 48px}.stats{grid-template-columns:1fr}.health-grid{grid-template-columns:1fr}.scene-grid{grid-template-columns:1fr}.hero{padding-top:0}}
"""


def _role_from_identity(text):
    match = re.search(r"^-\s*角色[：:]\s*(.+)$", text, re.M)
    return match.group(1).strip() if match else "项目负责人"


def generate_dashboard(wb):
    health = wb.build_health()
    limits = wb.limits
    active = wb.active_scene()
    scenes = []
    for row in wb.list_scenes():
        scene_id = row["id"]
        scene_dir = wb.scenes_dir / scene_id
        identity = (scene_dir / "identity.md").read_text(encoding="utf-8")
        memory_text = (scene_dir / "memory.md").read_text(encoding="utf-8")
        try:
            handoff = wb.extract_handoff(memory_text)
        except WBError:
            handoff = "（交接标记缺失）"
        raw_index = read_json(scene_dir / "index.json", {})
        scenes.append({"id": scene_id, "title": row["title"], "active": row["active"], "role": _role_from_identity(identity),
                       "memory_bytes": row["memory_bytes"], "handoff_bytes": max(0, row["handoff_bytes"]),
                       "handoff": handoff, "index_count": len(raw_index.get("files", {}))})
    experiences = list(reversed(wb.active_experiences()))
    usage = wb.usage()
    total_hits = sum(int(item.get("hits", 0)) for item in usage.values())
    constitution = wb.workspace / "AGENTS.md"
    const_bytes = constitution.stat().st_size if constitution.is_file() else 0
    current = next((s for s in scenes if s["active"]), None)
    now = datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S %Z")
    esc = lambda value: html.escape(str(value), quote=True)

    def meter(label, used, limit, warm=False):
        pct = min(100.0, used * 100.0 / limit) if limit else 0.0
        return ('<div class="meter"><div class="meter-head"><span>%s</span><span>%d / %d 字节</span></div>'
                '<div class="track"><div class="fill%s" style="width:%.1f%%"></div></div></div>') % (esc(label), used, limit, " warm" if warm else "", pct)

    scene_html = []
    for scene in scenes:
        pct_mem = min(100.0, scene["memory_bytes"] * 100.0 / limits["memory_bytes"])
        pct_hand = min(100.0, scene["handoff_bytes"] * 100.0 / limits["handoff_bytes"])
        preview = scene["handoff"]
        if len(preview) > 700:
            preview = preview[:700] + "\n…（完整内容见场景 memory.md）"
        scene_html.append(
            '<article class="scene%s"><div class="scene-top"><div><h3>%s</h3><div class="id">%s</div></div>%s</div>'
            '<div class="role">%s</div>%s%s'
            '<div class="handoff-box"><div class="cap">当前交接 · 下一次从这里接上</div><pre>%s</pre></div></article>' % (
                " active" if scene["active"] else "", esc(scene["title"]), esc(scene["id"]),
                '<span class="badge on">当前场景</span>' if scene["active"] else '<span class="badge">待命</span>',
                esc(scene["role"]),
                meter("主记忆", scene["memory_bytes"], limits["memory_bytes"], pct_mem > 85),
                meter("当前交接", scene["handoff_bytes"], limits["handoff_bytes"], pct_hand > 85),
                esc(preview)))
    if not scene_html:
        scene_html.append('<div class="empty">还没有场景。运行 <code>python workbench/wb.py scene new &lt;id&gt; --title "项目名"</code> 创建第一个。</div>')

    exp_html = []
    for entry in experiences[:30]:
        hits = int(usage.get(entry["id"], {}).get("hits", 0))
        bits = ['<article class="exp"><div class="exp-top"><span class="scope">%s · %s</span><span class="hits">被检索复用 %d 次</span></div>' % (esc(entry["id"]), esc(entry["scope"]), hits)]
        bits.append("<h3>%s</h3><p class=\"rule\">%s</p>" % (esc(entry["title"]), esc(entry["lesson"])))
        if entry.get("when"):
            bits.append('<p class="trigger">触发：%s</p>' % esc(entry["when"]))
        if entry.get("evidence"):
            bits.append('<p class="evidence">证据：%s</p>' % esc(entry["evidence"]))
        bits.append("</article>")
        exp_html.append("".join(bits))
    if not exp_html:
        exp_html.append('<div class="empty">还没有已验证经验。踩坑并验收通过后，用 <code>wb.py exp add</code> 写入第一条。</div>')

    workers = wb.text_providers(only_available=True)
    worker_bits = []
    for provider in workers:
        state, remaining = wb.worker_status(provider)
        note = "%s · %s" % (provider.get("label", provider["id"]), provider.get("model", ""))
        if provider.get("type") == "local-llama":
            note += " · 本机离线 · 0 API token"
        elif remaining:
            note += " · 冷却 %ds" % remaining
        elif state.get("last_error"):
            note += " · 上次失败，暂停重试"
        else:
            note += " · 免费远端，低频草稿"
        worker_bits.append('<div class="tool-status"><span class="dot%s"></span><span>%s</span></div>' % (" warn" if remaining or state.get("last_error") else "", esc(note)))
    asr = wb.cfg.get("workers", {}).get("asr", {})
    worker_bits.append('<div class="tool-status"><span class="dot"></span><span>%s · 音频/视频批量转写，本地推理</span></div>' % esc(asr.get("label", "本地 SenseVoice")))
    lanes_html = (
        '<div class="lanes">'
        '<div class="lane"><div class="tier">T0 · ZERO TOKEN</div><h3>现成确定性工具</h3><p>文件、正则、表格、文档、音视频转写、测试与校验。能由代码确定的事，不请模型猜。</p>'
        '<div class="tool-status"><span class="dot"></span><span>Python 3.12 · pandas / openpyxl / python-docx / Pillow / pypdf</span></div>'
        '<div class="tool-status"><span class="dot"></span><span>git · curl · 本地文件与测试</span></div></div>'
        '<div class="lane"><div class="tier">T1 · DRAFT ONLY</div><h3>免费模型工人</h3><p>只接无判断、低风险、可机检的批量草稿。原始长文留文件，私有数据和凭证不外发。</p>'
        + "".join(worker_bits) +
        '</div><div class="lane"><div class="tier">T2 · FINAL OWNER</div><h3>主代理负责到底</h3><p>拆题与路由、处理异常、验收工人产物、改写最终版本并写入可靠记忆。只有验收过的事实才算完成。</p>'
        '<div class="tool-status"><span class="dot"></span><span>硬停：限频 / 额度 / 鉴权错误不循环重试</span></div>'
        '<div class="tool-status"><span class="dot"></span><span>常驻宪法只带路，流程正文按需加载</span></div></div></div>')

    checks_html = []
    for check in health["checks"]:
        checks_html.append('<div class="check %s"><div class="mark">%s</div><div><strong>%s</strong><small>%s</small></div></div>' % (
            "ok" if check["ok"] else "fail", "✓" if check["ok"] else "!", esc(check["name"]), esc(check["detail"])))
    state_pills = ('<span class="pill %s">● 体检 %d / %d 通过</span>' % ("good" if health["ok"] else "bad", health["passed"], health["total"]))
    state_pills += '<span class="pill">◈ 所有状态均来自本地文件</span><span class="pill">↻ 主代理验收后才写入经验</span>'
    active_title = current["title"] if current else "未认领"
    active_id = current["id"] if current else "—"
    handoff_bytes = current["handoff_bytes"] if current else 0
    page = (
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        '<title>省钱工作台 · 驾驶舱</title><style>' + DASHBOARD_CSS + '</style></head><body><main class="shell">'
        '<header class="hero"><div class="eyebrow"><span class="spark"></span>LOCAL-FIRST · TOKEN-LEAN WORKBENCH</div>'
        '<h1>省钱工作台<span class="accent">。</span></h1><p class="lead">用最少的 token，把事做成；把每次验收过的经验，留给下一次。便宜的活交给工具和免费工人，最后的品质由主代理负责。</p>'
        '<div class="pills">' + state_pills + '</div></header>'
        '<div class="stats">'
        '<div class="stat teal"><div class="label">当前认领的场景</div><div class="value">@@ACTIVE_TITLE@@</div><div class="hint">@@ACTIVE_ID@@</div></div>'
        '<div class="stat blue"><div class="label">已验证经验 · 累计复用</div><div class="value">@@EXP_COUNT@@ <span style="font-size:18px;color:#b8cae0">/ @@TOTAL_HITS@@ 次</span></div><div class="hint">只记可复用、经主代理验收的规则</div></div>'
        '<div class="stat violet"><div class="label">常驻宪法 · 每轮固定底盘</div><div class="value">@@CONST_BYTES@@ <span style="font-size:18px;color:#b8cae0">字节</span></div><div class="hint">上限 @@CONST_LIMIT@@ 字节，只放路标与硬规矩</div></div>'
        '<div class="stat amber"><div class="label">当前交接 · 下次开头只读它</div><div class="value">@@HANDOFF_BYTES@@ <span style="font-size:18px;color:#b8cae0">字节</span></div><div class="hint">上限 @@HANDOFF_LIMIT@@ 字节，超限先归档</div></div></div>'
        '<section><div class="section-head"><h2>场景</h2><span>一个长期项目 = 一张身份卡 + 一份有红线的记忆</span></div><div class="scene-grid">' + "".join(scene_html) + '</div></section>'
        '<section><div class="section-head"><h2>经验复利</h2><span>踩过的坑升级为下一次可命中的规则，而不是聊天流水账</span></div><div class="exp-list">' + "".join(exp_html) + '</div></section>'
        '<section><div class="section-head"><h2>三级分工</h2><span>能不用模型就不用；要用，也先让免费工人打草稿</span></div>' + lanes_html + '</section>'
        '<section><div class="section-head"><h2>体检</h2><span>固定检查，不调用模型；异常给出可执行的位置</span></div><div class="health-grid">' + "".join(checks_html) + '</div></section>'
        '<footer><span>本页由 <code>python workbench/wb.py dashboard</code> 从落盘文件生成 · @@NOW@@</span><span>文件即记忆，换模型不丢工作台。</span></footer>'
        '</main></body></html>'
    )
    replacements = {"@@ACTIVE_TITLE@@": esc(active_title), "@@ACTIVE_ID@@": esc(active_id), "@@EXP_COUNT@@": str(len(experiences)), "@@TOTAL_HITS@@": str(total_hits), "@@CONST_BYTES@@": str(const_bytes), "@@CONST_LIMIT@@": str(limits["constitution_bytes"]), "@@HANDOFF_BYTES@@": str(handoff_bytes), "@@HANDOFF_LIMIT@@": str(limits["handoff_bytes"]), "@@NOW@@": esc(now)}
    for marker, value in replacements.items():
        page = page.replace(marker, value)
    out = wb.workspace / wb.cfg.get("dashboard_output", "dashboard.html")
    write_text_atomic(out, page)
    return {"path": str(out), "health": health, "experiences": len(experiences), "hits": total_hits}


# ---------------- command line interface ----------------
def build_parser():
    parser = argparse.ArgumentParser(prog="wb.py", description="省钱工作台：文件记忆 / 零 token 工具 / 免费草稿工人 / 主代理验收")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("brief", help="只输出身份与当前交接（接手时读这个）")
    p.add_argument("scene", nargs="?")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_brief)

    p = sub.add_parser("handoff", help="覆盖写当前交接，<=4KB")
    p.add_argument("text", nargs="?", default="-", help="交接正文；- 表示从 stdin 读取")
    p.add_argument("--scene")
    p.set_defaults(func=cmd_handoff)

    scene = sub.add_parser("scene", help="场景管理")
    ss = scene.add_subparsers(dest="scene_cmd", required=True)
    q = ss.add_parser("list"); q.set_defaults(func=cmd_scene_list)
    q = ss.add_parser("new"); q.add_argument("id"); q.add_argument("--title", required=True); q.add_argument("--role"); q.add_argument("--activate", action="store_true"); q.set_defaults(func=cmd_scene_new)
    q = ss.add_parser("use"); q.add_argument("id"); q.set_defaults(func=cmd_scene_use)
    q = ss.add_parser("archive", help="旧记忆归档并把主记忆压缩到红线内"); q.add_argument("id"); q.add_argument("--keep", default="", help="压缩后保留的长期事实摘要"); q.add_argument("--keep-file"); q.set_defaults(func=cmd_scene_archive)

    p = sub.add_parser("index", help="重建当前场景的轻量索引")
    p.add_argument("scene", nargs="?")
    p.set_defaults(func=cmd_index)

    p = sub.add_parser("find", help="只查索引，按需定位文件")
    p.add_argument("query"); p.add_argument("--scene"); p.add_argument("--limit", type=int, default=8); p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_find)

    exp = sub.add_parser("exp", help="经验账本：只收验收过的可复用规则")
    es = exp.add_subparsers(dest="exp_cmd", required=True)
    q = es.add_parser("add"); q.add_argument("scope"); q.add_argument("title"); q.add_argument("lesson"); q.add_argument("--when", default=""); q.add_argument("--evidence", default=""); q.add_argument("--source", default="lead"); q.set_defaults(func=cmd_exp_add)
    q = es.add_parser("search"); q.add_argument("query"); q.add_argument("--scope"); q.add_argument("--limit", type=int, default=5); q.add_argument("--json", action="store_true"); q.set_defaults(func=cmd_exp_search)
    q = es.add_parser("list"); q.set_defaults(func=cmd_exp_list)
    q = es.add_parser("retire"); q.add_argument("id"); q.add_argument("--reason", default=""); q.set_defaults(func=cmd_exp_retire)

    worker = sub.add_parser("worker", help="免费模型工人与本地 ASR")
    ws = worker.add_subparsers(dest="worker_cmd", required=True)
    q = ws.add_parser("list"); q.set_defaults(func=cmd_worker_list)
    q = ws.add_parser("ask", help="先派免费豆包写代码/分析/报告等可验收草稿，主代理验收"); q.add_argument("prompt", nargs="?", default="-"); q.add_argument("--system"); q.add_argument("--provider"); q.add_argument("--max-tokens", type=int); q.add_argument("--out", help="草稿落盘路径；强烈建议使用"); q.add_argument("--wait", action="store_true", help="仅在明确值得时等待限频冷却"); q.set_defaults(func=cmd_worker_ask)

    tool = sub.add_parser("tool", help="本机软件工具库：查看、添加、修改、运行（由控制台或主代理管理）")
    ts = tool.add_subparsers(dest="tool_cmd", required=True)
    q = ts.add_parser("list"); q.set_defaults(func=cmd_tool)
    q = ts.add_parser("add", help="把一个 .exe 加入工具库，之后主代理可运行它"); q.add_argument("name"); q.add_argument("path"); q.add_argument("--args", default=""); q.add_argument("--description", default=""); q.add_argument("--mode", choices=["launch", "cli"], default="launch"); q.add_argument("--category", default="我的软件"); q.set_defaults(func=cmd_tool)
    q = ts.add_parser("run", help="运行工具库中已添加的软件"); q.add_argument("id"); q.add_argument("extra", nargs=argparse.REMAINDER); q.add_argument("--timeout", type=int, default=20); q.set_defaults(func=cmd_tool)
    q = ts.add_parser("remove"); q.add_argument("id"); q.set_defaults(func=cmd_tool)
    q = ts.add_parser("enable"); q.add_argument("id"); q.set_defaults(func=cmd_tool)
    q = ts.add_parser("disable"); q.add_argument("id"); q.set_defaults(func=cmd_tool)

    p = sub.add_parser("asr", help="本地 SenseVoice 转写（零 API token）")
    p.add_argument("input"); p.add_argument("--out"); p.add_argument("--start", type=float); p.add_argument("--end", type=float); p.add_argument("--chunk-seconds", type=int); p.add_argument("--language"); p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_asr)

    p = sub.add_parser("health", help="8 项确定性体检，不调用模型")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_health)

    p = sub.add_parser("dashboard", help="打开/启动实时可视化指挥中心（--open 调起浏览器）")
    p.add_argument("--open", action="store_true")
    p.set_defaults(func=cmd_dashboard)

    p = sub.add_parser("tools", help="查看零 token 优先的现成工具")
    p.set_defaults(func=cmd_tools)

    p = sub.add_parser("context", help="上下文保险库：本地模型检索压缩前的原话与明确要求（零云端 token）")
    p.add_argument("vault_args", nargs=argparse.REMAINDER, help="index | search 查询 --role user | status；详情运行 context_vault.py --help")
    p.set_defaults(func=cmd_context)
    return parser


def cmd_brief(wb, args):
    scene_id = args.scene or wb.active_scene()
    if not scene_id:
        raise WBError("没有活动场景；先 wb.py scene new 或 scene use。")
    scene_dir = wb.require_scene(scene_id)
    identity = (scene_dir / "identity.md").read_text(encoding="utf-8")
    memory = (scene_dir / "memory.md").read_text(encoding="utf-8")
    handoff = wb.extract_handoff(memory)
    title = wb.scene_title(scene_id)
    role = _role_from_identity(identity)
    stale = wb.index_stale(scene_id)
    index_count = len(read_json(scene_dir / "index.json", {}).get("files", {}))
    info = {"scene": scene_id, "title": title, "role": role, "handoff": handoff,
            "memory_bytes": byte_len(memory), "handoff_bytes": byte_len(handoff), "index_files": index_count, "index_stale": bool(stale)}
    if args.json:
        print(json.dumps(info, ensure_ascii=False, indent=2))
        return 0
    print("【场景 %s｜%s】" % (scene_id, title))
    print("身份：" + role)
    print("当前交接（%d/%d 字节）：\n%s" % (info["handoff_bytes"], wb.limits["handoff_bytes"], handoff))
    print("按需取用：经验 wb.py exp search \"关键词\"；场景文件 wb.py find \"关键词\"（索引 %d 条%s）。" % (index_count, "，已过期请运行 wb.py index" if stale else ""))
    return 0


def cmd_handoff(wb, args):
    text = sys.stdin.read() if args.text == "-" else args.text
    result = wb.set_handoff(args.scene, text)
    print("当前交接已覆盖写入：%s（交接 %d 字节；主记忆 %d/%d 字节）。" % (result["scene"], result["handoff_bytes"], result["memory_bytes"], wb.limits["memory_bytes"]))
    if result["memory_bytes"] > wb.limits["memory_bytes"]:
        print("警告：主记忆超过红线；请先 wb.py scene archive 压缩。", file=sys.stderr)
    return 0


def cmd_scene_list(wb, args):
    rows = wb.list_scenes()
    if not rows:
        print("还没有场景。")
        return 0
    for row in rows:
        handoff = "交接无效" if row["handoff_bytes"] < 0 else "交接 %d/%d 字节" % (row["handoff_bytes"], wb.limits["handoff_bytes"])
        print("%s %-14s %s ｜ 记忆 %d/%d 字节 ｜ %s" % ("*" if row["active"] else " ", row["id"], row["title"], row["memory_bytes"], wb.limits["memory_bytes"], handoff))
    return 0


def cmd_scene_new(wb, args):
    wb.new_scene(args.id, args.title, role=args.role, activate=args.activate)
    print("场景已创建：%s｜%s（身份卡、主记忆、索引已生成）。" % (args.id, args.title))
    return 0


def cmd_scene_use(wb, args):
    wb.set_active(args.id)
    print("已认领场景：%s｜%s。下一步用 wb.py brief 只读身份与交接。" % (args.id, wb.scene_title(args.id)))
    return 0


def cmd_scene_archive(wb, args):
    keep = args.keep
    if args.keep_file:
        keep = Path(args.keep_file).read_text(encoding="utf-8")
    result = wb.archive_scene(args.id, keep)
    relative = os.path.relpath(result["archive"], wb.workspace)
    print("旧记忆已归档：%s；主记忆压缩为 %d/%d 字节，索引已刷新。" % (relative, result["memory_bytes"], wb.limits["memory_bytes"]))
    return 0


def cmd_index(wb, args):
    scene_id = args.scene or wb.active_scene()
    count = wb.refresh_index(scene_id)
    print("索引已重建：%s，%d 个文件。只按需打开命中项。" % (scene_id, count))
    return 0


def cmd_find(wb, args):
    result = wb.find_files(args.query, scene_id=args.scene, limit=args.limit)
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    if not result["results"]:
        print("索引中没有命中 %s 的文件。换关键词，或 wb.py index 刷新；不要退化为整目录通读。" % result["scene"])
        return 0
    print("场景 %s 的索引命中（只打开需要的文件）：" % result["scene"])
    for item in result["results"]:
        print("- %s ｜ %d 字节 ｜ %s" % (item["path"], item["size"], item["title"]))
    if result["stale"]:
        print("提示：索引已过期，先 wb.py index 再查找。")
    return 0


def cmd_exp_add(wb, args):
    entry, created = wb.add_experience(args.scope, args.title, args.lesson, when=args.when, evidence=args.evidence, source=args.source)
    print(("新增已验证经验 %s：%s" if created else "已有同范围同标题经验 %s，未重复写入：%s") % (entry["id"], entry["title"]))
    return 0


def cmd_exp_search(wb, args):
    results = wb.search_experiences(args.query, scope=args.scope, limit=args.limit)
    if args.json:
        print(json.dumps([dict(score=round(score, 2), **entry) for score, entry in results], ensure_ascii=False, indent=2))
        return 0
    if not results:
        print("经验账本没有命中；不要整读账本，也不要凑数套用。")
        return 0
    for _score, entry in results:
        print("%s｜%s｜%s" % (entry["id"], entry["scope"], entry["title"]))
        print("  规则：" + entry["lesson"])
        if entry.get("when"):
            print("  触发：" + entry["when"])
        if entry.get("evidence"):
            print("  证据：" + entry["evidence"])
    return 0


def cmd_exp_list(wb, args):
    entries = wb.active_experiences()
    usage = wb.usage()
    if not entries:
        print("经验账本为空。只记录验收通过的复用规则。")
        return 0
    for entry in entries:
        print("%s｜%s｜%s｜复用 %d 次" % (entry["id"], entry["scope"], entry["title"], int(usage.get(entry["id"], {}).get("hits", 0))))
    return 0


def cmd_exp_retire(wb, args):
    wb.retire_experience(args.id, args.reason)
    print("经验 %s 已标记退役；账本保留历史，不再命中。" % args.id)
    return 0


def cmd_worker_list(wb, args):
    print("免费模型工人（DeepSeek网页文字 → 豆包复杂推理/草稿 → 豆包桌面本地电脑代理执行代码 → 主模型验收/兜底）：")
    for provider in wb.text_providers():
        status, remaining = wb.worker_status(provider)
        if not provider.get("enabled", True):
            print("- %s：已停用（%s）" % (provider["id"], provider.get("disabled_reason", "配置为 disabled")))
            continue
        if not wb.provider_available(provider):
            names = " / ".join(filter(None, [provider.get("base_url_env"), provider.get("model_env"), provider.get("api_key_env")]))
            if provider.get("type") == "local-llama":
                print("- %s：不可用（检查本地模型文件、.tools/llm 依赖和配置的 Python）" % provider["id"])
            else:
                print("- %s：未配置（可选，设置 %s）" % (provider["id"], names))
            continue
        resolved = wb.resolve_provider(provider)
        state_text = "就绪"
        if remaining:
            state_text = "冷却约 %ds" % remaining
        elif status.get("last_error"):
            state_text = "上次失败已熔断，不自动重试"
        if provider.get("type") == "local-llama":
            mode = "本机离线 · 0 API token"
        elif provider.get("type") == "deepseek-web":
            mode = "已登录网页免费通道 · 不开API"
        elif provider.get("type") == "doubao-desktop":
            mode = "豆包工作桌面 · 本地电脑代理 · 会真实写文件/执行"
        elif provider.get("id") == "doubao-free":
            mode = "本机豆包中继 · 免费赠送额度 · 有限"
        elif not provider.get("api_key_env"):
            mode = "免密匿名"
        else:
            mode = "密钥来自环境变量"
        print("- %s：%s｜%s｜%s｜今日 %d/%d 次｜%s" % (provider["id"], provider.get("label", ""), resolved.get("model", ""), mode, int(status.get("day_calls", 0)) if status.get("day") == time.strftime("%Y-%m-%d", time.gmtime()) else 0, int(provider.get("daily_call_limit", 12)), state_text))
    asr = wb.cfg.get("workers", {}).get("asr", {})
    print("本地 ASR：%s（免费、离线推理，不计 API token）" % asr.get("label", "SenseVoice"))
    return 0


def cmd_worker_ask(wb, args):
    prompt = sys.stdin.read() if args.prompt == "-" else args.prompt
    result = wb.ask_worker(prompt, provider_id=args.provider, system=args.system, max_tokens=args.max_tokens, out_path=args.out, wait=args.wait)
    if args.out:
        print("免费草稿已落盘：%s｜工人 %s / %s｜%dms｜%d 字符｜现在只是待验收草稿，不是事实。" % (args.out, result["provider"], result["model"], result["latency_ms"], result["chars"]))
    else:
        print(result["content"])
    return 0


def cmd_tool(wb, args):
    import toolbox
    try:
        if args.tool_cmd == "list":
            rows = toolbox.all_tools(wb)
            print("工具库（内置 + 你添加的本机软件）：")
            for item in rows:
                extra = ""
                if item.get("kind") != "builtin":
                    extra = "｜%s｜%s" % (item.get("mode", "launch"), item.get("path", ""))
                print("- %s｜%s｜%s｜%s%s" % (item["id"], item["name"], item.get("category", ""), item.get("status", ""), extra))
            return 0
        if args.tool_cmd == "add":
            item = toolbox.add_tool(wb, args.name, args.path, args.args, args.description, args.mode, args.category)
            toolbox.append_action(wb, "tool.add", item["id"])
            print("已加入工具库：%s｜%s｜%s。主代理可用 wb.py tool run %s。" % (item["id"], item["name"], item["mode"], item["id"]))
            return 0
        if args.tool_cmd == "run":
            extra = list(args.extra or [])
            if extra and extra[0] == "--":
                extra = extra[1:]
            result = toolbox.run_tool(wb, args.id, extra, timeout=args.timeout)
            toolbox.append_action(wb, "tool.run", args.id)
            if result["mode"] == "launch":
                print("已启动 %s（PID %s）。" % (args.id, result["pid"]))
                return 0
            if result.get("stdout"):
                print(result["stdout"], end="" if result["stdout"].endswith("\n") else "\n")
            if result.get("stderr"):
                print(result["stderr"], file=sys.stderr, end="" if result["stderr"].endswith("\n") else "\n")
            return int(result.get("exit_code") or 0)
        if args.tool_cmd in {"enable", "disable"}:
            item = toolbox.update_tool(wb, args.id, {"enabled": args.tool_cmd == "enable"})
            toolbox.append_action(wb, "tool." + args.tool_cmd, item["id"])
            print("工具 %s 已%s。" % (item["name"], "启用" if item["enabled"] else "停用"))
            return 0
        if args.tool_cmd == "remove":
            toolbox.remove_tool(wb, args.id)
            toolbox.append_action(wb, "tool.remove", args.id)
            print("已从工具库移除：" + args.id)
            return 0
    except (ValueError, RuntimeError, OSError) as exc:
        raise WBError(str(exc))
    return 2


def cmd_asr(wb, args):
    meta = wb.run_asr(args.input, out_path=args.out, start=args.start, end=args.end, chunk_seconds=args.chunk_seconds, language=args.language)
    if args.json:
        print(json.dumps(meta, ensure_ascii=False))
    else:
        print("本地 SenseVoice 完成：音频 %.1fs → %d 段 / %d 字符，耗时 %.1fs，0 API token；转写：%s" % (meta.get("audio_seconds", 0), meta.get("chunks", 0), meta.get("chars", 0), meta.get("elapsed_seconds", 0), meta.get("out", args.out or "")))
    return 0


def cmd_health(wb, args):
    result = wb.build_health()
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print("工作台体检：%s %d/%d 通过" % ("健康" if result["ok"] else "有异常", result["passed"], result["total"]))
        for check in result["checks"]:
            print("%s %s｜%s" % ("✅" if check["ok"] else "❌", check["name"], check["detail"]))
    return 0 if result["ok"] else 1


def cmd_dashboard(wb, args):
    # v2: the old static snapshot is superseded by the live, local-only command center.
    import control_center
    rc = control_center.start_daemon(wb, 8788, open_browser=args.open)
    print("实时指挥中心：http://127.0.0.1:8788/ （旧静态看板保留为兼容测试函数；用户界面以指挥中心为准）")
    return rc


def cmd_tools(wb, args):
    print("T0 零 token 优先：")
    print("- 确定性变换：Python 文件/正则/JSON/测试、git、curl；别让模型逐条搬运或心算。")
    print("- 数据与办公文档：Python 3.12 已带 pandas / openpyxl / python-docx / python-pptx / Pillow / pypdf / lxml。")
    print("- 长音视频转写：本地 SenseVoice，wb.py asr <文件> --out <txt>（整段推理不占对话 token，只把需要部分读回）。")
    print("- 免费豆包执行：wb.py worker ask --provider doubao-free --out workbench/outbox/doubao/<草稿>（代码/分析/报告可派；免费额度有限，主代理验收）。")
    print("- 查找：wb.py exp search 精准经验；wb.py find 场景索引；DSH 自带 grep/glob 查代码。")
    print("原则：原始大料留在文件里加工；只把必要的有界结果读进主上下文。")
    return 0


def cmd_context(wb, args):
    # 原生日志只读；检索/索引在本机完成，不读取模型供应商凭据，也不走 wb.py worker。
    import context_vault
    argv = list(args.vault_args or [])
    if argv and argv[0] == "context":
        argv = argv[1:]
    return context_vault.main(argv or ["status"])


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        wb = Workbench()
        return args.func(wb, args) or 0
    except WBError as exc:
        print("wb: " + str(exc), file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
