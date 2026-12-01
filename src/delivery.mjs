import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { categories, reviewCriteria } from './quality/rubric.mjs';

const routes = Object.freeze({
  sprite: ['raster', 'sprite.png', 'sprite.json', 'Use receita para preservar pixel grid, pivô e camadas. Difusão pode fornecer uma referência visual.'],
  animation2d: ['raster', 'atlas.png', 'atlas.json', 'Bloqueie poses e contato antes de interpolar. Revise o atlas em reprodução e confira os eventos.'],
  vfx2d: ['raster', 'atlas.png', 'atlas.json', 'Use atlas transparente e origem fixa; confira início, pico e dissipação em fundos de jogo.'],
  hud: ['raster', 'hud.png', 'hud.json', 'Use regiões nomeadas, confira os estados e leia o HUD no menor tamanho de jogo.'],
  tiles: ['raster', 'tileset.png', 'map.json', 'Teste as transições e as emendas declaradas no mapa composto, com a filtragem da engine.'],
  scene2d: ['raster', 'scene2d.png', 'scene2d.json', 'Autore planos separados e preserve a área jogável; o PNG composto não atesta cada camada.'],
  mesh: ['spatial', 'asset.glb', null, 'Para low poly/voxel use geometria declarativa ou Blender. Para forma orgânica, aprove uma referência antes de reconstruir e pintar; para um prop rígido com medidas e materiais críticos, prefira autoria controlada no Blender.'],
  animation3d: ['spatial', 'asset.glb', null, 'A receita anima nós rígidos. Para deformação esquelética, parta de uma malha e rig editáveis e importe o clip no Godot.'],
  vfx3d: ['spatial', 'asset.glb', null, 'A receita anima nós visíveis; para partículas nativas, integre o sistema na engine e valide em movimento.'],
  scene3d: ['spatial', 'asset.glb', null, 'Separe módulos e valide escala, pivô e navegabilidade na engine.'],
  sfx: ['audio', 'audio.wav', 'audio.json', 'Use cues e confira ataque, cauda e mascaramento no mix do jogo, sem inferir percepção do RMS.'],
  music: ['audio', 'audio.wav', 'audio.json', 'Marque o loop quando necessário e escute a transição repetida no mix, incluindo caudas e downbeat.'],
});

export const nativeComfySupported = kind => routes[kind][0] !== 'raster';

export function deliveryCategory(kind) {
  const [family, master, sidecar, guidance] = routes[kind];
  return {
    kind, family, label: categories[kind][0], guidance,
    native: { recipe: [master, ...(sidecar ? [sidecar] : [])], comfy: nativeComfySupported(kind) ? (family === 'spatial' ? 'glb' : 'wav') : null },
    review: reviewCriteria(kind),
  };
}

export async function verifyNativeDelivery({ kind, provider, artifacts, metadata, folder }) {
  const [family, master, sidecar] = routes[kind];
  const receipts = new Map(artifacts.map(artifact => [artifact.name, artifact]));
  const composed = provider !== 'comfy';
  const extension = family === 'spatial' ? 'glb' : 'wav';
  const names = composed ? [master] : metadata.stages.at(-1).outputs.filter(row => row.extension === extension).map(row => row.name);
  const sidecarName = composed && sidecar;
  const candidates = [];
  const checks = [];
  if (!names.length) checks.push({ label: 'Master nativo', status: 'fail', detail: `A última etapa ComfyUI não entregou ${extension.toUpperCase()}.` });

  async function verified(receipt, name) {
    if (!receipt) throw new Error(`Artefato obrigatório ausente: ${name}.`);
    const bytes = await readFile(join(folder, name));
    if (bytes.length !== receipt.bytes || createHash('sha256').update(bytes).digest('hex') !== receipt.sha256) {
      throw new Error(`O tamanho ou SHA-256 de ${name} difere do manifesto.`);
    }
    return bytes;
  }

  for (const name of names) {
    const asset = receipts.get(name), supporting = sidecarName && receipts.get(sidecarName);
    const candidate = { name, ...(asset && { sha256: asset.sha256 }), ...(supporting && { sidecar: { name: sidecarName, sha256: supporting.sha256 } }) };
    candidates.push(candidate);
    try {
      const bytes = await verified(asset, name);
      const data = sidecarName ? JSON.parse(await verified(supporting, sidecarName)) : undefined;
      let result;
      if (family === 'raster') {
        const { inspectRaster } = await import('./quality/raster.mjs');
        result = await inspectRaster(bytes, { kind, metadata: data, options: { expectMotion: kind === 'animation2d' || kind === 'vfx2d' } });
      } else if (family === 'spatial') {
        const { inspectSpatial } = await import('./quality/spatial.mjs');
        result = inspectSpatial(bytes, { kind, requireNative: true, expectMotion: kind === 'animation3d' || kind === 'vfx3d' });
      } else {
        const { inspectAudio } = await import('./quality/audio.mjs');
        result = inspectAudio(bytes, { kind, options: composed ? { expectedChannels: 2, expectedSampleRate: 48000, requiresLoop: Boolean(data.loop) } : {} });
      }
      Object.assign(candidate, result);
    } catch (error) {
      candidate.checks = [{ label: 'Inspeção do master', status: 'fail', detail: error.message }];
    }
  }
  const allChecks = checks.concat(candidates.flatMap(candidate => candidate.checks));
  const status = allChecks.some(check => check.status === 'fail') ? 'fail' : allChecks.some(check => check.status === 'unmeasured') ? 'partial' : 'pass';
  return { schemaVersion: 1, kind, status, checks, candidates };
}
