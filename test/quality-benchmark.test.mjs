import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { benchmarkCatalog, benchmarkFile } from '../src/benchmark-catalog.mjs';

const exec = promisify(execFile);
const tool = fileURLToPath(new URL('../tools/benchmark-quality.mjs', import.meta.url));
const run = (...args) => exec(process.execPath, [tool, ...args], { windowsHide: true });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = async path => JSON.parse(await readFile(path));
const writeJson = (path, value) => writeFile(path, JSON.stringify(value));
const sprite = { id: 'coletavel', kind: 'sprite', role: 'prop', archetype: 'Cristal', style: 'Pixel art', label: 'Ícone', example: true };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'forge-quality-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, suite: join(dir, 'suite.json'), output: join(dir, 'benchmark', 'quality') };
}

test('compara o corpus declarado sem tornar arquivo ausente uma aprovação', async t => {
  const {dir, suite, output} = await fixture(t);
  await writeJson(join(dir, 'fragment.json'), { cases: [
    { id: 'local-ausente', kind: 'mesh', label: 'Prop ausente', style: 'Voxel', asset: 'missing.glb', optional: true },
    { id: 'raster-corrompido', kind: 'sprite', label: 'Raster quebrado', style: 'Pixel art', asset: 'bad.png' },
  ] });
  await writeFile(join(dir, 'bad.png'), 'não é uma imagem');
  await writeJson(suite, { schemaVersion: 1, seed: 42, includes: ['fragment.json'], cases: [sprite] });
  await assert.rejects(run('--suite', suite, '--output', output, '--strict'), { code: 2 });
  const result = await readJson(join(output, 'quality-report.json'));
  assert.equal(result.cases[0].subject.dimension, '2D');
  assert.equal(result.cases[1].technical, 'unmeasured');
  assert.equal(result.cases[2].technical, 'fail');
  assert.equal(result.sourceManifests.length, 2);
  assert.equal(result.sourceManifests[1].sha256, sha(await readFile(join(dir, 'fragment.json'))));
  const known = 'benchmark/quality/quality-assets/coletavel/asset.png';
  assert.equal((await benchmarkFile(dir, known)).contentType, 'image/png');
  assert.equal(await benchmarkFile(dir, 'benchmark/quality/quality-assets/coletavel/other.png'), null);
  const { sections: [{ reports: [overview] }] } = await benchmarkCatalog(dir);
  assert.deepEqual(overview.tables[0].rows[0], ['Prop 2D', '1/1', 'Cristal', 'Pixel art']);
  assert.match(overview.notes.join(' '), /Revisão humana: 0\/3/);
});

test('revisão humana não aceita laudo antigo nem master trocado', async t => {
  const {dir, suite, output} = await fixture(t);
  await writeJson(suite, { schemaVersion: 1, seed: 42, cases: [sprite] });
  await run('--suite', suite, '--output', output);
  const ratings = await readJson(join(output, 'quality-ratings-template.json'));
  ratings.reviewer = 'Revisora de teste';
  const [entry] = ratings.ratings;
  entry.decision = 'revise';
  entry.evidence = 'Contorno pouco legível na vista de teste.';
  for (const key of Object.keys(entry.scores)) entry.scores[key] = 2;
  const path = join(dir, 'ratings.json');
  await writeJson(path, { ...ratings, reportSha256: '0'.repeat(64) });
  await assert.rejects(run('rate', '--output', output, '--ratings', path), { code: 1, stderr: /versão exata/ });
  await writeJson(path, ratings);
  const [c] = (await readJson(join(output, 'quality-report.json'))).cases;
  const filename = join(output, c.asset.file);
  const original = await readFile(filename);
  await writeFile(filename, Buffer.concat([original, Buffer.from([0])]));
  await assert.rejects(run('rate', '--output', output, '--ratings', path), { code: 1, stderr: /master arquivado mudou/ });
  await writeFile(filename, original);
  await run('rate', '--output', output, '--ratings', path);
  const {sections: [{reports: [overview, card]}]} = await benchmarkCatalog(dir);
  assert.match(overview.notes.join(' '), /Revisão humana: 1\/1/);
  assert.equal(card.tables.at(-1).rows[0][1], 2);
  assert.equal(card.notes.at(-1), entry.evidence);
});
