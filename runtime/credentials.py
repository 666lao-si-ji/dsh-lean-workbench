#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Local secret vault for user-added model endpoints. Windows DPAPI (current-user scope), never returned by APIs."""
import base64
import ctypes
import json
import os
from ctypes import wintypes
from pathlib import Path


class VaultError(Exception):
    pass


class _Blob(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]


def _crypt(data, decrypt=False):
    if os.name != "nt":
        raise VaultError("本机密钥保险柜目前仅支持 Windows DPAPI；其他系统请用环境变量端点。")
    raw = base64.b64decode(data) if decrypt else data
    if not raw:
        return ""
    buffer = ctypes.create_string_buffer(raw, len(raw))
    blob = _Blob(len(raw), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_char)))
    out = _Blob()
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32
    kernel32.LocalFree.argtypes = [wintypes.HLOCAL]
    kernel32.LocalFree.restype = wintypes.HLOCAL
    try:
        if decrypt:
            ok = crypt32.CryptUnprotectData(ctypes.byref(blob), None, None, None, None, 0, ctypes.byref(out))
        else:
            ok = crypt32.CryptProtectData(ctypes.byref(blob), "Lean Workbench credential", None, None, None, 0, ctypes.byref(out))
        if not ok:
            raise ctypes.WinError()
        return ctypes.string_at(out.pbData, out.cbData)
    finally:
        if out.pbData:
            kernel32.LocalFree(out.pbData)


def _path(data_dir):
    return Path(data_dir) / "credentials.json"


def _load(data_dir):
    path = _path(data_dir)
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def _save(data_dir, value):
    path = _path(data_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
    os.replace(str(tmp), str(path))


def set_secret(data_dir, credential_id, plaintext):
    plaintext = str(plaintext or "")
    if not plaintext:
        delete_secret(data_dir, credential_id)
        return
    protected = _crypt(plaintext.encode("utf-8"))
    store = _load(data_dir)
    store[str(credential_id)] = {"scheme": "windows-dpapi-current-user", "blob": base64.b64encode(protected).decode("ascii")}
    _save(data_dir, store)


def get_secret(data_dir, credential_id):
    item = _load(data_dir).get(str(credential_id))
    if not isinstance(item, dict) or item.get("scheme") != "windows-dpapi-current-user":
        return ""
    try:
        return _crypt(item.get("blob", ""), decrypt=True).decode("utf-8")
    except Exception as exc:
        raise VaultError("无法用当前 Windows 用户解密该凭据（可能换了用户/机器）：%s" % exc)


def delete_secret(data_dir, credential_id):
    store = _load(data_dir)
    if str(credential_id) in store:
        del store[str(credential_id)]
        _save(data_dir, store)


def has_secret(data_dir, credential_id):
    return str(credential_id) in _load(data_dir)
