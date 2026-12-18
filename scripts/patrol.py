#!/usr/bin/env python3
# 本文由AI自动生成
"""Orca Agent 收件箱 — 统一巡检脚本。

流程：按窗口从 Orca 会话检索 + magpie 记录取候选 → 按 sessionId 去重 → 调用户选定的
Orca 已装 Agent（headless CLI）做语义判定 → 只把 keep=true 的写入 tickets.json。

用法:
  patrol.py run --trigger auto|manual [--dry-run] [--json]
  patrol.py precheck [--trigger auto]
  patrol.py list

状态 ~/.orca/inbox/state.json: {"covered_through": "<ISO 时间>"}
  = 上一次检索覆盖到的时间截止点（不是扫描发生的时刻）。
  auto  : from = covered_through（无则 to - activeWindowHours）; to = now - silenceMinutes
  manual: from = now - activeWindowHours; to = now（不看静默门槛）
  窗口内满足 from < last_activity <= to 的会话才进入候选；成功后 covered_through 推进到 to。
  失败（取数失败 / Agent 调用失败 / 输出非法）不推进。
"""

from __future__ import annotations

import argparse
import datetime as dt
import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from urllib.parse import unquote

INBOX_DIR = Path.home() / ".orca" / "inbox"
TICKETS_PATH = INBOX_DIR / "tickets.json"
SETTINGS_PATH = INBOX_DIR / "settings.json"
STATE_PATH = INBOX_DIR / "state.json"
LOCK_PATH = INBOX_DIR / "patrol.lock"

# 两边的搜索接口都只有关键词检索（没有 list-all），用一组固定探测词并集来枚举近期会话。
PROBE_WORDS = ("a", "e", "的", "the", "1")
SEARCH_PAGE_LIMIT = 100  # orca search / magpie search 各自的单页上限（接口硬限制）
MAX_TEXT_CHARS = 800
MAX_FILES = 8
MAX_SUMMARY_CHARS = 300

# 默认值；实际以 ~/.orca/inbox/settings.json 为准（由插件设置页维护）。
DEFAULT_SETTINGS: dict[str, Any] = {
    "silenceMinutes": 20,
    "activeWindowHours": 48,
    "excludeTitleKeywords": [],
    "patrolAgent": "",
    "sampleLimit": 50,
    "patrolTimeoutSeconds": 180,
    "magpieBin": "",
}

FILE_EXT_ALLOW = (
    ".md", ".markdown", ".html", ".htm", ".pdf", ".xlsx", ".xls", ".csv",
    ".docx", ".doc", ".pptx", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4",
    ".mov", ".txt", ".json",
)
FILE_EXCLUDE_PARTS = ("/.git/", "/node_modules/", "/__pycache__/", "/.orca/types/", "/.cache/")

AGENT_ALIASES = {"agy": "antigravity"}

# 有 headless 一次性调用适配器的 Orca Agent（用 orca agent installed 的 id 做 key）。
HEADLESS_AGENTS = ("claude", "codebuddy", "codex", "opencode", "antigravity")
AGENT_BINARIES = {"claude": "claude", "codebuddy": "codebuddy", "codex": "codex", "opencode": "opencode", "antigravity": "agy"}


class PatrolError(Exception):
    pass


# ---------------------------------------------------------------- 基础工具

def now_local() -> dt.datetime:
    return dt.datetime.now().astimezone()


def parse_iso(value: Any) -> dt.datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = dt.datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.astimezone()


def run_cli(args: list[str], timeout: float = 20, cwd: str | None = None) -> tuple[int, str, str]:
    try:
        proc = subprocess.run(args, capture_output=True, text=True, timeout=timeout, cwd=cwd)
        return proc.returncode, proc.stdout, proc.stderr
    except subprocess.TimeoutExpired:
        return 1, "", f"timeout after {timeout}s: {' '.join(args[:3])}"
    except FileNotFoundError:
        return 127, "", f"not found: {args[0]}"
    except Exception as exc:  # noqa: BLE001
        return 1, "", str(exc)


def run_orca(args: list[str], timeout: float = 30) -> tuple[int, str, str]:
    return run_cli([os.environ.get("ORCA_CLI_COMMAND", "orca"), *args], timeout=timeout)


def atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".tmp.{os.getpid()}")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


# ---------------------------------------------------------------- 设置 / 状态 / 工单

def load_settings() -> dict[str, Any]:
    settings = dict(DEFAULT_SETTINGS)
    try:
        raw = json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            settings.update(raw)
    except Exception:  # noqa: BLE001
        pass
    def num(key: str, minimum: float) -> float:
        try:
            v = float(settings.get(key))
        except (TypeError, ValueError):
            v = float(DEFAULT_SETTINGS[key])
        return max(minimum, v)
    settings["silenceMinutes"] = num("silenceMinutes", 0)
    settings["activeWindowHours"] = num("activeWindowHours", 1)
    settings["sampleLimit"] = int(num("sampleLimit", 1))
    settings["patrolTimeoutSeconds"] = num("patrolTimeoutSeconds", 10)
    kws = settings.get("excludeTitleKeywords")
    settings["excludeTitleKeywords"] = [str(k) for k in kws] if isinstance(kws, list) else []
    settings["patrolAgent"] = str(settings.get("patrolAgent") or "").strip()
    settings["magpieBin"] = str(settings.get("magpieBin") or "").strip()
    return settings


def load_state() -> dict[str, Any]:
    try:
        raw = json.loads(STATE_PATH.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            return raw
    except Exception:  # noqa: BLE001
        pass
    return {}


def save_state(state: dict[str, Any]) -> None:
    atomic_write_json(STATE_PATH, state)


def load_tickets() -> dict[str, Any]:
    if not TICKETS_PATH.exists():
        return {"version": 1, "updated_at": None, "tickets": {}}
    try:
        data = json.loads(TICKETS_PATH.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("tickets"), dict):
            return data
    except Exception:  # noqa: BLE001
        pass
    return {"version": 1, "updated_at": None, "tickets": {}}


def save_tickets(data: dict[str, Any]) -> None:
    data["updated_at"] = now_local().isoformat(timespec="seconds")
    atomic_write_json(TICKETS_PATH, data)


# ---------------------------------------------------------------- 窗口 & 候选

def compute_window(trigger: str, settings: dict[str, Any], state: dict[str, Any], now: dt.datetime) -> tuple[dt.datetime, dt.datetime]:
    silence = dt.timedelta(minutes=float(settings["silenceMinutes"]))
    window = dt.timedelta(hours=float(settings["activeWindowHours"]))
    if trigger == "manual":
        to = now
        frm = to - window
        return frm, to
    # auto
    to = now - silence
    covered = parse_iso(state.get("covered_through"))
    frm = covered if covered is not None else to - window
    if frm < to - window:
        frm = to - window
    return frm, to


def extract_files(text: str) -> list[str]:
    if not text:
        return []
    found: list[str] = []

    def add(path: str) -> None:
        path = path.rstrip(".,;:")
        if not path or path in found:
            return
        if any(part in path for part in FILE_EXCLUDE_PARTS):
            return
        if path.lower().endswith(FILE_EXT_ALLOW) and path not in found:
            found.append(path)

    for m in re.finditer(r"file:///([^\s\)\]>\"'`]+)", text):
        add("/" + unquote(m.group(1)))
    home_prefix = str(Path.home())
    for m in re.finditer(re.escape(home_prefix) + r"/[^\s\)\]>\"'`，。；：、]+", text):
        add(m.group(0))
    return found[:MAX_FILES]


def is_excluded_title(title: str, keywords: list[str]) -> bool:
    if not title or not keywords:
        return False
    low = title.lower()
    return any(kw.strip() and kw.strip().lower() in low for kw in keywords)


def normalize_agent(agent: Any) -> str:
    name = str(agent or "").strip()
    return AGENT_ALIASES.get(name, name)


def _make_record(*, source: str, agent: str, sid: str, title: str, cwd: str | None,
                 last_activity: dt.datetime, text: str, aliases: list[str]) -> dict[str, Any]:
    title = (title or "").strip() or "(untitled)"
    text = (text or "").strip()[:MAX_TEXT_CHARS]
    return {
        "key": f"session:{sid}",
        "session_id": sid,
        "source": source,
        "agent": normalize_agent(agent),
        "title": title,
        "cwd": cwd,
        "last_activity_at": int(last_activity.timestamp() * 1000),
        "text": text,
        "aliases": [a for a in aliases if a],
        "files": extract_files(text),
    }


def _orca_index_enabled(timeout: float) -> bool:
    rc, out, err = run_orca(["search", "--index-status", "--json"], timeout=timeout)
    if rc != 0:
        raise PatrolError(f"检查 Orca 会话检索状态失败：{err.strip() or 'orca search 失败'}")
    try:
        data = json.loads(out)
    except json.JSONDecodeError as exc:
        raise PatrolError(f"Orca 会话检索状态返回无法解析：{exc}") from exc
    return bool((data.get("result") or {}).get("enabled"))


def _read_last_message(orca_session_id: str, timeout: float) -> str:
    """取 Orca 会话的最后一条消息文本（主判断依据；搜索片段只是关键词命中处）。"""
    rc, out, err = run_orca(
        ["agent", "read", f"orca_session_id:{orca_session_id}", "--limit", "100", "--json"],
        timeout=min(timeout, 20),
    )
    if rc != 0:
        return ""
    try:
        result = json.loads(out).get("result") or {}
        entries = result.get("entries") or []
    except Exception:  # noqa: BLE001
        return ""
    fallback = ""
    for entry in reversed(entries):
        if not isinstance(entry, dict) or entry.get("kind") != "message":
            continue
        text = entry.get("text")
        if not isinstance(text, str) or not text.strip():
            continue
        if entry.get("role") == "assistant":
            return text.strip()
        if not fallback:
            fallback = text.strip()
    return fallback


def _enrich_last_messages(records: list[dict[str, Any]], timeout: float) -> None:
    targets = [(rec, rec["aliases"][0]) for rec in records if rec.get("aliases")]
    if not targets:
        return

    def work(item: tuple[dict[str, Any], str]) -> None:
        rec, orca_sid = item
        text = _read_last_message(orca_sid, timeout)
        if text:
            rec["text"] = text[:MAX_TEXT_CHARS]
            rec["files"] = extract_files(text)

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(work, targets))


