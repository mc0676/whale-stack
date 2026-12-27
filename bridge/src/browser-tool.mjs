import fs from 'node:fs';

// Only fixed operations may reach the installed browser helpers. Never pass a
// command, arbitrary argument vector or mailbox contents through the adapter.
const tokenPattern = /^[a-f0-9]{24}$/;
const refPattern = /^@e[0-9]{1,8}$/;
const fail = error => ({ error });
const sessions = new WeakMap();

export function browserSummary(bridge,session) {
  const tab=sessions.get(bridge)?.tabs.get(session);
  if (!tab || tab.saved || tab.until<=bridge.now()) return {session};
  return {session,host:tab.host,secondsLeft:Math.ceil((tab.until-bridge.now())/1000)};
}

export async function browserTool(bridge, body) {
  const { chatId, sessionId, op, session, ref, value, direction } = body ?? {};
  const match = typeof sessionId === 'string' && sessionId.match(/^onebot-(group|private)-([1-9]\d*)(?:-|$)/);
  if (!match || chatId !== match[1] + ':' + match[2] || !bridge.isOwnerAuthorizedTurn(chatId)) return fail('owner_only');
  if (bridge.cfg.behavior.dryRun) return fail('dry_run');
  const now = bridge.now();
  if (match[1] === 'group') {
    // A later non-owner trigger supersedes any cached owner permission.
    const row = bridge.storage?.db?.prepare(
      'SELECT user_id,ts FROM messages WHERE chat_id=? AND triggered=1 AND is_bot=0 ORDER BY seq DESC LIMIT 1'
    ).get(chatId);
    if (!row || String(row.user_id) !== String(bridge.resolvePrimaryOwnerQQ()) ||
        now - Number(row.ts) * 1000 > 900000) return fail('owner_only');
  }
  if (!sessions.has(bridge)) sessions.set(bridge, { tabs: new Map(), busy: false });
  const state = sessions.get(bridge);
  for (const [id, tab] of state.tabs) if (tab.until <= now) state.tabs.delete(id);
  if (state.busy) return fail('browser_busy');
  state.busy = true;
  try {
    let url = typeof body.url === 'string' ? body.url.trim() : '';
    const suffix = '@' + bridge.botQQ;
    if (/^\d+$/.test(bridge.botQQ) && url.endsWith(suffix)) url = url.slice(0, -suffix.length).trimEnd();
    const run = async (bin, args, input = '') => {
      const r = await bridge.runExec('/usr/local/bin/' + bin, args, { input, timeoutMs: 45000 });
      const text = r.stdout.trim();
      if (!text || text.length > 24000) return fail('browser_unavailable');
      if (bin === 'whale-browser' || text.startsWith('{')) return JSON.parse(text);
      return /^[a-z_]+$/.test(text) ? { status: text } : fail('unexpected_result');
    };
    if (op === 'open' || op === 'fetch') {
      if (url.length > 2048 || !/^https:\/\/[a-z0-9.-]+(?:[/?#][^\s\\\x00-\x1f]*)?$/.test(url)) return fail('invalid_url');
      if (op === 'open' && state.tabs.size >= 4) {
        const live = new Set(bridge.getOwnerDmStatus().browserSessions.map(tab => tab.session));
        for (const [id, tab] of state.tabs) if (!tab.saved && !live.has(id)) state.tabs.delete(id);
        if (state.tabs.size >= 4) return fail('close_unused_tabs');
      }
      const saved = op === 'open' && new URL(url).hostname === 'haiguitang.net' &&
        fs.existsSync('/opt/whale-gui/saved-browser.cjs') &&
        fs.existsSync('/opt/whale-gui/profile-host') &&
        fs.readFileSync('/opt/whale-gui/profile-host','utf8').trim() === 'haiguitang.net';
      const result = saved ? await run('whale-gui', ['automate'], JSON.stringify([op,url])) :
        await run('whale-browser', [op, url]);
      if (saved && result.error === 'already_open') return { error: 'window_in_use', message: '独立窗口正在使用，请继续原会话，或由主人关闭后再开。' };
      if (op === 'open' && tokenPattern.test(result.session)) {
        state.tabs.set(result.session, { sessionId, saved, host:new URL(url).hostname, until: now + (saved ? 1800000 : 660000) });
      }
      return result;
    }
    if (op === 'gui_open' || op === 'gui_reconnect') {
      if (op === 'gui_open' && !url) return fail('invalid_url');
      return (await bridge.handleOwnerDm({ chatId, kind: 'gui', url: op === 'gui_open' ? url : '' })).body;
    }
    if (['gui_status','gui_room','gui_shot'].includes(op)) return await run('whale-gui', [op.slice(4)]);
    if (op === 'mail_status') return await run('whale-mail', ['status']);
    if (typeof session !== 'string' || !tokenPattern.test(session) ||
        state.tabs.get(session)?.sessionId !== sessionId) return fail('unknown_session');
    const saved = state.tabs.get(session).saved;
    if (op === 'handoff') {
      if (!saved) return (await bridge.handleOwnerDm({ chatId, kind: 'handoff', session })).body;
      const result = await run('whale-gui', ['automate'], JSON.stringify([op,session]));
      return { ...result, message: result.status || result.error };
    }
    if (op === 'mail_arm' || op === 'mail_wait') return await run('whale-mail', [op.slice(5), session]);
    const args = [op, session];
    if (op === 'click' || op === 'fill' || (op === 'shot' && ref)) {
      if (typeof ref !== 'string' || (!refPattern.test(ref) &&
          !(op === 'shot' && /^(?:h[1-6]|article|main|[.#][A-Za-z][\w-]{0,60})$/.test(ref)))) return fail('invalid_ref');
      args.push(ref);
      if (op === 'fill') {
        if (typeof value !== 'string' || value.length > 160 || /^-|\0/.test(value)) return fail('invalid_value');
        args.push(value);
      }
    } else if (op === 'scroll' && ['up','down'].includes(direction)) args.push(direction);
    else if (!['read','snapshot','shot','enter','close','handoff_status','mail_prepare','mail_check'].includes(op)) return fail('invalid_operation');
    const result = saved ? await run('whale-gui', ['automate'], JSON.stringify(args)) :
      await run('whale-browser', args);
    if ((op === 'close' && !result.error) || result.error === 'session unavailable or expired') state.tabs.delete(session);
    return result;
  } catch {
    return fail('browser_unavailable');
  } finally {
    state.busy = false;
  }
}
