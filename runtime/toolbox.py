#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Tool registry shared by the control-center UI and wb.py: show built-ins, add/modify/run allowlisted local software."""
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path

ALLOWED_EXT = {".exe"}
CREATE_FLAGS = (getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) | getattr(subprocess, "CREATE_NO_WINDOW", 0))


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _builtins():
    git = shutil.which("git") or ""
    curl = shutil.which("curl") or ""
    return [
        {"id": "builtin-dsh", "name": "DSH 原生工具组", "kind": "builtin", "category": "代理核心", "enabled": True,
         "description": "读/写/编辑文件、grep/glob、代码执行、终端、后台任务与子代理；主代理原生可用。", "status": "ready", "protected": True},
        {"id": "builtin-python", "name": "Python 数据与办公库", "kind": "builtin", "category": "确定性工具", "enabled": True,
         "description": "pandas、openpyxl、python-docx、python-pptx、Pillow、pypdf、lxml；批量转换、抽取、校验优先用它们。", "status": "ready", "protected": True},
        {"id": "builtin-workbench", "name": "省钱工作台 CLI", "kind": "builtin", "category": "代理核心", "enabled": True,
         "description": "wb.py：场景交接、索引定位、经验检索、8 项体检、本地 ASR/Qwen 工人、本工具库的添加与运行。", "command": "python workbench/wb.py --help", "status": "ready", "protected": True},
        {"id": "builtin-git", "name": "Git", "kind": "builtin", "category": "开发", "enabled": bool(git), "path": git,
         "description": "版本控制与代码差异审查。", "status": "ready" if git else "missing", "protected": True},
        {"id": "builtin-curl", "name": "curl", "kind": "builtin", "category": "网络", "enabled": bool(curl), "path": curl,
         "description": "本机 HTTP 探测与下载。", "status": "ready" if curl else "missing", "protected": True},
    ]


def _registry_path(wb):
    return wb.data / "tools.json"


def _seed_tools():
    doubao = Path(os.environ.get("WB_DOUBAO_EXE") or "Doubao.exe")
    return {"version": 1, "tools": [{
        "id": "doubao-desktop", "name": "豆包桌面版", "path": str(doubao), "args": "", "mode": "launch",
        "category": "AI 应用", "description": "本机已登录的豆包客户端。工作台通过 DSH 豆包插件调用云模型；此条目用于在本机启动它。",
        "enabled": True, "source": "user", "added_at": now_iso(),
    }]}


def _load(wb):
    path = _registry_path(wb)
    if not path.exists():
        data = _seed_tools()
        _save(wb, data)
        return data
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not isinstance(data.get("tools"), list):
            raise ValueError("bad shape")
        return data
    except (OSError, ValueError) as exc:
        raise RuntimeError("工具库文件损坏：%s" % exc)


def _save(wb, data):
    path = _registry_path(wb)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    os.replace(str(tmp), str(path))


def all_tools(wb):
    tools = _builtins()
    for item in _load(wb)["tools"]:
        if not isinstance(item, dict):
            continue
        path = Path(item.get("path", ""))
        enriched = dict(item)
        enriched["kind"] = "user"
        enriched["source"] = "user"
        enriched["status"] = "missing" if not path.is_file() else ("disabled" if not item.get("enabled", True) else "ready")
        tools.append(enriched)
    return tools


def _clean(value, limit):
    return re.sub(r"\s+", " ", str(value or "")).strip()[:limit]


def _validate_path(raw):
    path = Path(os.path.expandvars(str(raw or "").strip())).expanduser()
    if not path.is_absolute():
        raise ValueError("请填写软件的绝对路径（.exe）。")
    try:
        path = path.resolve()
    except OSError:
        pass
    if not path.is_file():
        raise ValueError("找不到可执行文件：" + str(path))
    if path.suffix.lower() not in ALLOWED_EXT:
        raise ValueError("只允许添加 Windows .exe 程序；脚本请由主代理审阅后注册为专用工具。")
    return path


