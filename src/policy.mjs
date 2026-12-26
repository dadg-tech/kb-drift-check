export function evaluatePolicy(findings, { owner, rules = [], mode = 'off' } = {}) {
  if (!Array.isArray(rules) || rules.some((r) => !['npm-script', 'instruction-path'].includes(r)))
    throw new Error('Invalid policy');
  const eligible = findings.filter(
    (f) => f.change === 'new' && f.status === 'invalid' && !f.suppressed && rules.includes(f.rule),
  );
  const active = mode === 'enforce' && typeof owner === 'string' && Boolean(owner.trim());
  return {
    mode: active ? 'enforce' : mode === 'simulate' ? 'simulate' : 'off',
    owner: active ? owner : null,
    candidates: mode === 'simulate' || active ? eligible.map((f) => f.finding_id) : [],
    blocked: active && eligible.length > 0,
  };
}