def fetch_orca_records(frm: dt.datetime, to: dt.datetime, timeout: float) -> list[dict[str, Any]]:
    if not _orca_index_enabled(timeout):
        raise PatrolError("Orca 会话搜索未开启：请在 Orca 设置 → 智能体会话搜索 → 开启「本地 Mac」")
    records: dict[str, dict[str, Any]] = {}
    since_iso = frm.isoformat(timespec="seconds")
    for word in PROBE_WORDS:
        cursor: str | None = None
        while True:
            args = ["search", "--query", word, "--since", since_iso, "--sort", "newest",
                    "--limit", str(SEARCH_PAGE_LIMIT), "--json"]
            if cursor:
                args += ["--cursor", cursor]
            rc, out, err = run_orca(args, timeout=timeout)
            if rc != 0:
                raise PatrolError(f"Orca 会话检索失败：{err.strip() or f'exit {rc}'}")
            try:
                data = json.loads(out)
            except json.JSONDecodeError as exc:
                raise PatrolError(f"Orca 会话检索返回无法解析：{exc}") from exc
            result = data.get("result") or {}
            if result.get("kind") == "unavailable":
                raise PatrolError(f"Orca 会话检索不可用：{result.get('reason') or 'unknown'}")
            hits = result.get("hits") or []
            stop_old = False
            for hit in hits:
                if not isinstance(hit, dict):
                    continue
                ts = parse_iso(hit.get("updatedAt"))
                if ts is None:
                    continue
                if ts < frm:
                    stop_old = True  # 结果按 newest 排序，再往后都更旧
                    continue
                if ts > to:
                    continue
                sid = hit.get("sessionId") or hit.get("session_id") or hit.get("id")
                if not isinstance(sid, str) or not sid:
                    continue
                evidence = hit.get("evidence") if isinstance(hit.get("evidence"), dict) else {}
                alias = ((hit.get("structuredSession") or {}).get("sessionId") or "") if isinstance(hit.get("structuredSession"), dict) else ""
                rec = _make_record(
                    source="orca",
                    agent=str(hit.get("agent") or ""),
                    sid=sid,
                    title=str(hit.get("title") or ""),
                    cwd=hit.get("cwd") if isinstance(hit.get("cwd"), str) else None,
                    last_activity=ts,
                    text=str(evidence.get("snippet") or ""),
                    aliases=[alias] if isinstance(alias, str) and alias else [],
                )
                prev = records.get(sid)
                if prev is None or rec["last_activity_at"] >= prev["last_activity_at"]:
                    records[sid] = rec
            page = result.get("page") or {}
            if stop_old or not page.get("hasMore") or not page.get("cursor"):
                break
            cursor = str(page["cursor"])
    result_list = list(records.values())
    _enrich_last_messages(result_list, timeout)
    return result_list


