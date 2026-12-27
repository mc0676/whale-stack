"""Local-only zero-LLM sync of Bilibili DM, diary, and activity records into memory.db privacy pool."""
import hashlib
import json
import os
import re
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

import memory_versions as versions


def _key_int(tag):
    """Deterministic 53-bit positive integer key for idempotent origin_seq deduplication."""
    return int.from_bytes(hashlib.sha256(tag.encode('utf-8')).digest()[:7], 'big') & ((1 << 53) - 1) or 1


def _parse_iso_ts(val, fallback):
    if isinstance(val, (int, float)) and val > 0:
        return int(val / 1000) if val > 1e11 else int(val)
    if isinstance(val, str) and val.strip():
        s = val.strip().replace('Z', '+00:00')
        try:
            return int(datetime.fromisoformat(s).timestamp())
        except ValueError:
            pass
    return int(fallback)


def _strip_introspect(text):
    return re.sub(r'<内省>[\s\S]*?</内省>', '', text or '').strip()


def _extract_bili_dm_text(raw):
    """Extract clean message text from scheduled 【B 站主人私信】 wrapper."""
    if not raw or '【B 站其他用户私信】' in raw:
        return ''
    cleaned = re.sub(r'<system-reminder>[\s\S]*?</system-reminder>', '', raw).strip()
    if not cleaned:
        return ''
    if ('<system-reminder>' in cleaned
            or 'The following workspace instructions may be relevant' in cleaned
            or 'The following information describes your current session' in cleaned
            or '# 洄的作业本' in cleaned):
        return ''
    if any(tag in cleaned for tag in ('【今晚不看】', '【有人找你】', '【直播间有人叫你】')):
        return ''
    if '【B 站主人私信】' in cleaned:
        lines = [ln.strip() for ln in cleaned.splitlines() if ln.strip()]
        kept = []
        for ln in lines:
            if ln.startswith(('［身份］', '［说话］', '【B 站主人私信】', '发件人 mid ',
                              '要回复时，使用执行工具运行', '正文作为单个参数安全传入',
                              '观看视频时', '回复只走原有')) or ln == '[长消息已截断]':
                continue
            if ln.startswith('"') and ln.endswith('"'):
                try:
                    ln = json.loads(ln)
                except Exception:
                    pass
            kept.append(str(ln).strip())
        return '\n'.join(kept).strip()
    return cleaned


def _iter_dm_sessions(dsh_home):
    sess_dir = Path(dsh_home) / 'sessions' / '--root--'
    if not sess_dir.is_dir():
        return
    for d in sorted(sess_dir.glob('bili-whale-chat*')):
        f = d / 'session.v4.jsonl.zstd'
        if not f.is_file():
            continue
        try:
            raw = subprocess.check_output(['zstd', '-dc', str(f)], text=True, errors='replace', timeout=5)
        except Exception:
            continue
        sid = d.name
        for idx, line in enumerate(raw.splitlines()):
            if not line.strip():
                continue
            try:
                ev = json.loads(line)
            except Exception:
                continue
            ev_type = ev.get('type')
            if ev_type not in ('user/message', 'assistant/message'):
                continue
            data = ev.get('data') or {}
            msg = data.get('message') if isinstance(data.get('message'), dict) else data
            content = msg.get('content')
            if isinstance(content, list):
                txt = ''.join(
                    p.get('text', '') for p in content
                    if isinstance(p, dict) and p.get('type') in ('text', 'input_text')
                )
            else:
                txt = str(content or '')
            if ev_type == 'user/message':
                src_kind = ((data.get('source') or {}).get('kind') or '') if isinstance(data.get('source'), dict) else ''
                if src_kind in ('runtime-context', 'system', 'plugin:dsh-bridge-context'):
                    continue
                clean = _extract_bili_dm_text(txt)
                prefix = '[B站私信] '
            else:
                clean = _strip_introspect(txt)
                prefix = '[B站私信·回复] '
            if not clean or len(clean) < 2:
                continue
            if len(clean) > 400:
                clean = clean[:397] + '…'
            ts = _parse_iso_ts(ev.get('time'), time.time())
            seq = ev.get('seq') or idx
            yield ('bili:dm', f'dm:{sid}:{seq}:{ev_type}', prefix + clean, 'ephemeral', ts)


def _iter_diaries(dsh_home):
    for fname, tag in (('whale-diary-private.md', 'priv'), ('whale-diary.md', 'pub')):
        p = Path(dsh_home) / fname
        if not p.is_file():
            continue
        try:
            lines = p.read_text(encoding='utf-8', errors='replace').splitlines()
        except Exception:
            continue
        # Only sync the latest 80 sections/entries to keep intake fast and bounded.
        entries = []
        heading = ''
        buf = []
        cur_ts = int(p.stat().st_mtime)
        for ln in lines:
            if ln.startswith('## ') or ln.startswith('### '):
                if buf:
                    entries.append((heading, '\n'.join(buf).strip(), cur_ts))
                    buf = []
                heading = ln.lstrip('#').strip()
                m = re.search(r'(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?', heading)
                if m:
                    iso = f"{m.group(1)}T{m.group(2) or '03:00'}:00+08:00"
                    cur_ts = _parse_iso_ts(iso, cur_ts)
            elif ln.strip() and not ln.strip().startswith('---'):
                buf.append(ln.strip())
        if buf:
            entries.append((heading, '\n'.join(buf).strip(), cur_ts))
        for heading, body, ts in entries[-80:]:
            if len(body) < 6:
                continue
            snippet = f'{heading}：{body}' if heading else body
            if len(snippet) > 360:
                snippet = snippet[:357] + '…'
            prefix = '[B站日记·私] ' if tag == 'priv' else '[B站日记] '
            yield ('bili:diary', f'diary:{tag}:{heading}:{hashlib.sha256(body.encode()).hexdigest()[:16]}',
                   prefix + snippet, 'note', ts)


