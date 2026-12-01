"""Downsize embedded glTF textures without re-exporting the scene through Blender."""

import base64
import json
import os
import struct
import tempfile
import zlib
from bisect import bisect_right
from collections import Counter, defaultdict
from contextlib import ExitStack
from pathlib import Path

import bpy
import numpy as np


_PNG = b'\x89PNG\r\n\x1a\n'
_JSON = b'JSON'
_BIN = b'BIN\0'
_ALPHA_MODES = {'BLEND', 'MASK'}
_MATERIAL_EXTENSIONS = {
    'KHR_materials_anisotropy', 'KHR_materials_clearcoat', 'KHR_materials_diffuse_transmission',
    'KHR_materials_dispersion', 'KHR_materials_emissive_strength', 'KHR_materials_ior',
    'KHR_materials_iridescence', 'KHR_materials_pbrSpecularGlossiness', 'KHR_materials_sheen',
    'KHR_materials_specular', 'KHR_materials_transmission', 'KHR_materials_unlit',
    'KHR_materials_volume',
}
_KNOWN_EXTENSIONS = _MATERIAL_EXTENSIONS | {
    'KHR_draco_mesh_compression', 'KHR_lights_punctual', 'KHR_materials_variants',
    'KHR_mesh_quantization', 'KHR_texture_basisu', 'KHR_texture_transform',
    'EXT_texture_webp', 'MSFT_texture_dds',
}


def _read_glb(path):
    data = memoryview(path.read_bytes())
    if len(data) < 20 or struct.unpack_from('<4sII', data) != (b'glTF', 2, len(data)):
        raise ValueError('Esperado um GLB 2.0 autocontido.')
    chunks = []
    offset = 12
    while offset + 8 <= len(data):
        length, kind = struct.unpack_from('<I4s', data, offset)
        end = offset + 8 + length
        if length % 4 or end > len(data):
            raise ValueError('Chunk GLB inválido.')
        chunks.append((kind, data[offset + 8:end]))
        offset = end
    if offset != len(data) or chunks[0][0] != _JSON:
        raise ValueError('O GLB não possui um chunk JSON válido.')
    doc = json.loads(bytes(chunks[0][1]))
    has_binary = len(chunks) > 1 and chunks[1][0] == _BIN
    binary = chunks[1][1] if has_binary else memoryview(b'')
    if any(kind in {_JSON, _BIN} for kind, _ in chunks[2 if has_binary else 1:]):
        raise ValueError('A ordem dos chunks GLB é inválida.')
    for resource in (*doc.get('buffers', []), *doc.get('images', [])):
        if 'uri' in resource and not resource['uri'].startswith('data:'):
            raise ValueError('Use GLB autocontido; há dados referenciados por URI externa.')
    buffers = doc.get('buffers', [])
    buffer_size = buffers[0]['byteLength'] if buffers and 'uri' not in buffers[0] else 0
    if not 0 <= len(binary) - buffer_size <= 3 or any('uri' not in item for item in buffers[1:]):
        raise ValueError('O chunk BIN não corresponde ao buffer do GLB.')
    return doc, binary, chunks, len(data), buffer_size


def _texture_roles(doc):
    textures = doc.get('textures', [])
    roles = defaultdict(set)

    def mark(info, role, mode):
        texture = textures[info['index']]
        if 'source' in texture:
            roles[texture['source']].add((role, mode))
        for alternate in texture.get('extensions', {}).values():
            if 'source' in alternate:
                roles[alternate['source']].add((role, 'extension'))

    for texture in textures:
        if texture.get('extensions') and 'source' in texture:
            roles[texture['source']].add(('fallback', 'extension'))
    for material in doc.get('materials', []):
        pbr = material.get('pbrMetallicRoughness', {})
        color_mode = 'srgb-alpha' if material.get('alphaMode') in _ALPHA_MODES else 'srgb'
        for owner, role, mode in (
            (pbr, 'baseColorTexture', color_mode), (pbr, 'metallicRoughnessTexture', 'linear'),
            (material, 'occlusionTexture', 'linear'), (material, 'normalTexture', 'normal'),
            (material, 'emissiveTexture', 'srgb'),
        ):
            if role in owner:
                mark(owner[role], role, mode)
        for name, extension in material.get('extensions', {}).items():
            if name in _MATERIAL_EXTENSIONS:
                for key, value in extension.items():
                    if key.endswith('Texture'):
                        mark(value, key, 'extension')
    return roles


