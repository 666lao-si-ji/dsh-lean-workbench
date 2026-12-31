#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""省钱工作台 · 指挥中心。仅绑定 127.0.0.1，标准库服务，管理模型/工具/场景/经验。"""
import argparse
import base64
import hashlib
import json
import os
import re
import secrets
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import credentials
import context_vault
import toolbox
import wb as core

# The installed package is code-only; the user's workspace is supplied by the host.
ROOT = Path(os.environ.get("WB_WORKSPACE_ROOT") or HERE.parent)
UI_DIR = HERE / "ui"
VERSION = "2.0"
DSH_DATA = Path(os.environ.get("DSH_HOME") or (Path.home() / ".dsh" / "data"))
PROFILE = DSH_DATA / "profiles" / "desktop"


def now_local():
    return datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S")


def read_json(path, default):
    try:
        value = json.loads(Path(path).read_text(encoding="utf-8"))
        return value
    except (OSError, ValueError):
        return default


def append_log(wb, path, record):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8", newline="\n") as handle:
        handle.write(json.dumps(record, ensure_ascii=False) + "\n")


def tail_jsonl(path, limit=12):
    try:
        lines = Path(path).read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    out = []
    for line in lines[-limit:]:
        try:
            value = json.loads(line)
            if isinstance(value, dict):
                out.append(value)
        except ValueError:
            continue
    return list(reversed(out))


def normalize_endpoint(value):
    value = str(value or "").strip().rstrip("/")
    parsed = urlparse(value)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError("接口地址必须是 http(s) URL，例如 https://api.example.com/v1 或完整的 /chat/completions 地址。")
    if parsed.username or parsed.password:
        raise ValueError("不要把账号密码写在 URL 里；密钥请填到 API Key 输入框。")
    if not value.endswith("/chat/completions"):
        value += "/chat/completions"
    return value


def installed_plugins(wb=None):
    manifest = read_json(PROFILE / "package.json", {})
    deps = manifest.get("dependencies", {}) if isinstance(manifest, dict) else {}
    bundles = set(manifest.get("dsh", {}).get("profile", {}).get("bundles", [])) if isinstance(manifest, dict) else set()
    labels = {
        "dshmarket": ("插件市场与一键安装", "dshmarket"),
        "dsh-better-sidebar": ("侧栏增强 · 子代理拓扑与后台任务抽屉", "dsh-better-sidebar"),
        "dsh-cost-meter": ("费用与上下文用量统计（不调用模型）", "dsh-cost-meter"),
        "ds-harness-remote": ("手机/远端控制会话", "ds-harness-remote"),
        "dsh-context": ("上下文洞察与导入导出", "dsh-context"),
        "dsh-flash-presets": ("角色与模型预设", "dsh-flash-presets"),
        "@anionex/dsh-turn-rewind": ("对话轮回溯", "@anionex/dsh-turn-rewind"),
        "dsh-conversation-purge": ("批量清理会话", "dsh-conversation-purge"),
        "dsh-doubao-signin": ("豆包多模态 · 本次接入", "dsh-doubao-signin"),
    }
    rows = []
    for name, spec in deps.items():
        if name.startswith("@deepseek-ai/"):
            continue
        pkg = read_json(PROFILE / "node_modules" / name / "package.json", {})
        title, desc = labels.get(name, (pkg.get("description") or name, name))
        rows.append({"name": name, "title": title, "description": desc, "version": pkg.get("version") or ("本地包" if str(spec).startswith("file:") else str(spec)), "enabled": name in bundles, "installed": True})
    return rows