def add_tool(wb, name, path, args="", description="", mode="launch", category="我的软件"):
    name = _clean(name, 60)
    if not name:
        raise ValueError("工具名称不能为空。")
    exe = _validate_path(path)
    if mode not in {"launch", "cli"}:
        raise ValueError("mode 只能是 launch（打开窗口）或 cli（捕获输出）。")
    data = _load(wb)
    for existing in data["tools"]:
        if Path(existing.get("path", "")).resolve() == exe:
            raise ValueError("这个程序已在工具库：" + existing.get("name", existing.get("id", "")))
    tool_id = "app-" + hashlib.sha1(str(exe).lower().encode("utf-8")).hexdigest()[:8]
    item = {"id": tool_id, "name": name, "path": str(exe), "args": _clean(args, 500), "mode": mode,
            "category": _clean(category, 30) or "我的软件", "description": _clean(description, 240),
            "enabled": True, "source": "user", "added_at": now_iso()}
    data["tools"].append(item)
    _save(wb, data)
    return item


def update_tool(wb, tool_id, changes):
    data = _load(wb)
    for item in data["tools"]:
        if item.get("id") != tool_id:
            continue
        if "name" in changes:
            name = _clean(changes["name"], 60)
            if not name:
                raise ValueError("工具名称不能为空。")
            item["name"] = name
        if "description" in changes:
            item["description"] = _clean(changes["description"], 240)
        if "category" in changes:
            item["category"] = _clean(changes["category"], 30) or "我的软件"
        if "args" in changes:
            item["args"] = _clean(changes["args"], 500)
        if "mode" in changes:
            if changes["mode"] not in {"launch", "cli"}:
                raise ValueError("mode 只能是 launch 或 cli。")
            item["mode"] = changes["mode"]
        if "path" in changes and str(changes["path"]).strip():
            item["path"] = str(_validate_path(changes["path"]))
        if "enabled" in changes:
            item["enabled"] = bool(changes["enabled"])
        item["updated_at"] = now_iso()
        _save(wb, data)
        return item
    raise ValueError("只能修改自己添加到工具库的软件；内置工具受保护。")


def remove_tool(wb, tool_id):
    data = _load(wb)
    kept = [item for item in data["tools"] if item.get("id") != tool_id]
    if len(kept) == len(data["tools"]):
        raise ValueError("只能移除自己添加的软件；内置工具受保护。")
    data["tools"] = kept
    _save(wb, data)
    return True


def _split_args(value):
    if not value:
        return []
    return [part.strip('"') for part in shlex.split(str(value), posix=False)]


def run_tool(wb, tool_id, extra_args=None, timeout=20):
    tool = next((t for t in all_tools(wb) if t["id"] == tool_id), None)
    if not tool:
        raise ValueError("工具库里没有：" + str(tool_id))
    if tool.get("kind") == "builtin":
        raise ValueError("内置工具由主代理直接调用；这里只运行你添加的软件。")
    if not tool.get("enabled", True):
        raise ValueError("工具已停用：" + tool["name"])
    exe = Path(tool["path"])
    if not exe.is_file():
        raise ValueError("可执行文件不存在：" + str(exe))
    args = _split_args(tool.get("args", "")) + list(extra_args or [])
    command = [str(exe)] + args
    if tool.get("mode") == "cli":
        try:
            proc = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout, cwd=str(exe.parent))
        except subprocess.TimeoutExpired:
            raise RuntimeError("命令超过 %d 秒，已停止等待；可用工具参数或放到后台任务。" % timeout)
        return {"mode": "cli", "exit_code": proc.returncode, "stdout": (proc.stdout or "")[-12000:], "stderr": (proc.stderr or "")[-4000:], "argv": command}
    try:
        proc = subprocess.Popen(command, cwd=str(exe.parent), close_fds=True, creationflags=CREATE_FLAGS, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError as exc:
        raise RuntimeError("启动失败：%s" % exc)
    return {"mode": "launch", "pid": proc.pid, "argv": command}


def append_action(wb, action, detail):
    path = wb.data / "runtime" / "ui_actions.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    record = {"at": now_iso(), "action": action, "detail": str(detail)[:500]}
    with path.open("a", encoding="utf-8", newline="\n") as handle:
        handle.write(json.dumps(record, ensure_ascii=False) + "\n")