def _image_dimensions(payload, mime):
    if mime == 'image/png' and len(payload) >= 26 and payload[:8] == _PNG and payload[12:16] == b'IHDR':
        return struct.unpack_from('>II', payload, 16)
    if mime == 'image/jpeg' and payload[:2] == b'\xff\xd8':
        # Scan only the marker headers before the first entropy-coded scan.
        pos = 2
        while pos + 4 <= len(payload) and payload[pos] == 0xff:
            pos += 1
            while pos < len(payload) and payload[pos] == 0xff:
                pos += 1
            if pos + 3 > len(payload) or payload[pos] in (0xda, 0xd9):
                break
            marker = payload[pos]
            length, = struct.unpack_from('>H', payload, pos + 1)
            if length < 2 or pos + 1 + length > len(payload):
                break
            if marker in {0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf} and length >= 8:
                height, width = struct.unpack_from('>HH', payload, pos + 4)
                return width, height
            pos += 1 + length
    if mime == 'image/ktx2' and len(payload) >= 28 and payload[:12] == b'\xabKTX 20\xbb\r\n\x1a\n':
        return struct.unpack_from('<II', payload, 20)
    return None, None


def _area_axis(pixels, target, axis):
    if pixels.shape[axis] == target:
        return pixels
    src = np.moveaxis(pixels, axis, 0)
    extent = len(src)
    if extent % target == 0:
        result = src.reshape(target, extent // target, *src.shape[1:]).mean(axis=1)
    else:
        result = np.empty((target, *src.shape[1:]), dtype=np.float32)
        for i, row in enumerate(result):
            first, left = divmod(i * extent, target)
            stop, right = divmod((i + 1) * extent, target)
            np.sum(src[first + bool(left):stop], axis=0, out=row)
            row *= target / extent
            if left:
                row += src[first] * ((target - left) / extent)
            if right:
                row += src[stop] * (right / extent)
    return np.moveaxis(result, 0, axis)


def _srgb_decode(rgb):
    high = rgb > 0.04045
    np.add(rgb, 0.055, out=rgb, where=high)
    np.divide(rgb, 1.055, out=rgb, where=high)
    np.power(rgb, 2.4, out=rgb, where=high)
    np.logical_not(high, out=high)
    np.divide(rgb, 12.92, out=rgb, where=high)


def _srgb_encode(rgb):
    high = rgb > 0.0031308
    np.power(rgb, 1 / 2.4, out=rgb, where=high)
    np.multiply(rgb, 1.055, out=rgb, where=high)
    np.subtract(rgb, 0.055, out=rgb, where=high)
    np.logical_not(high, out=high)
    np.multiply(rgb, 12.92, out=rgb, where=high)


def _png_chunk_parts(kind, payload):
    return struct.pack('>I4s', len(payload), kind), payload, struct.pack('>I', zlib.crc32(payload, zlib.crc32(kind)))


def _encode_png(pixels):
    height, width, channels = pixels.shape
    encoder = zlib.compressobj(6)
    compressed = bytearray()
    prev = None
    # Blender's pixel rows are bottom first; PNG rows are top first.
    for row in pixels[::-1]:
        sub = row.copy()
        np.subtract(row[1:], row[:-1], out=sub[1:])
        candidates = [(0, row), (1, sub)]
        if prev is not None:
            candidates.append((2, row - prev))
        kind, filtered = min(candidates, key=lambda item: np.abs(item[1].view(np.int8).astype(np.int16)).sum())
        compressed.extend(encoder.compress(bytes((kind,))))
        compressed.extend(encoder.compress(filtered.tobytes()))
        prev = row
    compressed.extend(encoder.flush())
    header = struct.pack('>IIBBBBB', width, height, 8, 2 if channels == 3 else 6, 0, 0, 0)
    return b''.join((_PNG, *_png_chunk_parts(b'IHDR', header), *_png_chunk_parts(b'IDAT', compressed),
                     *_png_chunk_parts(b'IEND', b'')))


def _resize(payload, mime, source_size, target_size, mode, directory):
    source = directory / ('source.png' if mime == 'image/png' else 'source.jpg')
    source.write_bytes(payload)
    image = bpy.data.images.load(str(source), check_existing=False)
    try:
        # Request encoded samples, not Blender's scene color or premultiplied alpha.
        image.colorspace_settings.name = 'Non-Color'
        image.alpha_mode = 'CHANNEL_PACKED'
        width, height = image.size
        channels = image.channels
        if (width, height) != source_size or channels not in (3, 4) or image.is_float:
            raise ValueError('O decodificador não retornou os canais esperados para a textura GLB.')
        pixels = np.empty((height, width, channels), dtype=np.float32)
        image.pixels.foreach_get(pixels.ravel())
    finally:
        bpy.data.images.remove(image)

    if mode.startswith('srgb'):
        _srgb_decode(pixels[..., :3])
    premultiply = mode == 'srgb-alpha' and channels == 4
    if premultiply:
        pixels[..., :3] *= pixels[..., 3:4]
    width, height = target_size
    pixels = _area_axis(_area_axis(pixels, width, 1), height, 0)
    if premultiply:
        alpha = pixels[..., 3:4]
        np.divide(pixels[..., :3], alpha, out=pixels[..., :3], where=alpha > 0)
    if mode.startswith('srgb'):
        _srgb_encode(pixels[..., :3])
    np.multiply(pixels, 255, out=pixels)
    np.rint(pixels, out=pixels)
    np.clip(pixels, 0, 255, out=pixels)
    if channels == 4 and pixels[..., 3].min() == 255:
        pixels = pixels[..., :3]
    return _encode_png(pixels.astype(np.uint8))


def _view_layout(doc, buffer_size):
    views = doc.get('bufferViews', [])
    binary_views = {}
    for index, view in enumerate(views):
        if view['buffer'] == 0 and buffer_size:
            offset, length = view.get('byteOffset', 0), view['byteLength']
            if offset < 0 or length <= 0 or offset + length > buffer_size:
                raise ValueError('Há uma bufferView fora do buffer GLB.')
            binary_views[index] = (offset, offset + length)

    shared = {index for index, view in enumerate(views) if 'target' in view or 'byteStride' in view}
    shared.update(index for index, count in Counter(image['bufferView'] for image in doc.get('images', []) if 'bufferView' in image).items() if count > 1)
    for accessor in doc.get('accessors', []):
        if 'bufferView' in accessor:
            shared.add(accessor['bufferView'])
        if 'sparse' in accessor:
            shared.update(accessor['sparse'][key]['bufferView'] for key in ('values', 'indices'))
    for mesh in doc.get('meshes', []):
        for primitive in mesh['primitives']:
            draco = primitive.get('extensions', {}).get('KHR_draco_mesh_compression')
            if draco is not None:
                shared.add(draco['bufferView'])
    rightmost_end, rightmost_view = -1, None
    for index, (start, end) in sorted(binary_views.items(), key=lambda item: item[1]):
        if start < rightmost_end:
            shared.update((index, rightmost_view))
        if end > rightmost_end:
            rightmost_end, rightmost_view = end, index
    return binary_views, shared


def _rewrite(path, destination, doc, binary, chunks, binary_views, replacements):
    views = doc.get('bufferViews', [])
    spans = []
    savings = [0]
    for index, payload in sorted(replacements.items(), key=lambda item: binary_views[item[0]]):
        start, end = binary_views[index]
        padding = (end - start - len(payload)) % 4
        savings.append(savings[-1] + end - start - len(payload) - padding)
        spans.append((start, end, payload, padding))
        views[index]['byteLength'] = len(payload)
    ends = [span[1] for span in spans]
    if spans:
        for index, (start, _) in binary_views.items():
            new_start = start - savings[bisect_right(ends, start)]
            if new_start != start:
                views[index]['byteOffset'] = new_start
        doc['buffers'][0]['byteLength'] -= savings[-1]
    metadata = json.dumps(doc, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    json_padding = b' ' * (-len(metadata) % 4)
    length = 20 + len(metadata) + len(json_padding) + sum(8 + len(chunk) for _, chunk in chunks[1:]) - savings[-1]
    with destination.open('wb') as stream:
        stream.write(struct.pack('<4sIII4s', b'glTF', 2, length, len(metadata) + len(json_padding), _JSON))
        stream.write(metadata)
        stream.write(json_padding)
        for kind, chunk in chunks[1:]:
            stream.write(struct.pack('<I4s', len(chunk) - (savings[-1] if kind == _BIN else 0), kind))
            if kind != _BIN or not spans:
                stream.write(chunk)
                continue
            pos = 0
            for start, end, payload, padding in spans:
                stream.write(binary[pos:start])
                stream.write(payload)
                stream.write(b'\0' * padding)
                pos = end
            stream.write(binary[pos:])
        if stream.tell() != length:
            raise ValueError('Tamanho incorreto ao reconstruir o GLB.')
    os.replace(destination, path)
    return length


def _payload(image, binary, binary_views, doc):
    if 'uri' in image:
        header, _, encoded = image['uri'].partition(',')
        if header.endswith(';base64'):
            return base64.b64decode(encoded, validate=True), header[5:-7]
        return None, image.get('mimeType')
    index = image['bufferView']
    if index in binary_views:
        start, end = binary_views[index]
        return binary[start:end], image['mimeType']
    view = doc['bufferViews'][index]
    uri = doc['buffers'][view['buffer']]['uri']
    header, _, data = uri.partition(',')
    if not header.endswith(';base64'):
        return None, image['mimeType']
    decoded = base64.b64decode(data, validate=True)
    start = view.get('byteOffset', 0)
    end = start + view['byteLength']
    if not 0 <= start < end <= len(decoded):
        raise ValueError('Há uma bufferView fora do buffer GLB.')
    return memoryview(decoded)[start:end], image['mimeType']


def _totals(entries, phase, file_size):
    images = [entry[phase] for entry in entries]
    return {
        'glbBytes': file_size,
        'imageBytes': sum(image['bytes'] for image in images) if all(image['bytes'] is not None for image in images) else None,
        # Base-mip RGBA8 equivalent, not measured GPU allocation or VRAM including mips.
        'estimatedRgba8Bytes': sum(4 * image['width'] * image['height'] for image in images)
        if all(image['width'] and image['height'] for image in images) else None,
    }


def optimize_textures(path, max_edge):
    """Atomically update oversized color/packed maps, keeping the original on failure.

    Normal maps need vector renormalization and may share channels with scalar maps;
    keep their bytes untouched rather than averaging them as ordinary color or data.
    """
    if type(max_edge) is not int or max_edge < 1:
        raise ValueError('O limite de textura deve ser um inteiro positivo.')
    path = Path(path).resolve()
    doc, binary, chunks, before_size, buffer_size = _read_glb(path)
    binary_views, shared = _view_layout(doc, buffer_size)
    roles = _texture_roles(doc)
    unknown_extensions = set(doc.get('extensionsUsed', [])) - _KNOWN_EXTENSIONS
    entries, replacements = [], {}
    after_size = before_size
    with ExitStack() as stack:
        directory = None
        for index, image in enumerate(doc.get('images', [])):
            payload, mime = _payload(image, binary, binary_views, doc)
            width, height = _image_dimensions(payload, mime) if payload is not None else (None, None)
            size = {'width': width, 'height': height, 'bytes': len(payload) if payload is not None else None}
            image_roles = roles[index]
            modes = {mode for _, mode in image_roles}
            entry = {'index': index, 'roles': sorted({role for role, _ in image_roles}), 'before': size, 'after': size, 'status': 'unchanged'}
            entries.append(entry)
            if width and height and max(width, height) <= max_edge:
                continue
            view = image.get('bufferView')
            if 'normal' in modes:
                reason = 'normalMap'
            elif unknown_extensions or 'extension' in modes:
                reason = 'extensionUse'
            elif not modes:
                reason = 'unknownRole'
            elif len(modes) != 1:
                reason = 'mixedSampling'
            elif view is not None and view not in binary_views:
                reason = 'uriBuffer'
            elif view in shared:
                reason = 'sharedBufferView'
            elif width is None or height is None or mime not in {'image/png', 'image/jpeg'}:
                reason = 'unsupportedImage'
            elif not width or not height:
                raise ValueError('A textura GLB possui dimensões inválidas.')
            elif mime == 'image/png' and payload[24] > 8:
                reason = 'highPrecision'
            else:
                major = max(width, height)
                target = tuple(max(1, (edge * max_edge + major // 2) // major) for edge in (width, height))
                if directory is None:
                    directory = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix='.forge-textures-', dir=path.parent)))
                resized = _resize(payload, mime, (width, height), target, next(iter(modes)), directory)
                if _image_dimensions(resized, 'image/png') != target or max(target) != max_edge:
                    raise ValueError('A textura otimizada não respeita o limite de dimensões.')
                if len(payload) - len(resized) < (4 if view is not None else 1):
                    reason = 'noByteSavings'
                else:
                    if view is None:
                        image['uri'] = 'data:image/png;base64,' + base64.b64encode(resized).decode('ascii')
                    else:
                        replacements[view] = resized
                    if view is not None or 'mimeType' in image:
                        image['mimeType'] = 'image/png'
                    entry.update(status='resized', after={'width': target[0], 'height': target[1], 'bytes': len(resized)})
                    continue
            entry.update(status='protected', reason=reason)
        if any(entry['status'] == 'resized' for entry in entries):
            after_size = _rewrite(path, directory / 'result.glb', doc, binary, chunks, binary_views, replacements)
    over_budget = []
    unknown_dimensions = []
    for entry in entries:
        width, height = entry['after']['width'], entry['after']['height']
        if not width or not height:
            unknown_dimensions.append(entry['index'])
        elif max(width, height) > max_edge:
            over_budget.append(entry['index'])
    return {'maxEdge': max_edge, 'before': _totals(entries, 'before', before_size),
            'after': _totals(entries, 'after', after_size), 'images': entries,
            'overBudget': over_budget, 'unknownDimensions': unknown_dimensions}