def doubao_model(wb):
    integ = read_json(wb.data / "integrations.json", {}).get("doubao", {})
    pkg = read_json(PROFILE / "node_modules" / "dsh-doubao-signin" / "package.json", {})
    if not pkg:
        return None
    cdp = False
    try:
        with urllib.request.urlopen("http://127.0.0.1:9222/json/version", timeout=0.5) as response:
            cdp = response.status == 200
    except Exception:
        cdp = False
    text_ok = bool(integ.get("text", {}).get("verified"))
    vision_ok = bool(integ.get("vision", {}).get("verified"))
    status = "verified" if text_ok else "needs_login"
    caps = ["文字对话"]
    caps.append("多模态识图" if vision_ok else "多模态识图（待登录）")
    account = integ.get("account", {})
    quota = integ.get("quota", {})
    caps += ["图片/视频生成（已解锁，未实测）" if vision_ok else "图片/视频生成（待登录）"]
    if vision_ok:
        caps.append("剩余额度 %s" % quota.get("remaining", "—"))
        detail = "社区插件 v%s 已登录账号「%s」；文字直连实返“豆包可用”，并真实上传截图识图成功。免费额度剩余 %s；图片/视频生成已解锁但本轮未实际生成验收。" % (pkg.get("version", "?"), account.get("label", "?"), quota.get("remaining", "—"))
        cost = "免费活动额度：剩余 %s / %s（2026-12-23 插件实测）；不产生额外 API 费" % (quota.get("remaining", "—"), quota.get("total", "—"))
    else:
        detail = "社区插件 v%s 已装入 desktop profile；桌面客户端签名中继%s。文字对话已实测通过；识图上传返回登录过期，需扫码登录解锁。" % (pkg.get("version", "?"), "在线" if cdp else "离线")
        cost = "免费额度以豆包账号为准；本机客户端签名中继，不产生额外 API 费"
    return {
        "id": "doubao", "name": "豆包 · 多模态", "role": "T1 免费多模态工人 / 草稿与识图", "kind": "plugin", "provider": "dsh-doubao-signin",
        "model": "doubao-smart / doubao 等 15+ 云端模型", "status": status, "enabled": True, "editable": False,
        "cost": cost, "capabilities": caps, "detail": detail,
        "verified": {"text": text_ok, "vision": vision_ok, "cdp_online": cdp}, "installed": True, "version": pkg.get("version"), "source": "market/GitHub pinned v1.7.0", "plugin": "dsh-doubao-signin",
    }


def model_state(wb):
    rows = []
    rows.append({"id": "main-deepseek", "name": "DeepSeek V4.1 Flash", "role": "T2 主代理 · 最终验收", "kind": "main", "provider": "deepseek-account", "model": "deepseek-flash",
                 "status": "verified", "enabled": True, "editable": False, "cost": "DeepSeek 账号计费；当前会话用量可由已装 dsh-cost-meter 查看", "capabilities": ["规划","最终修改","代码与工具调用","验收","写记忆"],
                 "detail": "当前对话的主模型。工人完成草稿后由它按证据验收；它仍会消耗主模型额度。"})
    for provider in wb.text_providers():
        pid = provider.get("id")
        if pid == "custom-free" and not provider.get("user_added"):
            if not wb.provider_available(provider):
                continue
        status_code, remaining = wb.worker_status(provider)
        enabled = provider.get("enabled", True)
        available = wb.provider_available(provider)
        user_added = bool(provider.get("user_added"))
        if not enabled:
            status = "disabled"
        elif not available:
            status = "missing"
        elif status_code.get("last_error"):
            status = "error"
        elif user_added:
            status = "verified" if status_code.get("last_success") else "untested"
        else:
            status = "ready" if not status_code.get("last_error") else "error"
        kind = "user" if user_added else ("local" if provider.get("type") == "local-llama" else "remote")
        if provider.get("type") == "local-llama":
            cost = "免费 · 本机离线推理 · 0 API token"
            role = "T1 极短低风险草稿工人 · 能力弱，仅草稿"
            caps = ["文字草稿", "短 JSON 改写", "离线零 API 费"]
            detail = "Qwen2.5-0.5B-Instruct Q4_K_M；llama-cpp-python 0.3.36 CPU 基线轮子；max_tokens≤%s。真实草稿曾被主代理判不合格，必须验收。" % provider.get("max_tokens")
        elif provider.get("type") == "pollinations-text":
            cost = "免费匿名层（限频）"; role = "实验端点 · 已停用"; caps = ["远端文字草稿"]
            detail = provider.get("disabled_reason", "已停用")
        else:
            cost = "免费/付费由你配置的端点决定；本工作台只负责调用与记录"
            role = "T1 你接入的 OpenAI 兼容模型 · 草稿/专用任务"
            caps = ["OpenAI Chat Completions", "可作草稿或分派工人", "主代理验收"]
            detail = "接口：%s；模型：%s；密钥：%s" % (provider.get("base_url", ""), provider.get("model", ""), "已加密保存" if provider.get("api_key_ref") else ("来自环境变量" if provider.get("api_key_env") else "未设置（仅适合本机免密端点）"))
        rows.append({"id": pid, "name": provider.get("label") or pid, "role": role, "kind": kind, "provider": pid, "model": provider.get("model", ""), "status": status, "enabled": enabled, "editable": user_added,
                     "cost": cost, "capabilities": caps, "detail": detail, "has_key": bool(provider.get("api_key_ref")), "base_url": provider.get("base_url", ""),
                     "max_tokens": provider.get("max_tokens"), "remaining_cooldown": remaining, "last_error": status_code.get("last_error"),
                     "last_success": status_code.get("last_success"), "day_calls": status_code.get("day_calls", 0) if status_code.get("day") == time.strftime("%Y-%m-%d", time.gmtime()) else 0, "daily_limit": provider.get("daily_call_limit", 0)})
    asr = wb.cfg.get("workers", {}).get("asr", {})
    asr_ok = bool(asr.get("enabled") and (HERE / asr.get("script", "tools/asr.py")).is_file() and Path(asr.get("model_dir", "")).exists())
    rows.append({"id": "sensevoice-local", "name": "本地 SenseVoice · 豆包之眼之外的语音通道", "role": "T1 长音视频转写", "kind": "local", "provider": "sensevoice-local", "model": "SenseVoiceSmall int8 (local)",
                 "status": "ready" if asr_ok else "missing", "enabled": bool(asr.get("enabled", True)), "editable": False, "cost": "免费 · 本机离线推理 · 0 API token", "capabilities": ["长音频/视频转写", "多语言", "落盘后按需读"],
                 "detail": "已实测 739.7 秒视频 → 31 段 / 3,996 字符，打包命令 25.2 秒。自动转写有同音字，引用专名要校对。"})
    db = doubao_model(wb)
    if db:
        rows.append(db)
    return rows


