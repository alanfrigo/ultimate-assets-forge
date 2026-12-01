const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const natural = value => Number.isSafeInteger(value) && value >= 0;

function invalid(message) {
  throw new Error(`GLB: ${message}`);
}

/** Parse GLB v2 without fetching external resources. Embedded views borrow the input bytes. */
export function glbDocument(buffer) {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) invalid('expected bytes');
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (bytes.length < 20 || bytes.readUInt32LE(0) !== 0x46546c67 || bytes.readUInt32LE(4) !== 2) invalid('expected a version 2 header');
  if (bytes.readUInt32LE(8) !== bytes.length) invalid('header length differs from file length');

  let json, bin = null;
  for (let offset = 12, chunk = 0; offset < bytes.length; chunk++) {
    if (bytes.length - offset < 8) invalid('truncated chunk header');
    const length = bytes.readUInt32LE(offset), type = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (length % 4 !== 0 || length > bytes.length - start) invalid(`chunk ${chunk} has an invalid length`);
    offset = start + length;
    if (chunk === 0 && type !== JSON_CHUNK) invalid('first chunk must be JSON');
    if (type === JSON_CHUNK) {
      if (chunk !== 0) invalid('unexpected second JSON chunk');
      try {
        json = JSON.parse(decoder.decode(bytes.subarray(start, offset)));
      } catch {
        invalid('invalid UTF-8 JSON chunk');
      }
    } else if (type === BIN_CHUNK) {
      if (chunk !== 1) invalid('BIN chunk must occur at most once, immediately after JSON');
      bin = bytes.subarray(start, offset);
    }
  }

  if (!object(json) || !object(json.asset) || json.asset.version !== '2.0' ||
      (json.asset.minVersion !== undefined && json.asset.minVersion !== '2.0')) invalid('expected a glTF 2.0 asset');
  const buffers = json.buffers === undefined ? [] : json.buffers;
  const views = json.bufferViews === undefined ? [] : json.bufferViews;
  if (!Array.isArray(buffers) || !Array.isArray(views)) invalid('buffers and bufferViews must be arrays');
  for (const [i, descriptor] of buffers.entries()) {
    if (!object(descriptor) || !natural(descriptor.byteLength) || descriptor.byteLength === 0 ||
        (descriptor.uri !== undefined && (typeof descriptor.uri !== 'string' || descriptor.uri.length === 0))) {
      invalid(`buffers[${i}] has an invalid byteLength or URI`);
    }
  }
  const embedded = buffers.length > 0 && buffers[0].uri === undefined;
  if (embedded && (!bin || buffers[0].byteLength > bin.length)) invalid('embedded buffer exceeds the BIN chunk or the BIN chunk is absent');
  for (const [i, descriptor] of views.entries()) {
    if (!object(descriptor) || !natural(descriptor.buffer) || descriptor.buffer >= buffers.length ||
        !natural(descriptor.byteLength) || descriptor.byteLength === 0) invalid(`bufferViews[${i}] has an invalid buffer index or byteLength`);
    const offset = descriptor.byteOffset === undefined ? 0 : descriptor.byteOffset;
    if (!natural(offset) || descriptor.byteLength > buffers[descriptor.buffer].byteLength - offset) invalid(`bufferViews[${i}] exceeds its buffer`);
    const stride = descriptor.byteStride;
    if (stride !== undefined && (!natural(stride) || stride < 4 || stride > 252 || stride % 4 !== 0)) invalid(`bufferViews[${i}] has an invalid byteStride`);
    if (descriptor.target !== undefined && descriptor.target !== 34962 && descriptor.target !== 34963) invalid(`bufferViews[${i}] has an invalid target`);
  }

  return { json, bin, view(index) {
    if (!natural(index) || index >= views.length) invalid(`invalid bufferView index ${index}`);
    const descriptor = views[index];
    if (descriptor.buffer !== 0 || !embedded) invalid(`bufferViews[${index}] is not in the embedded BIN buffer`);
    const start = descriptor.byteOffset ?? 0;
    return bin.subarray(start, start + descriptor.byteLength);
  } };
}
