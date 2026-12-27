import fs from 'node:fs';

/**
 * 校验媒体下载直链是否为合法公网 HTTP(S) 地址，拦截回环与内网网段。
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isPublicHttpUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return false;
  }
  if (host === '::1' || /^(fc|fd|fe80:)/i.test(host)) return false;

  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 192 && b === 168) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
  }
  return true;
}

/**
 * 计算 B 站媒体 CDN 候选地址的可靠性优先级（越小越优先）。
 * Tier 0: 官方标准 CDN (*.bilivideo.com / *.akamaized.net / *.hdslb.com，非 mcdn/szbdyd 且无非常规端口)
 * Tier 1: *.bilivideo.cn（非 mcdn 且无非常规端口）
 * Tier 2: 其他由 playurl 下发的 PCDN / MCDN 节点（如 mountaintoys.cn、szbdyd.com、带端口 PCDN）
 * @param {string} rawUrl
 * @returns {number}
 */
export function rankMediaUrl(rawUrl) {
  const u = new URL(rawUrl);
  const host = u.hostname.toLowerCase();
  const hasCustomPort = Boolean(u.port && u.port !== '443' && u.port !== '80');
  const isPcdnHost = /(^|\.)(mcdn\.bilivideo\.|szbdyd\.com|mountaintoys\.cn)/i.test(host) || /mcdn/i.test(host);

  let tier = 2;
  if (!isPcdnHost && !hasCustomPort) {
    if (/(^|\.)(bilivideo\.com|akamaized\.net|hdslb\.com)$/i.test(host)) {
      tier = 0;
    } else if (/(^|\.)bilivideo\.cn$/i.test(host)) {
      tier = 1;
    }
  }
  return tier + (u.protocol === 'https:' ? 0 : 0.1);
}

/**
 * 从 B 站 playurl 返回的 track/durl 列表收集并按可靠性排序候选直链。
 * @param {Array<object>} tracks
 * @returns {string[]}
 */
export function collectMediaCandidates(tracks) {
  const candidates = [];
  const seen = new Set();

  (tracks || []).forEach((item, trackIdx) => {
    if (!item || typeof item !== 'object') return;
    const rawList = [
      item.baseUrl,
      item.base_url,
      item.url,
      ...(Array.isArray(item.backupUrl) ? item.backupUrl : []),
      ...(Array.isArray(item.backup_url) ? item.backup_url : []),
    ];
    for (const raw of rawList) {
      if (typeof raw !== 'string') continue;
      const clean = raw.trim();
      if (!clean || seen.has(clean) || !isPublicHttpUrl(clean)) continue;
      seen.add(clean);
      candidates.push({ url: clean, score: rankMediaUrl(clean), trackIdx });
    }
  });

  candidates.sort((a, b) => (a.score - b.score) || (a.trackIdx - b.trackIdx));
  return candidates.map((c) => c.url);
}

/**
 * 按候选列表顺序重试下载媒体文件，单个节点断连或超时自动切换到下一个节点。
 * @param {string[]} urls
 * @param {string} destPath
 * @param {{ headers?: Record<string, string>, timeoutMs?: number, maxAttemptsPerUrl?: number }} [opts]
 * @returns {Promise<{ host: string, url: string, bytes: number }>}
 */
export async function downloadWithFallback(urls, destPath, opts = {}) {
  const { headers = {}, timeoutMs = 45000, maxAttemptsPerUrl = 2 } = opts;
  if (!urls.length) throw new Error('没有可用的公网媒体直链');

  const partPath = `${destPath}.part`;
  const errors = [];

  for (const url of urls) {
    const host = new URL(url).hostname;
    for (let attempt = 1; attempt <= maxAttemptsPerUrl; attempt += 1) {
      try {
        const res = await fetch(url, {
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) {
          throw new Error('响应体为空');
        }
        fs.writeFileSync(partPath, buf);
        fs.renameSync(partPath, destPath);
        return { host, url, bytes: buf.length };
      } catch (err) {
        try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ }
        const msg = err?.cause?.code || err?.code || err?.message || String(err);
        errors.push(`${host}#${attempt}: ${msg}`);
        if (attempt < maxAttemptsPerUrl) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    }
  }

  throw new Error(`所有候选节点均下载失败 (${errors.slice(0, 4).join(' ; ')})`);
}