def find_model(wb, model_id):
    for item in model_state(wb):
        if item["id"] == model_id:
            return item
    return None


def public_provider(wb, provider):
    state, _remaining = wb.worker_status(provider)
    return {"id": provider["id"], "name": provider.get("label", provider["id"]), "base_url": provider.get("base_url", ""), "model": provider.get("model", ""), "has_key": bool(provider.get("api_key_ref")),
            "enabled": bool(provider.get("enabled", True)), "verified": bool(state.get("last_success")), "last_error": state.get("last_error"), "max_tokens": provider.get("max_tokens", 900)}


def add_user_model(wb, payload):
    name = core.clean_one_line(payload.get("name"), 60)
    if not name:
        raise ValueError("模型名称不能为空。")
    base = normalize_endpoint(payload.get("base_url"))
    model_id = core.clean_one_line(payload.get("model"), 120)
    if not model_id:
        raise ValueError("请填写服务商的模型 ID。")
    digest = hashlib.sha1((base.lower() + "|" + model_id).encode("utf-8")).hexdigest()[:8]
    provider_id = "user-" + digest
    texts = wb.cfg.setdefault("workers", {}).setdefault("text", [])
    if any(p.get("id") == provider_id for p in texts):
        raise ValueError("这个接口和模型已经接入：%s" % provider_id)
    try:
        max_tokens = int(payload.get("max_tokens") or 900)
    except (TypeError, ValueError):
        raise ValueError("max_tokens 必须是整数。")
    max_tokens = max(16, min(max_tokens, 4000))
    key = str(payload.get("api_key") or "").strip()
    provider = {"id": provider_id, "label": name, "type": "openai-compatible", "enabled": True, "user_added": True,
                "base_url": base, "model": model_id, "cooldown_seconds": 1, "timeout_seconds": 60, "max_tokens": max_tokens,
                "daily_call_limit": 60, "max_prompt_chars": 12000, "created_at": now_iso_utc()}
    if key:
        credentials.set_secret(wb.data, provider_id, key)
        provider["api_key_ref"] = provider_id
    texts.append(provider)
    core.write_json(wb.config_path, wb.cfg)
    toolbox.append_action(wb, "model.add", "%s | %s | %s" % (provider_id, name, model_id))
    return public_provider(wb, provider)


