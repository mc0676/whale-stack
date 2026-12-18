import fs from 'node:fs';
import path from 'node:path';

const IMAGE_TYPES = new Set(['image', 'mface', 'marketface']);

export function detectImageExt(buf, fallback = '.jpg') {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return fallback;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return '.gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  return fallback;
}

function sanitizeMid(mid) {
  return String(mid || 'msg').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48) || 'msg';
}

function dayFolder(tsSec) {
  const ms = (Number(tsSec) || Math.floor(Date.now() / 1000)) * 1000 + 28800_000;
  return new Date(ms).toISOString().slice(0, 10);
}

export async function cacheInboundImages({
  db,
  mediaDir,
  chatId,
  messageId,
  seq = null,
  ts,
  segments,
  maxFileBytes = 4 * 1024 * 1024,
  timeoutMs = 6_000,
  fetchFn = globalThis.fetch,
  logger,
} = {}) {
  if (!db || !chatId || !messageId || !Array.isArray(segments)) return [];
  const items = [];
  for (const seg of segments) {
    if (!seg || !IMAGE_TYPES.has(seg.type)) continue;
    const data = seg.data && typeof seg.data === 'object' ? seg.data : {};
    const url = typeof data.url === 'string' ? data.url.trim() : '';
    const summary = String(data.summary || '').replace(/[\r\n\u0000-\u001f]+/g, ' ').trim().slice(0, 64);
    items.push({ kind: seg.type, url, summary });
  }
  if (!items.length) return [];

  const insStmt = db.prepare(`
    INSERT INTO media_refs (chat_id, message_id, seq, ts, kind, local_path, url, summary)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updPathStmt = db.prepare('UPDATE media_refs SET local_path = ? WHERE id = ?');
  const results = [];

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    let localPath = '';
    const info = insStmt.run(
      String(chatId),
      String(messageId),
      seq == null ? null : Number(seq),
      Number(ts) || Math.floor(Date.now() / 1000),
      it.kind,
      '',
      it.url,
      it.summary
    );
    const refId = Number(info.lastInsertRowid);

    if (mediaDir && /^https?:\/\//i.test(it.url) && typeof fetchFn === 'function') {
      try {
        const res = await fetchFn(it.url, { signal: AbortSignal.timeout(timeoutMs) });
        if (res.ok) {
          const ab = await res.arrayBuffer();
          const buf = Buffer.from(ab);
          if (buf.length > 0 && buf.length <= maxFileBytes) {
            const ext = detectImageExt(buf);
            const dir = path.join(mediaDir, dayFolder(ts));
            fs.mkdirSync(dir, { recursive: true });
            const filePath = path.join(dir, `${sanitizeMid(messageId)}_${i}${ext}`);
            fs.writeFileSync(filePath, buf);
            localPath = filePath;
            updPathStmt.run(localPath, refId);
          }
        }
      } catch (e) {
        logger?.debug?.(`media cache fetch failed (${chatId}/${messageId}): ${e.message}`);
      }
    }
    results.push({ id: refId, kind: it.kind, localPath, url: it.url, summary: it.summary });
  }
  return results;
}

function walkFiles(dir) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      try {
        const st = fs.statSync(full);
        out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* ignore */ }
    }
  }
  return out;
}

function cleanEmptyDirs(dir, rootDir) {
  if (!dir || !fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      cleanEmptyDirs(path.join(dir, entry.name), rootDir);
    }
  }
  if (dir !== rootDir) {
    try {
      if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    } catch { /* ignore */ }
  }
}

export function pruneMediaCache(db, mediaDir, { maxAgeDays = 7, maxBytes = 300 * 1024 * 1024, now = Date.now() } = {}) {
  if (!mediaDir || !fs.existsSync(mediaDir)) {
    return { deletedFiles: 0, freedBytes: 0, remainingFiles: 0, remainingBytes: 0 };
  }
  const maxAgeMs = Math.max(0, Number(maxAgeDays)) * 86_400_000;
  const capBytes = Math.max(0, Number(maxBytes));
  const files = walkFiles(mediaDir);
  const clearStmt = db?.prepare ? db.prepare("UPDATE media_refs SET local_path = '' WHERE local_path = ?") : null;

  let deletedFiles = 0;
  let freedBytes = 0;
  const survivors = [];

  for (const f of files) {
    if (maxAgeMs >= 0 && now - f.mtimeMs > maxAgeMs) {
      try {
        fs.unlinkSync(f.path);
        clearStmt?.run(f.path);
        deletedFiles += 1;
        freedBytes += f.size;
      } catch { survivors.push(f); }
    } else {
      survivors.push(f);
    }
  }

  let totalBytes = survivors.reduce((sum, f) => sum + f.size, 0);
  if (totalBytes > capBytes) {
    survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
    while (survivors.length > 0 && totalBytes > capBytes) {
      const oldest = survivors.shift();
      try {
        fs.unlinkSync(oldest.path);
        clearStmt?.run(oldest.path);
        deletedFiles += 1;
        freedBytes += oldest.size;
        totalBytes -= oldest.size;
      } catch { /* skip locked */ }
    }
  }

  cleanEmptyDirs(mediaDir, mediaDir);
  return {
    deletedFiles,
    freedBytes,
    remainingFiles: survivors.length,
    remainingBytes: totalBytes,
  };
}

export function mediaCacheStats(db, mediaDir) {
  const files = mediaDir ? walkFiles(mediaDir) : [];
  const totalBytes = files.reduce((s, f) => s + f.size, 0);
  let dbTotalRefs = 0;
  let dbLiveRefs = 0;
  if (db?.prepare) {
    try {
      const row = db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN local_path != '' THEN 1 ELSE 0 END) AS live FROM media_refs").get();
      dbTotalRefs = Number(row?.total || 0);
      dbLiveRefs = Number(row?.live || 0);
    } catch { /* table missing in old fixture */ }
  }
  return {
    mediaDir: mediaDir || null,
    fileCount: files.length,
    totalBytes,
    dbTotalRefs,
    dbLiveRefs,
  };
}
