const native = Object.freeze({ sprite: 'sprite.png', animation2d: 'atlas.png', vfx2d: 'atlas.png', hud: 'hud.png', tiles: 'tileset.png', scene2d: 'scene2d.png',
  mesh: 'asset.glb', animation3d: 'asset.glb', vfx3d: 'asset.glb', scene3d: 'asset.glb', music: 'audio.wav', sfx: 'audio.wav' });
const references = ['reference.mp4', 'reference.webp', 'reference.png', 'image.png', 'asset.png', 'asset.glb', 'asset.wav'];
export const promptMediaFiles = new Set([...Object.values(native), ...references]);

export function primaryPromptMedia(run, claims) {
  if (run?.status === 'reference-only') return references.map(name => claims.get(name)).find(Boolean);
  if (run?.status !== 'ready') return undefined;
  const name = native[run.kind];
  return claims.get(name) ?? (run.provider === 'comfy' && name?.endsWith('.png') ? claims.get('image.png') : undefined) ??
    (run.provider === 'solo' || run.provider === 'crew' ? claims.get(run.kind === 'sfx' ? 'asset.wav' : 'asset.png') : undefined);
}