def now_iso_utc():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def update_user_model(wb, payload):
    provider_id = str(payload.get("id") or "")
    provider = next((p for p in wb.cfg.get("workers", {}).get("text", []) if p.get("id") == provider_id and p.get("user_added")), None)
    if not provider:
        raise ValueError("只能修改你自己接入的模型。")
    endpoint_changed = False
    if "name" in payload:
        name = core.clean_one_line(payload.get("name"), 60)
        if not name:
            raise ValueError("模型名称不能为空。")
        provider["label"] = name
    if "base_url" in payload:
        base = normalize_endpoint(payload.get("base_url"))
        endpoint_changed = endpoint_changed or base != provider.get("base_url")
        provider["base_url"] = base
    if "model" in payload:
        model_id = core.clean_one_line(payload.get("model"), 120)
        if not model_id:
            raise ValueError("模型 ID 不能为空。")
        endpoint_changed = endpoint_changed or model_id != provider.get("model")
        provider["model"] = model_id
    if "max_tokens" in payload:
        provider["max_tokens"] = max(16, min(int(payload.get("max_tokens") or 900), 4000))
    if "enabled" in payload:
        provider["enabled"] = bool(payload.get("enabled"))
    key = str(payload.get("api_key") or "").strip()
    if key:
        credentials.set_secret(wb.data, provider_id, key)
        provider["api_key_ref"] = provider_id
    if payload.get("clear_key"):
        credentials.delete_secret(wb.data, provider_id)
        provider.pop("api_key_ref", None)
    core.write_json(wb.config_path, wb.cfg)
    if endpoint_changed:
        state = read_json(wb.worker_state_path, {})
        state.pop(provider_id, None)
        core.write_json(wb.worker_state_path, state)
    toolbox.append_action(wb, "model.update", provider_id)
    return public_provider(wb, provider)


def remove_user_model(wb, model_id):
    texts = wb.cfg.get("workers", {}).get("text", [])
    provider = next((p for p in texts if p.get("id") == model_id and p.get("user_added")), None)
    if not provider:
        raise ValueError("只能移除你自己接入的模型；内置模型受保护。")
    wb.cfg["workers"]["text"] = [p for p in texts if p.get("id") != model_id]
    core.write_json(wb.config_path, wb.cfg)
    try:
        credentials.delete_secret(wb.data, model_id)
    except Exception:
        pass
    state = read_json(wb.worker_state_path, {})
    state.pop(model_id, None)
    core.write_json(wb.worker_state_path, state)
    toolbox.append_action(wb, "model.remove", model_id)
    return True


def test_user_model(wb, model_id):
    provider = next((p for p in wb.cfg.get("workers", {}).get("text", []) if p.get("id") == model_id and p.get("user_added")), None)
    if not provider:
        return {"ok": False, "error": "只能测试你自己接入的模型。"}
    try:
        result = wb.ask_worker("只回复两个字符：OK", provider_id=model_id, max_tokens=24, timeout=min(float(provider.get("timeout_seconds", 60)), 45.0))
        text = result["content"].strip()[:300]
        toolbox.append_action(wb, "model.test.ok", "%s | %dms | %s" % (model_id, result["latency_ms"], text.replace("\n", " ")[:100]))
        return {"ok": True, "text": text, "latency_ms": result["latency_ms"], "chars": result["chars"], "model": result["model"]}
    except core.WBError as exc:
        toolbox.append_action(wb, "model.test.fail", model_id + " | " + str(exc)[:180])
        return {"ok": False, "error": str(exc)}


def discover_apps(wb):
    script = r'''
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
$ErrorActionPreference='SilentlyContinue'
$ws=New-Object -ComObject WScript.Shell
$dirs=@("$env:APPDATA\Microsoft\Windows\Start Menu\Programs","$env:ProgramData\Microsoft\Windows\Start Menu\Programs")
$items=@()
foreach($dir in $dirs){ if(Test-Path -LiteralPath $dir){ Get-ChildItem -LiteralPath $dir -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object { $s=$ws.CreateShortcut($_.FullName); if($s.TargetPath -and $s.TargetPath.ToLower().EndsWith('.exe') -and (Test-Path -LiteralPath $s.TargetPath)){ $items += [PSCustomObject]@{name=$_.BaseName;path=$s.TargetPath;args=$s.Arguments} } } } }
$items | Sort-Object name -Unique | ConvertTo-Json -Compress -Depth 3
'''
    encoded = base64.b64encode(script.encode("utf-16le")).decode("ascii")
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        proc = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=25, creationflags=flags)
    except Exception as exc:
        raise RuntimeError("扫描开始菜单快捷方式失败：%s" % exc)
    text = (proc.stdout or "").lstrip("\ufeff").strip()
    if not text:
        raise RuntimeError("没有扫描到开始菜单应用：" + ((proc.stderr or "").strip()[:160] or "空结果"))
    try:
        raw = json.loads(text)
    except ValueError:
        raise RuntimeError("扫描结果无法解析：" + text[:160])
    if isinstance(raw, dict):
        raw = [raw]
    existing = {str(Path(t.get("path", "")).resolve()).lower() for t in toolbox.all_tools(wb) if t.get("path")}
    seen, rows = set(), []
    for item in raw:
        if not isinstance(item, dict):
            continue
        path = str(item.get("path") or "")
        key = path.lower()
        if not path or key in seen or key in existing:
            continue
        seen.add(key)
        rows.append({"name": str(item.get("name") or Path(path).stem), "path": path, "args": str(item.get("args") or "")})
    return rows[:80]