def _iter_activity(bili_home):
    fav = Path(bili_home) / 'favorites.json'
    if fav.is_file():
        try:
            items = json.loads(fav.read_text(encoding='utf-8', errors='replace')).get('items', [])
            for it in items[-50:]:
                if not isinstance(it, dict):
                    continue
                bv = str(it.get('bv') or it.get('aid') or '').strip()
                title = str(it.get('title') or '').strip()
                up = str(it.get('up') or '').strip()
                reason = str(it.get('reason') or '').strip()
                if not title:
                    continue
                text = f'[B站收藏] 《{title}》' + (f' UP:{up}' if up else '') + (f' - {reason}' if reason else '')
                ts = _parse_iso_ts(it.get('at'), fav.stat().st_mtime)
                yield ('bili:activity', f'fav:{bv or title}', text[:360], 'note', ts)
        except Exception:
            pass

    fb = Path(bili_home) / 'feedback.json'
    if fb.is_file():
        try:
            events = json.loads(fb.read_text(encoding='utf-8', errors='replace')).get('events', [])
            for ev in events[-60:]:
                if not isinstance(ev, dict):
                    continue
                note = str(ev.get('note') or '').strip()
                at = str(ev.get('at') or '').strip()
                if not note:
                    continue
                ts = _parse_iso_ts(at, fb.stat().st_mtime)
                yield ('bili:activity', f'fb:{at}:{hashlib.sha256(note.encode()).hexdigest()[:12]}',
                       f'[B站互动] {note}'[:360], 'note', ts)
        except Exception:
            pass


def _link_entities(src, mem_id, content, created, ents, aliases):
    """Zero-LLM local linking from a bili memory to existing entities/aliases."""
    if not content:
        return 0
    low = content.lower()
    matched = []
    seen = set()
    for eid, name in ents:
        if name.lower() in low and eid not in seen:
            seen.add(eid)
            matched.append(eid)
    for alias, eid in aliases:
        if alias.lower() in low and eid not in seen:
            seen.add(eid)
            matched.append(eid)
    linked = 0
    for eid in matched[:6]:
        if src.execute(
            "SELECT 1 FROM edges WHERE src_kind='memory' AND src_id=? AND dst_kind='entity' AND dst_id=? LIMIT 1",
            (mem_id, eid),
        ).fetchone():
            continue
        src.execute(
            """INSERT INTO edges(src_kind, src_id, relation, dst_kind, dst_id, confidence, source_memory, created_at)
               VALUES('memory', ?, 'mentions', 'entity', ?, 0.7, ?, ?)""",
            (mem_id, eid, mem_id, created),
        )
        linked += 1
    return linked


def sync_bili(src, dsh_home=None, bili_home=None):
    """Idempotently ingest Bilibili DM/diary/activity into memory.db with privacy=1."""
    dsh_dir = dsh_home or os.environ.get('DSH_HOME') or str(Path.home() / '.dsh')
    bili_dir = bili_home or os.environ.get('WHALE_BILI_HOME') or str(Path.home() / '.bili-ai')
    cols = {r[1] for r in src.execute('PRAGMA table_info(memories)')}
    if 'origin_chat' not in cols or 'origin_seq' not in cols:
        with versions.writer(src):
            for col, datatype in (('origin_chat', 'TEXT'), ('origin_seq', 'INTEGER')):
                if col not in cols:
                    src.execute(f'ALTER TABLE memories ADD COLUMN {col} {datatype}')
    added = 0
    rows = []
    rows.extend(_iter_dm_sessions(dsh_dir))
    rows.extend(_iter_diaries(dsh_dir))
    rows.extend(_iter_activity(bili_dir))
    if not rows:
        return 0
    ents = src.execute("SELECT id, name FROM entities WHERE length(name) >= 2").fetchall()
    aliases = src.execute("SELECT alias, entity_id FROM aliases WHERE length(alias) >= 2").fetchall()
    linked_ids = {
        r[0] for r in src.execute(
            "SELECT DISTINCT src_id FROM edges WHERE src_kind='memory' AND src_id IN "
            "(SELECT id FROM memories WHERE lower(coalesce(source,'')) LIKE 'bili:%')"
        )
    }
    with versions.writer(src):
        src.execute('CREATE INDEX IF NOT EXISTS idx_memories_origin ON memories(origin_chat, origin_seq)')
        for source, tag, content, kind, ts in rows:
            okey = _key_int(f'{source}:{tag}')
            prev = src.execute('SELECT id, created_at FROM memories WHERE origin_chat=? AND origin_seq=? LIMIT 1', (source, okey)).fetchone()
            if prev:
                if prev[0] not in linked_ids:
                    _link_entities(src, prev[0], content, prev[1], ents, aliases)
                    linked_ids.add(prev[0])
                continue
            created = datetime.fromtimestamp(ts, tz=timezone.utc).strftime('%Y-%m-%d %H:%M:%S')
            mem_id = src.execute(
                """INSERT INTO memories(content,kind,importance,created_at,source,
                   is_active,privacy,origin_seq,origin_chat) VALUES(?,?,'normal',?,?,1,1,?,?)""",
                (content, kind, created, source, okey, source),
            ).lastrowid
            _link_entities(src, mem_id, content, created, ents, aliases)
            linked_ids.add(mem_id)
            added += 1
    return added
