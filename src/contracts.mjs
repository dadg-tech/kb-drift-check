import { readFileSync, statSync } from 'node:fs';

export function contracts(file, version, api, before, after) {
  if (version !== '1.11.7') return { status: 'unknown', changes: [] };
  if (
    ![api, before, after].every((x) => typeof x === 'string' && /^[\w.-]{1,120}$/.test(x)) ||
    !statSync(file).isFile() ||
    statSync(file).size > 1048576
  )
    throw new Error('Invalid input');
  const rows = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(rows)) throw new Error('Invalid report');
  const changes = [];
  let unknown = false;
  for (const r of rows) {
    if (!r || !Number.isInteger(r.level) || typeof r.id !== 'string') throw new Error('Invalid change');
    if (r.level < 3 || r.id.includes('description')) continue;
    if (
      !/^(GET|PUT|POST|PATCH|DELETE|OPTIONS|HEAD|TRACE)$/.test(r.operation) ||
      !/^\/(?!\/)[^\\\s]*$/.test(r.path) ||
      !/^[a-z0-9-]+$/.test(r.id) ||
      !/^(request|response)-/.test(r.id)
    ) {
      unknown = true;
      continue;
    }
    changes.push({
      api,
      before,
      after,
      rule: r.id,
      method: r.operation,
      path: r.path,
      direction: r.id.split('-')[0],
      evidence: String(r.text ?? '').slice(0, 600),
      schemaStatus: 'breaking',
      consumerStatus: 'unknown',
    });
  }
  return { schema: 'contracts/v1', status: unknown ? 'unknown' : 'compared', version, changes };
}