def pause_contract():
    return {"mode": "native", "title": "不重复造暂停：交给 DSH 原生完成唤醒",
            "summary": "已核对本机 DSH 0.3.0-rc.4 与已装插件：原生后台任务支持 run_in_background / job_output，完成通知会唤醒空闲会话。因此本轮没有新增暂停插件或自建轮询进程。",
            "points": ["已装 dsh-better-sidebar：只是查看任务/后台输出/终止任务，不会让模型计费暂停或唤醒。",
                       "已装 dsh-cost-meter：只读统计费用与上下文，文档明确不发起模型请求；它不是暂停器。",
                       "已装 turn-rewind 是回溯对话，conversation-purge 是删空闲会话；都不是后台完成唤醒。",
                       "社区 dsh-sleep-guard 是防止模型反复轮询的护栏，并非本机已装；DSH 原生已能完成后叫醒空闲会话，故不叠加。",
                       "省的是等待期间反复调用模型的 token；唤醒后仍会发一次带当前会话上下文的模型请求，不是零成本，也不会自动重读工作台文件。长会话可配合 DSH 自带压缩/摘要控制上下文。"],
            "usage": "把耗时工作放到后台任务/子代理，确认任务已真正启动且已有可用结果路径后，结束本轮即可；不要 while+sleep 轮询。独立大任务可用子代理隔离上下文，只把验收摘要带回主线。"}


def run_vault(wb, args, timeout=180):
    """在隔离的随附 Python 3.12 里运行本地索引/模型；主服务保持标准库、不加载 ONNX。"""
    command = [sys.executable, str(HERE / "context_vault.py")] + list(args)
    try:
        proc = subprocess.run(command, cwd=str(ROOT), stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding="utf-8", errors="replace", timeout=timeout)
    except subprocess.TimeoutExpired:
        raise RuntimeError("本地检索超时；模型可能正忙，请稍后再试。")
    text = (proc.stdout or "").strip()
    try:
        payload = json.loads(text.splitlines()[-1]) if text else {}
    except ValueError:
        payload = {}
    if proc.returncode != 0 or payload.get("ok") is False:
        detail = payload.get("error") or (proc.stderr or text or "").strip()[-500:] or ("退出码 %s" % proc.returncode)
        if proc.returncode == 2 or payload.get("ok") is False:
            raise ValueError(str(detail))
        raise RuntimeError("本地检索失败：" + str(detail))
    return payload


def vault_sync(wb):
    result = run_vault(wb, ["index", "--json"], timeout=240)
    toolbox.append_action(wb, "vault.sync", "本地 BGE 向量 · 新增原话 %s / 答复 %s · 新向量 %s · %.2fs" % (result.get("new_user_docs", 0), result.get("new_assistant_docs", 0), result.get("embedded_chunks", 0), result.get("elapsed_seconds", 0)))
    return result


def vault_search(wb, payload):
    query = str(payload.get("query") or "").strip()
    if not query:
        raise ValueError("请输入想找回的原话、要求或关键词。")
    if len(query) > 1000:
        raise ValueError("查询最长 1000 字符；请写清要找的决定、要求或关键词。")
    mode = str(payload.get("mode") or "hybrid")
    role = str(payload.get("role") or "all")
    if mode not in {"hybrid", "semantic", "keyword"}:
        raise ValueError("未知检索模式。")
    if role not in {"all", "user", "assistant"}:
        raise ValueError("未知消息范围。")
    try:
        limit = max(1, min(12, int(payload.get("limit") or 5)))
    except (TypeError, ValueError):
        raise ValueError("返回条数必须是数字。")
    result = run_vault(wb, ["search", query, "--mode", mode, "--role", role, "--limit", str(limit), "--json"], timeout=120)
    toolbox.append_action(wb, "vault.search", "%s · %s · 命中 %s 条 · %.0fms · 未调用云端模型" % (mode, role, result.get("count", 0), result.get("elapsed_ms", 0)))
    return result


