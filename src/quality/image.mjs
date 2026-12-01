import sharp from 'sharp';

export async function decodeImage(buffer, { dataMap = false } = {}) {
  const input = sharp(buffer, { failOn: 'warning', limitInputPixels: 64 * 1024 * 1024, ignoreIcc: dataMap });
  const { format, pages } = await input.metadata();
  if (!['png', 'jpeg', 'webp', 'gif', 'heif', 'tiff'].includes(format) || pages > 1) {
    throw new Error(`Expected a single raster image; got ${format}${pages > 1 ? ` (${pages} pages)` : ''}.`);
  }
  const { data, info } = await input.toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 4) throw new Error('RGBA decoding did not return four channels.');
  return { data, width: info.width, height: info.height, format };
}

export function boundsInside(rect, width, height) {
  return rect && Number.isSafeInteger(rect.x) && Number.isSafeInteger(rect.y) &&
    Number.isSafeInteger(rect.width) && Number.isSafeInteger(rect.height) &&
    rect.x >= 0 && rect.y >= 0 && rect.width > 0 && rect.height > 0 &&
    rect.x + rect.width <= width && rect.y + rect.height <= height;
}

export function imageStats(image, rect = { x: 0, y: 0, width: image.width, height: image.height }, palette = false) {
  const { data } = image;
  let left = rect.width, top = rect.height, right = -1, bottom = -1;
  let transparent = 0, partial = 0, opacity = 0, peakAlpha = 0, colors = 0;
  let smallPalette = palette ? new Set() : null;
  let paletteBits;
  for (let y = 0; y < rect.height; y++) {
    let i = ((rect.y + y) * image.width + rect.x) * 4;
    for (let x = 0; x < rect.width; x++, i += 4) {
      const alpha = data[i + 3];
      if (!alpha) {
        transparent++;
        continue;
      }
      if (alpha !== 255) partial++;
      opacity += alpha;
      peakAlpha = Math.max(peakAlpha, alpha);
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      bottom = y;
      if (palette) {
        const rgb = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
        if (smallPalette) {
          smallPalette.add(rgb);
          if (smallPalette.size === 4096) {
            paletteBits = new Uint32Array(1 << 19);
            for (const color of smallPalette) paletteBits[color >>> 5] |= 1 << (color & 31);
            colors = smallPalette.size;
            smallPalette = null;
          }
        } else {
          const word = rgb >>> 5;
          const bit = 1 << (rgb & 31);
          if (!(paletteBits[word] & bit)) {
            paletteBits[word] |= bit;
            colors++;
          }
        }
      }
    }
  }
  const pixels = rect.width * rect.height;
  return {
    transparent, partial, opaque: pixels - transparent - partial, visible: pixels - transparent,
    meanAlpha: opacity / (pixels * 255), peakAlpha: peakAlpha / 255,
    bounds: right < 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 },
    colors: smallPalette?.size ?? colors,
  };
}

// Equal treatment of alpha and premultiplied RGB; hidden RGB cannot create a seam.
export function pixelDifference(data, a, b) {
  const aa = data[a + 3], ba = data[b + 3];
  if (!aa && !ba) return 0;
  return (Math.abs(aa - ba) * 255 + Math.abs(data[a] * aa - data[b] * ba) +
    Math.abs(data[a + 1] * aa - data[b + 1] * ba) + Math.abs(data[a + 2] * aa - data[b + 2] * ba)) / (4 * 255 ** 2);
}
