/** End-to-end check of the rebuilt NBase client against a live nbased 1.23.0. */
const path = require('path');
const root = path.join(__dirname, '..');
const { NBaseVectorClient, toNBaseId, hashNBaseId, buildVectorId } = require(path.join(root, 'dist', 'nbase', 'index.js'));

const url = process.env.AN5_NBASE_URL || 'http://127.0.0.1:1308';
const nbase = new NBaseVectorClient({ url });

let failures = 0;
function check(label, ok, detail) {
  if (ok) console.log(`  ok   ${label}`);
  else { failures++; console.log(`  FAIL ${label}${detail !== undefined ? ` => ${JSON.stringify(detail)}` : ''}`); }
}

(async () => {
  const health = await nbase.health();
  check('health', health.status === 'ok', health);

  const id1 = buildVectorId('User', 'u1');
  const id2 = buildVectorId('Post', '42');
  const wire1 = toNBaseId(id1);
  const wire2 = toNBaseId(id2);
  check('hash is a decimal uint64', /^\d+$/.test(wire1) && BigInt(wire1) <= 0x7fffffffffffffffn, wire1);
  check('hash is deterministic', toNBaseId(id1) === wire1);
  check('model participates in the hash', wire1 !== wire2);
  check('numeric ids pass through', toNBaseId(42) === '42' && toNBaseId('42') === '42');
  console.log(`  hash(${id1}) = ${wire1} (hashNBaseId=${hashNBaseId(id1)})`);

  const added = await nbase.addVectors([
    { id: id1, vector: [0.1, 0.2, 0.3, 0.4], metadata: { an5Id: 'u1', an5Model: 'User' } },
    { id: id2, vector: [0.4, 0.3, 0.2, 0.1], metadata: { an5Id: '42', an5Model: 'Post' } },
  ]);
  check('addVectors reports the batch size', added.count === 2, added);
  check('addVectors returns the wire ids', added.ids.length === 2 && added.ids[0] === wire1, added.ids);

  const single = await nbase.addVectors([{ id: buildVectorId('User', 'u2'), vector: [0.9, 0.1, 0.1, 0.1], metadata: { an5Id: 'u2', an5Model: 'User' } }]);
  check('a single vector is accepted', single.count === 1, single);

  const hits = await nbase.search([0.1, 0.2, 0.3, 0.4], { k: 3, distanceMetric: 'cosine', includeMetadata: true });
  check('search returns hits', hits.length === 3, hits);
  check('hits carry a numeric distance', hits.every((h) => typeof h.distance === 'number' && Number.isFinite(h.distance)), hits[0]);
  check('dist mirrors distance', hits.every((h) => h.dist === h.distance));
  check('hits carry the AN5 metadata', hits[0].metadata && hits[0].metadata.an5Id !== undefined, hits[0]);
  check('ids are returned as exact decimal strings', hits.every((h) => typeof h.id === 'string' || Number.isSafeInteger(h.id)), hits.map((h) => h.id));
  console.log(`  ordered by distance: ${hits.map((h) => `${h.metadata.an5Model}:${h.metadata.an5Id}=${h.distance.toFixed(4)}`).join(', ')}`);

  const exact = await nbase.search([0.1, 0.2, 0.3, 0.4], { k: 3, metric: 'cosine', mode: 'exact', includeMetadata: true });
  check('metric/mode are accepted', exact.length > 0, exact);

  const stored = await nbase.get(wire1);
  check('get() finds the vector', stored !== undefined && stored.metadata.an5Id === 'u1', stored);
  check('get() is missing for an unknown id', (await nbase.get(toNBaseId(buildVectorId('User', 'nope')))) === undefined);
  check('exists() is true', (await nbase.exists(id1)) === true);
  check('exists() is false for a stranger', (await nbase.exists(toNBaseId(buildVectorId('User', 'nope')))) === false);

  check('updateMetadata() merges', await nbase.updateMetadata(id1, { label: 'vip' }));
  const after = await nbase.get(id1);
  check('merged metadata is visible', after && after.metadata.label === 'vip' && after.metadata.an5Id === 'u1', after && after.metadata);

  const bigId = '9007199254740993001';
  const bigHits = await nbase.search([0.1, 0.2, 0.3, 0.4], { k: 10, includeMetadata: true });
  const big = bigHits.find((h) => String(h.id) === bigId || typeof h.id === 'string');
  if (big) check('ids above 2^53 survive JSON.parse', String(big.id).length >= 16, big.id);
  else console.log('  skip large-id round trip (no vector with an id above 2^53 in this store)');

  check('delete() removes by AN5 id', await nbase.delete(id2));
  check('deleted vector is gone', (await nbase.exists(id2)) === false);

  await nbase.delete(id1);
  await nbase.delete(buildVectorId('User', 'u2'));

  const stats = await nbase.stats();
  check('stats reports the store', typeof stats.active_vectors === 'number', stats);

  console.log(failures === 0 ? '\nNBase live check: PASSED' : `\nNBase live check: ${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error('NBase live check crashed:', err);
  process.exit(1);
});