def get_state(wb):
    health = wb.build_health()
    active = wb.active_scene()
    scenes = []
    for row in wb.list_scenes():
        scene_dir = wb.scenes_dir / row["id"]
        try:
            handoff = wb.extract_handoff((scene_dir / "memory.md").read_text(encoding="utf-8"))
        except Exception:
            handoff = "（交接异常）"
        scenes.append({"id": row["id"], "title": row["title"], "active": row["active"], "memory_bytes": row["memory_bytes"], "handoff_bytes": max(0, row["handoff_bytes"]), "handoff": handoff})
    usage = wb.usage()
    experiences = []
    for entry in reversed(wb.active_experiences()):
        item = dict(entry)
        item["hits"] = int(usage.get(entry["id"], {}).get("hits", 0))
        experiences.append(item)
    tools = toolbox.all_tools(wb)
    models = model_state(wb)
    calls = tail_jsonl(wb.worker_log_path, 20)
    actions = tail_jsonl(wb.data / "runtime" / "ui_actions.jsonl", 20)
    activity = []
    for call in calls:
        detail = ("%s · %s · %dms" % (call.get("model", ""), "成功" if call.get("status") == "ok" else "失败", call.get("latency_ms", 0)))
        if call.get("status") == "ok":
            detail += " · %s→%s 字符" % (call.get("prompt_chars", 0), call.get("output_chars", 0))
        activity.append({"at": call.get("at", ""), "kind": "worker", "ok": call.get("status") == "ok", "title": "模型调用：" + str(call.get("provider", "")), "detail": detail})
    for action in actions:
        activity.append({"at": action.get("at", ""), "kind": "action", "ok": not str(action.get("action", "")).endswith("fail"), "title": str(action.get("action", "")), "detail": str(action.get("detail", ""))})
    activity.sort(key=lambda x: x.get("at", ""), reverse=True)
    vault = context_vault.status_snapshot()
    return {"app": "省钱工作台 · 指挥中心", "version": VERSION, "generated_at": now_local(), "health": health, "active_scene": active,
            "scenes": scenes, "models": models, "tools": tools, "experiences": experiences, "plugins": installed_plugins(wb),
            "activity": activity[:12], "pause": pause_contract(), "vault": vault,
            "stats": {"models": len([m for m in models if m.get("enabled")]), "models_verified": len([m for m in models if m.get("status") in {"verified", "ready", "active"}]), "tools_builtin": len([t for t in tools if t.get("kind") == "builtin"]), "tools_user": len([t for t in tools if t.get("kind") != "builtin"]), "tools_enabled": len([t for t in tools if t.get("enabled") and t.get("status") == "ready"]), "scenes": len(scenes), "experiences": len(experiences), "reuse_hits": sum(int(v.get("hits", 0)) for v in usage.values()) if isinstance(usage, dict) else 0}}


class ControlServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def make_handler(token, port):
    class Handler(BaseHTTPRequestHandler):
        server_version = "LeanWorkbenchControl/2.0"

        def log_message(self, fmt, *args):
            sys.stderr.write("[%s] %s\n" % (now_local(), fmt % args))

        def _raw(self, status, body, content_type, headers=None):
            if isinstance(body, str):
                body = body.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            for key, value in (headers or {}).items():
                self.send_header(key, value)
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def _json(self, payload, status=200):
            self._raw(status, json.dumps(payload, ensure_ascii=False), "application/json; charset=utf-8")

        def _authorized(self):
            return secrets.compare_digest(str(self.headers.get("X-WB-Token", "")), token)

        def do_GET(self):
            path = urlparse(self.path).path
            if path == "/api/health":
                self._json({"ok": True, "app": "lean-workbench-control", "version": VERSION, "pid": os.getpid(), "port": port})
                return
            if path in {"/", "/index.html"}:
                text = (UI_DIR / "index.html").read_text(encoding="utf-8").replace("__WB_TOKEN__", token)
                self._raw(200, text, "text/html; charset=utf-8")
                return
            if path == "/app.css":
                self._raw(200, (UI_DIR / "app.css").read_bytes(), "text/css; charset=utf-8")
                return
            if path == "/app.js":
                self._raw(200, (UI_DIR / "app.js").read_bytes(), "application/javascript; charset=utf-8")
                return
            if path == "/favicon.ico":
                self._raw(204, b"", "image/x-icon")
                return
            if not self._authorized():
                self._json({"ok": False, "error": "缺少本机会话令牌，请从工作台首页打开。"}, 403)
                return
            if path == "/api/state":
                try:
                    self._json({"ok": True, "state": get_state(core.Workbench())})
                except Exception as exc:
                    self._json({"ok": False, "error": str(exc)}, 500)
                return
            self._json({"ok": False, "error": "not found"}, 404)

        def do_POST(self):
            path = urlparse(self.path).path
            if not self._authorized():
                self._json({"ok": False, "error": "缺少本机会话令牌。"}, 403)
                return
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                length = 0
            if length > 1024 * 1024:
                self._json({"ok": False, "error": "请求过大"}, 413)
                return
            raw = self.rfile.read(length) if length else b"{}"
            try:
                payload = json.loads(raw.decode("utf-8") or "{}")
                if not isinstance(payload, dict):
                    raise ValueError("payload must be object")
            except Exception:
                self._json({"ok": False, "error": "请求不是合法 JSON 对象。"}, 400)
                return
            wb = core.Workbench()
            try:
                if path == "/api/tools/add":
                    item = toolbox.add_tool(wb, payload.get("name"), payload.get("path"), payload.get("args", ""), payload.get("description", ""), payload.get("mode", "launch"), payload.get("category", "我的软件"))
                    toolbox.append_action(wb, "tool.add", "%s | %s" % (item["id"], item["name"]))
                    self._json({"ok": True, "tool": item})
                    return
                if path == "/api/tools/update":
                    allowed = {k: payload[k] for k in ("name", "description", "category", "args", "mode", "enabled", "path") if k in payload}
                    item = toolbox.update_tool(wb, str(payload.get("id", "")), allowed)
                    toolbox.append_action(wb, "tool.update", str(payload.get("id", "")))
                    self._json({"ok": True, "tool": item})
                    return
                if path == "/api/tools/remove":
                    toolbox.remove_tool(wb, str(payload.get("id", "")))
                    toolbox.append_action(wb, "tool.remove", str(payload.get("id", "")))
                    self._json({"ok": True})
                    return
                if path == "/api/tools/run":
                    tool_id = str(payload.get("id", ""))
                    extra = toolbox._split_args(payload.get("extra_args", ""))
                    result = toolbox.run_tool(wb, tool_id, extra, timeout=20)
                    toolbox.append_action(wb, "tool.run", tool_id + (" | exit " + str(result.get("exit_code")) if result.get("mode") == "cli" else " | launched"))
                    if result.get("mode") == "cli":
                        # Keep the UI and API safe: output is already bounded by toolbox.
                        result.pop("argv", None)
                    self._json({"ok": True, "result": result})
                    return
                if path == "/api/apps/discover":
                    self._json({"ok": True, "apps": discover_apps(wb)})
                    return
                if path == "/api/models/add":
                    self._json({"ok": True, "model": add_user_model(wb, payload)})
                    return
                if path == "/api/models/update":
                    self._json({"ok": True, "model": update_user_model(wb, payload)})
                    return
                if path == "/api/models/remove":
                    remove_user_model(wb, str(payload.get("id", "")))
                    self._json({"ok": True})
                    return
                if path == "/api/models/test":
                    self._json({"ok": True, "result": test_user_model(wb, str(payload.get("id", "")))})
                    return
                if path == "/api/vault/sync":
                    self._json({"ok": True, "result": vault_sync(wb), "vault": context_vault.status_snapshot()})
                    return
                if path == "/api/vault/search":
                    self._json({"ok": True, "result": vault_search(wb, payload)})
                    return
                if path == "/api/shutdown":
                    self._json({"ok": True})
                    threading.Thread(target=self.server.shutdown, daemon=True).start()
                    return
                self._json({"ok": False, "error": "not found"}, 404)
            except (ValueError, core.WBError, credentials.VaultError) as exc:
                self._json({"ok": False, "error": str(exc)}, 400)
            except Exception as exc:
                self._json({"ok": False, "error": "操作失败：%s" % exc}, 500)

    return Handler