def resolve_magpie(settings: dict[str, Any]) -> str:
    configured = settings.get("magpieBin") or ""
    if configured:
        if Path(configured).expanduser().exists():
            return str(Path(configured).expanduser())
        found = shutil.which(configured)
        if found:
            return found
        raise PatrolError(f"magpieBin 不存在：{configured}")
    found = shutil.which("magpie")
    if not found:
        raise PatrolError("找不到 magpie 可执行文件（PATH 里没有），请在设置里填 magpieBin")
    return found


def fetch_magpie_records(frm: dt.datetime, to: dt.datetime, settings: dict[str, Any], timeout: float) -> list[dict[str, Any]]:
    binary = resolve_magpie(settings)
    # magpie --days 是日历天（含今天），不是滚动小时：按 from 的日期换算。
    days = max(1, (now_local().date() - frm.astimezone().date()).days + 1)
    records: dict[str, dict[str, Any]] = {}
    for word in PROBE_WORDS:
        args = [binary, "sessions", "search", word, "--days", str(days),
                "--limit", str(SEARCH_PAGE_LIMIT), "--json"]
        rc, out, err = run_cli(args, timeout=timeout)
        if rc != 0:
            raise PatrolError(f"magpie 会话检索失败：{err.strip() or f'exit {rc}'}")
        try:
            data = json.loads(out)
        except json.JSONDecodeError as exc:
            raise PatrolError(f"magpie 会话检索返回无法解析：{exc}") from exc
        hits = data.get("hits") if isinstance(data, dict) else None
        for item in (hits or []):
            if not isinstance(item, dict):
                continue
            sess = item.get("session") if isinstance(item.get("session"), dict) else {}
            sid = sess.get("id")
            ts = parse_iso(sess.get("last"))
            if not isinstance(sid, str) or not sid or ts is None:
                continue
            if not (frm < ts <= to):
                continue
            hit = item.get("hit") if isinstance(item.get("hit"), dict) else {}
            text = "".join(str(hit.get(k) or "") for k in ("before", "match", "after")).strip()
            rec = _make_record(
                source="magpie",
                agent=str(sess.get("agent") or ""),
                sid=sid,
                title=str(sess.get("title") or ""),
                cwd=sess.get("cwd") if isinstance(sess.get("cwd"), str) else None,
                last_activity=ts,
                text=text,
                aliases=[],
            )
            prev = records.get(sid)
            if prev is None or rec["last_activity_at"] >= prev["last_activity_at"]:
                records[sid] = rec
    return list(records.values())


