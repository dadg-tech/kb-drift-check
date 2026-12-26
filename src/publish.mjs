const marker = '<!-- kb-drift-check:v1 -->';
export async function publish(raw, context, api) {
  if (!context.enabled || !context.approved || !context.precisionMet) return 'disabled';
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 65536) throw new Error('Invalid summary');
  if (!context.bot || !/^[\w.-]+\/[\w.-]+$/.test(context.repo)) throw new Error('Missing trusted identity');
  const data = JSON.parse(raw);
  if (
    Object.keys(data).sort().join() !== 'count,head,number,repo' ||
    data.repo !== context.repo ||
    data.number !== context.number ||
    !Number.isSafeInteger(data.number) ||
    data.number < 1 ||
    !Number.isSafeInteger(data.count) ||
    data.count < 0 ||
    !/^[a-f0-9]{40}$/.test(data.head)
  )
    throw new Error('Invalid summary');
  const own = (await api.comments()).filter(
    (c) => c.author === context.bot && c.body.startsWith(marker + '\n'),
  );
  if (own.length > 1) throw new Error('Duplicate summaries');
  const body = marker + '\nNew violations: ' + data.count + '\nRevision: ' + data.head;
  if ((await api.head()) !== data.head) return 'stale';
  if (own[0]?.body === body || (!own.length && !data.count)) return 'unchanged';
  if (own.length) await api.update(own[0].id, body);
  else await api.create(body);
  return 'published';
}