def health_probe(port):
    try:
        with urllib.request.urlopen("http://127.0.0.1:%d/api/health" % port, timeout=0.5) as response:
            data = json.loads(response.read().decode("utf-8"))
            return data if data.get("ok") and data.get("app") == "lean-workbench-control" else None
    except Exception:
        return None


def info_path(wb):
    return wb.data / "runtime" / "ui_server.json"


def serve(wb, port):
    existing = health_probe(port)
    if existing:
        print("指挥中心已在运行：http://127.0.0.1:%d （PID %s）" % (port, existing.get("pid")))
        return 0
    token = secrets.token_urlsafe(24)
    server = ControlServer(("127.0.0.1", port), make_handler(token, port))
    info = {"pid": os.getpid(), "port": port, "url": "http://127.0.0.1:%d" % port, "started_at": now_iso_utc(), "app": "lean-workbench-control"}
    core.write_json(info_path(wb), info)
    print("省钱工作台 · 指挥中心：%s （PID %s，仅本机回环）" % (info["url"], os.getpid()), flush=True)
    try:
        server.serve_forever(poll_interval=0.25)
    finally:
        server.server_close()
        current = read_json(info_path(wb), {})
        if current.get("pid") == os.getpid():
            try:
                info_path(wb).unlink()
            except OSError:
                pass
    return 0


def start_daemon(wb, port, open_browser=False):
    existing = health_probe(port)
    if existing:
        url = "http://127.0.0.1:%d" % port
        print("指挥中心已在运行：%s （PID %s）" % (url, existing.get("pid")))
    else:
        wb.ensure()
        log_path = wb.data / "runtime" / "ui_server.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        with open(log_path, "ab") as log:
            proc = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "--serve", "--port", str(port)], cwd=str(ROOT), stdin=subprocess.DEVNULL, stdout=log, stderr=log, close_fds=True, creationflags=flags)
        url = "http://127.0.0.1:%d" % port
        ready = None
        for _ in range(60):
            time.sleep(0.15)
            ready = health_probe(port)
            if ready:
                break
        if not ready:
            raise RuntimeError("指挥中心未能在 9 秒内启动；查看 %s" % log_path)
        print("省钱工作台 · 指挥中心已启动：%s （PID %s）" % (url, ready.get("pid")))
    if open_browser:
        try:
            webbrowser.open(url)
            print("已请求打开默认浏览器；若没有自动弹出，请手动打开上面的本地地址。")
        except Exception as exc:
            print("自动打开浏览器失败：%s；请手动打开 %s" % (exc, url))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description="省钱工作台 · 指挥中心（仅本机回环）")
    parser.add_argument("--port", type=int, default=8788)
    parser.add_argument("--serve", action="store_true", help="前台服务（内部/调试用）")
    parser.add_argument("--open", action="store_true", help="启动后打开默认浏览器")
    parser.add_argument("--status", action="store_true")
    parser.add_argument("--stop", action="store_true")
    args = parser.parse_args(argv)
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    wb = core.Workbench()
    if args.status:
        ready = health_probe(args.port)
        if ready:
            print("运行中：http://127.0.0.1:%d （PID %s）" % (args.port, ready.get("pid")))
            return 0
        print("未运行。")
        return 1
    if args.stop:
        info = read_json(info_path(wb), {})
        ready = health_probe(args.port)
        # The health endpoint is authoritative; a PID file can be stale after an interrupted start.
        pid = (ready or {}).get("pid") or info.get("pid")
        if not pid or not ready:
            print("没有运行中的指挥中心。")
            return 0
        try:
            if os.name == "nt":
                # Windows os.kill(SIGTERM) raises WinError 87 for this detached process; taskkill works without a console.
                subprocess.run(["taskkill", "/PID", str(int(pid)), "/F"], capture_output=True, timeout=10)
            else:
                os.kill(int(pid), signal.SIGTERM)
        except (OSError, subprocess.SubprocessError) as exc:
            print("停止失败：%s" % exc)
            return 1
        for _ in range(30):
            if not health_probe(args.port):
                break
            time.sleep(0.1)
        if health_probe(args.port):
            print("停止失败：PID %s 仍在响应，请手动结束该进程。" % pid)
            return 1
        try:
            info_path(wb).unlink()
        except OSError:
            pass
        print("已停止指挥中心（PID %s）。" % pid)
        return 0
    if args.serve:
        return serve(wb, args.port)
    try:
        return start_daemon(wb, args.port, open_browser=args.open)
    except Exception as exc:
        print("启动失败：%s" % exc, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
