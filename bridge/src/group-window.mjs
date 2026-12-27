// Decide only from a previous group turn. Tool follow-ups can be much larger
// than the persistent history, so use the first metered request in that turn.
export function groupWindowPolicy(previous, now) {
  const normal = { factor: 1, rotate: false, input: 0 };
  if (!previous || !Number.isFinite(now) || !previous.sid ||
      !Number.isFinite(previous.at) || now < previous.at) return normal;
  if (!Array.isArray(previous.requests)) return normal;
  const input = previous.requests.find(r => Number.isSafeInteger(r?.input) && r.input > 0)?.input;
  if (!input) return normal;
  return {
    input,
    factor: input >= 30_000 && now - previous.at >= 900_000 ? 0.5 : 1,
    rotate: input >= 40_000
  };
}

export function groupWindowDecision(recent, chat, sid, now) {
  if (!/^group:[1-9]\d*$/.test(chat) || typeof sid !== 'string' || !sid) return false;
  const last = [...recent.values()].reverse().find(t => t.chat === chat);
  return !!last?.ended && last.sid === sid && groupWindowPolicy(last, now).rotate;
}