def merge_records(orca_records: list[dict[str, Any]], magpie_records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """按原始 sessionId 精确合并：两边同一会话保留 Orca 那条（字段更全），alias 并入。"""
    merged: dict[str, dict[str, Any]] = {r["session_id"]: r for r in orca_records}
    for rec in magpie_records:
        sid = rec["session_id"]
        if sid in merged:
            for alias in rec.get("aliases", []):
                if alias and alias not in merged[sid]["aliases"]:
                    merged[sid]["aliases"].append(alias)
            continue
        merged[sid] = rec
    # 断言级自检：alias 不重复、不与任何 session_id 冲突
    seen: set[str] = set()
    for rec in merged.values():
        if rec["session_id"] in seen:
            raise PatrolError(f"内部去重校验失败：重复 session_id {rec['session_id']}")
        seen.add(rec["session_id"])
    return list(merged.values())


def collect_candidates(trigger: str, settings: dict[str, Any], state: dict[str, Any],
                       now: dt.datetime, timeout: float) -> dict[str, Any]:
    frm, to = compute_window(trigger, settings, state, now)
    if to <= frm:
        return {"from": frm, "to": to, "candidates": [], "raw": 0, "merged": 0}
    orca_records = fetch_orca_records(frm, to, timeout)
    magpie_records = fetch_magpie_records(frm, to, settings, timeout)
    merged = merge_records(orca_records, magpie_records)
    tickets = load_tickets()["tickets"]
    keywords = settings["excludeTitleKeywords"]
    candidates: list[dict[str, Any]] = []
    for rec in merged:
        if is_excluded_title(rec["title"], keywords):
            continue
        existing = tickets.get(rec["key"])
        if isinstance(existing, dict):
            try:
                prev_ts = int(existing.get("last_activity_at") or 0)
            except (TypeError, ValueError):
                prev_ts = 0
            if rec["last_activity_at"] <= prev_ts:
                continue  # 该会话没有新活动，已处理过
        candidates.append(rec)
    candidates.sort(key=lambda r: r["last_activity_at"], reverse=True)
    limit = int(settings["sampleLimit"])
    if limit > 0:
        candidates = candidates[:limit]
    return {
        "from": frm,
        "to": to,
        "candidates": candidates,
        "raw": len(orca_records) + len(magpie_records),
        "merged": len(merged),
    }


# ---------------------------------------------------------------- Agent 判定

def _extract_json_array(text: str) -> list[Any] | None:
    t = (text or "").strip()
    attempts: list[str] = []
    m = re.search(r"```(?:json)?\s*(.*?)```", t, re.S)
    if m:
        attempts.append(m.group(1).strip())
    attempts.append(t)
    if "[" in t and "]" in t:
        attempts.append(t[t.find("["): t.rfind("]") + 1])
    for attempt in attempts:
        try:
            value = json.loads(attempt)
        except Exception:  # noqa: BLE001
            continue
        if isinstance(value, list):
            return value
        if isinstance(value, dict):
            for key in ("results", "items", "tickets", "candidates"):
                if isinstance(value.get(key), list):
                    return value[key]
    return None


def _parse_claude(out: str) -> str:
    data = json.loads(out)
    return str(data.get("result") or "") if isinstance(data, dict) else ""


def _parse_codebuddy(out: str) -> str:
    data = json.loads(out)
    items = data if isinstance(data, list) else [data]
    for item in reversed(items):
        if isinstance(item, dict) and item.get("type") == "result" and isinstance(item.get("result"), str):
            return item["result"]
    for item in reversed(items):
        if isinstance(item, dict) and item.get("role") == "assistant":
            content = item.get("content")
            if isinstance(content, list):
                return "".join(str(c.get("text") or "") for c in content if isinstance(c, dict))
    return ""


def _parse_codex(out: str) -> str:
    text = ""
    for line in out.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            ev = json.loads(line)
        except Exception:  # noqa: BLE001
            continue
        if isinstance(ev, dict) and ev.get("type") == "item.completed":
            item = ev.get("item") if isinstance(ev.get("item"), dict) else {}
            if item.get("type") == "agent_message" and isinstance(item.get("text"), str):
                text = item["text"]
    return text


def _parse_agy(out: str) -> str:
    data = json.loads(out)
    return str(data.get("response") or "") if isinstance(data, dict) else ""


def _parse_plain(out: str) -> str:
    return out


def _headless_args(agent: str, prompt: str) -> tuple[list[str], Any]:
    binary = shutil.which(AGENT_BINARIES[agent])
    if not binary:
        raise PatrolError(f"选定的巡检 Agent「{agent}」的可执行文件不在 PATH 中")
    if agent == "claude":
        return [binary, "-p", "--output-format", "json", prompt], _parse_claude
    if agent == "codebuddy":
        return [binary, "-p", "--output-format", "json", prompt], _parse_codebuddy
    if agent == "codex":
        return [binary, "exec", "--json", "--skip-git-repo-check", prompt], _parse_codex
    if agent == "antigravity":
        return [binary, "--output-format", "json", f"-p={prompt}"], _parse_agy
    if agent == "opencode":
        return [binary, "run", prompt], _parse_plain
    raise PatrolError(f"不支持的巡检 Agent：{agent}")


def list_installed_agents(timeout: float) -> list[dict[str, Any]]:
    rc, out, err = run_orca(["agent", "installed", "--json"], timeout=timeout)
    if rc != 0:
        raise PatrolError(f"读取 Orca 已装 Agent 失败：{err.strip() or f'exit {rc}'}")
    try:
        data = json.loads(out)
    except json.JSONDecodeError as exc:
        raise PatrolError(f"Orca 已装 Agent 返回无法解析：{exc}") from exc
    agents = (data.get("result") or {}).get("agents") or []
    return [a for a in agents if isinstance(a, dict) and a.get("id")]


def resolve_patrol_agent(settings: dict[str, Any], timeout: float) -> str:
    agent = settings.get("patrolAgent") or ""
    if agent:
        if agent not in HEADLESS_AGENTS:
            raise PatrolError(f"设置的巡检 Agent「{agent}」不受支持（支持：{', '.join(HEADLESS_AGENTS)}）")
        return agent
    installed = list_installed_agents(timeout)
    for item in installed:
        if item.get("default") and item.get("id") in HEADLESS_AGENTS:
            return str(item["id"])
    for item in installed:
        if item.get("id") in HEADLESS_AGENTS:
            return str(item["id"])
    raise PatrolError("没有可用的巡检 Agent：请先在 Orca 安装 Agent 或到插件设置里选择巡检 Agent")


def build_prompt(candidates: list[dict[str, Any]]) -> str:
    payload = []
    for rec in candidates:
        ts = dt.datetime.fromtimestamp(rec["last_activity_at"] / 1000).astimezone()
        payload.append({
            "key": rec["key"],
            "agent": rec["agent"],
            "cwd": rec["cwd"],
            "title": rec["title"],
            "last_activity_at": ts.isoformat(timespec="seconds"),
            "text": rec["text"],
        })
    return (
        "你是待办巡检助手。下面是自上次巡检以来有活动（或近期活跃）的会话候选 JSON 列表。\n"
        "请逐条判断：这个会话是否在等待主人处理——比如交付了待阅览的文件/报告，或最后在向主人提问、等主人确认/拍板。\n"
        "纯闲聊、已结束的一次性问答、已解决的讨论、自动巡检/整理类任务，一律不保留。宁缺毋滥，拿不准就 keep=false。\n"
        "只输出一个 JSON 数组（不要 markdown 代码块、不要任何解释），必须覆盖每个候选 key，格式：\n"
        '[{"key":"<候选 key>","keep":true或false,"reason":"file|question|file_and_question",'
        '"summary":"一句中文摘要，<=120字","files":["绝对路径",...]}]\n'
        "候选：\n" + json.dumps(payload, ensure_ascii=False)
    )


def judge_candidates(agent: str, candidates: list[dict[str, Any]],
                     settings: dict[str, Any]) -> dict[str, dict[str, Any]]:
    prompt = build_prompt(candidates)
    cmd, parser = _headless_args(agent, prompt)
    timeout = float(settings["patrolTimeoutSeconds"])
    rc, out, err = run_cli(cmd, timeout=timeout, cwd=str(Path.home()))
    if rc != 0:
        raise PatrolError(f"巡检 Agent「{agent}」调用失败：{(err or out).strip()[:300] or f'exit {rc}'}")
    try:
        text = parser(out)
    except Exception as exc:  # noqa: BLE001
        raise PatrolError(f"巡检 Agent「{agent}」输出无法解析：{exc}") from exc
    items = _extract_json_array(text)
    if items is None:
        raise PatrolError(f"巡检 Agent「{agent}」没有返回 JSON 数组")
    known = {rec["key"] for rec in candidates}
    verdicts: dict[str, dict[str, Any]] = {}
    for item in items:
        if not isinstance(item, dict):
            continue
        key = item.get("key")
        if key not in known:
            continue  # 未知 key 丢弃
        reason = item.get("reason") if item.get("reason") in ("file", "question", "file_and_question") else "question"
        files_raw = item.get("files")
        files = [str(f) for f in files_raw if isinstance(f, str) and f.strip()][:MAX_FILES] if isinstance(files_raw, list) else []
        verdicts[key] = {
            "keep": bool(item.get("keep")),
            "reason": reason,
            "summary": str(item.get("summary") or "").strip()[:MAX_SUMMARY_CHARS],
            "files": files,
        }
    return verdicts


# ---------------------------------------------------------------- 写工单

def apply_verdicts(candidates: list[dict[str, Any]], verdicts: dict[str, dict[str, Any]],
                   tickets: dict[str, Any], now: dt.datetime) -> tuple[int, int]:
    added = 0
    updated = 0
    now_iso = now.isoformat(timespec="seconds")
    for rec in candidates:
        verdict = verdicts.get(rec["key"])
        if not verdict or not verdict.get("keep"):
            continue
        files = verdict["files"] or rec.get("files") or []
        summary = verdict["summary"] or rec["title"]
        silence_min = max(0, round((now.timestamp() * 1000 - rec["last_activity_at"]) / 60000))
        payload = {
            "key": rec["key"],
            "source": rec["source"],
            "agent": rec["agent"],
            "bot": None,
            "chat_id": rec["aliases"][0] if rec["aliases"] else None,
            "session_id": rec["session_id"],
            "workspace_path": rec["cwd"],
            "title": rec["title"],
            "summary": summary,
            "reason": verdict["reason"],
            "files": files,
            "last_said": rec["text"] or None,
            "last_activity_at": rec["last_activity_at"],
            "silence_minutes": silence_min,
        }
        prev = tickets.get(rec["key"])
        if not isinstance(prev, dict):
            tickets[rec["key"]] = {
                **payload,
                "last_asked": None,
                "status": "pending",
                "resolution_note": None,
                "created_at": now_iso,
                "updated_at": now_iso,
            }
            added += 1
        elif prev.get("status") == "pending":
            prev.update(payload)
            prev["updated_at"] = now_iso
            updated += 1
        # 非 pending（done/snoozed/ignored）保持用户的选择不动
    return added, updated


# ---------------------------------------------------------------- 锁

class PatrolLock:
    def __init__(self) -> None:
        self.handle = None

    def acquire(self) -> bool:
        INBOX_DIR.mkdir(parents=True, exist_ok=True)
        handle = open(LOCK_PATH, "a+", encoding="utf-8")
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            handle.close()
            return False
        self.handle = handle
        return True

    def release(self) -> None:
        if self.handle is not None:
            try:
                fcntl.flock(self.handle.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
            self.handle.close()
            self.handle = None


# ---------------------------------------------------------------- 子命令

def _emit(payload: dict[str, Any], as_json: bool, text: str) -> None:
    if as_json:
        print(json.dumps(payload, ensure_ascii=False))
    else:
        print(text)


def cmd_run(args: argparse.Namespace) -> int:
    settings = load_settings()
    state = load_state()
    now = now_local()
    timeout = float(settings["patrolTimeoutSeconds"])

    lock = PatrolLock()
    if not lock.acquire():
        payload = {"ok": False, "busy": True, "message": "上一轮巡检还在进行，请稍后再试"}
        _emit(payload, args.json, payload["message"])
        return 1
    try:
        try:
            collected = collect_candidates(args.trigger, settings, state, now, timeout)
        except PatrolError as exc:
            payload = {"ok": False, "message": str(exc)}
            _emit(payload, args.json, payload["message"])
            return 1

        frm: dt.datetime = collected["from"]
        to: dt.datetime = collected["to"]
        candidates: list[dict[str, Any]] = collected["candidates"]

        if args.dry_run:
            payload = {
                "ok": True,
                "dry_run": True,
                "trigger": args.trigger,
                "from": frm.isoformat(timespec="seconds"),
                "to": to.isoformat(timespec="seconds"),
                "candidate_count": len(candidates),
                "candidates": [
                    {"key": c["key"], "source": c["source"], "agent": c["agent"],
                     "title": c["title"], "last_activity_at": c["last_activity_at"]}
                    for c in candidates
                ],
            }
            _emit(payload, args.json, json.dumps(payload, ensure_ascii=False, indent=2))
            return 0

        if not candidates:
            # 无候选：成功跑完。窗口推进（只前进不后退）。
            covered = parse_iso(state.get("covered_through"))
            if covered is None or to > covered:
                state["covered_through"] = to.isoformat(timespec="seconds")
                save_state(state)
            payload = {"ok": True, "added": 0, "updated": 0, "candidates": 0,
                       "message": "巡检完成：暂无新工单"}
            _emit(payload, args.json, payload["message"])
            return 0

        try:
            agent = resolve_patrol_agent(settings, timeout)
            verdicts = judge_candidates(agent, candidates, settings)
        except PatrolError as exc:
            payload = {"ok": False, "message": str(exc)}
            _emit(payload, args.json, payload["message"])
            return 1

        data = load_tickets()
        tickets = data["tickets"]
        added, updated = apply_verdicts(candidates, verdicts, tickets, now_local())
        save_tickets(data)

        covered = parse_iso(state.get("covered_through"))
        if covered is None or to > covered:
            state["covered_through"] = to.isoformat(timespec="seconds")
            save_state(state)

        total = len(tickets)
        base = f"巡检完成：新增 {added} 条工单" if added else ("巡检完成：更新 {} 条工单".format(updated) if updated else "巡检完成：暂无新工单")
        payload = {
            "ok": True,
            "added": added,
            "updated": updated,
            "candidates": len(candidates),
            "kept": sum(1 for v in verdicts.values() if v.get("keep")),
            "total": total,
            "agent": agent,
            "message": f"{base}（候选 {len(candidates)} 条）",
        }
        _emit(payload, args.json, payload["message"])
        return 0
    finally:
        lock.release()


def cmd_precheck(args: argparse.Namespace) -> int:
    settings = load_settings()
    state = load_state()
    now = now_local()
    timeout = float(settings["patrolTimeoutSeconds"])
    lock = PatrolLock()
    if not lock.acquire():
        print("skip: patrol already running")
        return 1
    try:
        try:
            collected = collect_candidates(args.trigger, settings, state, now, timeout)
        except PatrolError as exc:
            print(f"skip: {exc}")
            return 1
        count = len(collected["candidates"])
        if count == 0:
            print("skip: 0 new candidates")
            return 1
        print(f"pass: {count} candidate(s) found")
        return 0
    finally:
        lock.release()


def cmd_list(_: argparse.Namespace) -> int:
    print(json.dumps(load_tickets(), ensure_ascii=False, indent=2))
    return 0


def cmd_agents(_: argparse.Namespace) -> int:
    try:
        installed = list_installed_agents(30)
    except PatrolError as exc:
        print(json.dumps({"ok": False, "message": str(exc)}))
        return 1
    agents = [
        {
            "id": a.get("id"),
            "name": a.get("name") or a.get("id"),
            "default": bool(a.get("default")),
            "supported": a.get("id") in HEADLESS_AGENTS and bool(shutil.which(AGENT_BINARIES.get(str(a.get("id")), ""))),
        }
        for a in installed
    ]
    print(json.dumps({"ok": True, "agents": agents}, ensure_ascii=False))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Orca Agent Inbox Patrol")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_run = sub.add_parser("run")
    p_run.add_argument("--trigger", choices=["auto", "manual"], default="auto")
    p_run.add_argument("--dry-run", action="store_true")
    p_run.add_argument("--json", action="store_true")
    p_run.set_defaults(func=cmd_run)

    p_pre = sub.add_parser("precheck")
    p_pre.add_argument("--trigger", choices=["auto", "manual"], default="auto")
    p_pre.set_defaults(func=cmd_precheck)

    p_list = sub.add_parser("list")
    p_list.set_defaults(func=cmd_list)

    p_agents = sub.add_parser("agents")
    p_agents.set_defaults(func=cmd_agents)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
