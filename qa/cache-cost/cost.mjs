const tok = (v, k) => {
  if (!Number.isSafeInteger(v) || v < 0) throw new TypeError(`invalid token ${k}: ${v}`);
  return v;
};
const rate = (v, k) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new TypeError(`invalid rate ${k}: ${v}`);
  return v;
};
function usd(u, r, name) {
  if (!u || typeof u !== 'object') throw new TypeError(`invalid ${name}`);
  const input = tok(u.input, `${name}.input`), cached = tok(u.cached, `${name}.cached`), output = tok(u.output, `${name}.output`);
  if (cached > input) throw new RangeError(`${name}.cached > input`);
  return ((input - cached) * r.input + cached * r.cached + output * r.output) / 1e6;
}
export function compare(before, after, rates) {
  if (!rates || typeof rates !== 'object') throw new TypeError('invalid rates');
  const r = { input: rate(rates.input, 'input'), cached: rate(rates.cached, 'cached'), output: rate(rates.output, 'output') };
  const beforeUsd = usd(before, r, 'before'), afterUsd = usd(after, r, 'after');
  return { beforeUsd, afterUsd, savedUsd: beforeUsd - afterUsd };
}
