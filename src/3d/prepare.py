import json
import os
import shutil
import struct
import sys
from pathlib import Path

import bpy

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

from batch_meshes import batch_skinned_meshes
from motion import animate_rig
from optimize import optimize_meshes
from repair import repair_meshes
from rig import make_rig
from retarget import retarget_clips
from texture_budget import optimize_textures


def glb_json(path):
    with open(path, 'rb') as stream:
        _, version, _, length, kind = struct.unpack('<IIIII', stream.read(20))
        if version != 2 or kind != 0x4E4F534A or length > 32 * 1024 * 1024:
            raise ValueError('Esperado um GLB 2.0 com JSON de até 32 MiB.')
        return json.loads(stream.read(length))

def material_texture_roles(doc):
    roles = set()
    for material in doc.get('materials', []):
        pbr = material.get('pbrMetallicRoughness', {})
        roles.update(key for key in ('baseColorTexture', 'metallicRoughnessTexture') if key in pbr)
        roles.update(key for key in ('normalTexture', 'occlusionTexture', 'emissiveTexture') if key in material)
    return roles


def make_skinned_meshes_scene_roots(path, doc):
    # Blender bakes mesh vertices and binds in scene space, but emits the
    # meshes as armature children. glTF ignores the parent transform there.
    nodes = doc['nodes']
    skinned = {i for i, node in enumerate(nodes) if 'skin' in node and 'mesh' in node}
    parents = {child: i for i, node in enumerate(nodes) for child in node.get('children', []) if child in skinned}
    if not parents:
        return
    for child in parents:
        if any(field in nodes[child] for field in ('matrix', 'translation', 'rotation', 'scale', 'children')):
            raise ValueError('O exportador mudou a convenção de transformação de malha skinnada.')
    for scene in doc['scenes']:
        roots = scene['nodes']
        pending = list(roots)
        while pending:
            for child in nodes[pending.pop()].get('children', []):
                if child in parents:
                    roots.append(child)
                else:
                    pending.append(child)
    for parent in set(parents.values()):
        children = [child for child in nodes[parent]['children'] if child not in parents]
        if children:
            nodes[parent]['children'] = children
        else:
            del nodes[parent]['children']
    data = json.dumps(doc, separators=(',', ':'), allow_nan=False).encode('utf-8')
    data += b' ' * (-len(data) % 4)
    destination = path + '.next'
    with open(path, 'rb') as source, open(destination, 'wb') as output:
        magic, version, total, old_length, kind = struct.unpack('<IIIII', source.read(20))
        source.seek(old_length, 1)
        output.write(struct.pack('<IIIII', magic, version, total - old_length + len(data), len(data), kind))
        output.write(data)
        shutil.copyfileobj(source, output, 1024 * 1024)
    os.replace(destination, path)



def inspect_export(doc, before, geometry=None, rig=None, clips=None, batch=None):
    nodes = doc.get('nodes', [])
    accessors = doc.get('accessors', [])
    meshes = doc.get('meshes', [])
    triangle_counts = []
    primitive_counts = []
    uv_primitives = 0
    for mesh in meshes:
        count = 0
        primitive_counts.append(len(mesh['primitives']))
        for primitive in mesh['primitives']:
            if primitive.get('mode', 4) != 4:
                raise ValueError('O exportador entregou uma primitiva diferente de triângulos.')
            attributes = primitive['attributes']
            uv_primitives += 'TEXCOORD_0' in attributes
            n = accessors[primitive.get('indices', attributes['POSITION'])]['count']
            if n % 3:
                raise ValueError('A contagem de índices do GLB não é divisível por três.')
            count += n // 3
        triangle_counts.append(count)
    mesh_indices = [node['mesh'] for node in nodes if 'mesh' in node]
    triangles = sum(triangle_counts[index] for index in mesh_indices)
    surfaces = sum(primitive_counts[index] for index in mesh_indices)
    expected = batch['outputInstances'] if batch is not None else geometry['instanceCount'] if geometry is not None else len(mesh_indices)
    if not triangles or len(mesh_indices) != expected:
        raise ValueError('O exportador entregou uma contagem inesperada de instâncias de malha.')
    target = geometry['targetTriangles'] if geometry is not None else None
    if target is not None and triangles > target:
        raise ValueError(f'O GLB exportado excede o teto de {target}: {triangles} triângulos.')
    if batch is not None and (surfaces != batch['outputSurfaces'] or triangles != geometry['after']):
        raise ValueError(f'Consolidação alterou topologia ou a contagem de superfícies esperada: {triangles} triângulos, {surfaces} superfícies.')
    image_count = len(doc.get('images', []))
    if before.get('images') and not image_count:
        raise ValueError('O GLB exportado perdeu todas as imagens do original.')
    texture_roles = material_texture_roles(doc)
    lost = material_texture_roles(before) - texture_roles
    if lost:
        raise ValueError(f'O GLB exportado perdeu canais de textura: {", ".join(sorted(lost))}.')
    if any('TEXCOORD_0' in primitive['attributes'] for mesh in before.get('meshes', []) for primitive in mesh['primitives']) and not uv_primitives:
        raise ValueError('O GLB exportado perdeu todas as coordenadas UV0.')
    skins = doc.get('skins', [])
    skinned_nodes = [node for node in nodes if 'skin' in node and 'mesh' in node]
    if rig is not None:
        if not skinned_nodes or len(skinned_nodes) != sum('mesh' in node for node in nodes):
            raise ValueError('O exportador não vinculou todas as malhas ao esqueleto.')
        for node in skinned_nodes:
            skin = skins[node['skin']]
            if not skin['joints'] or accessors[skin['inverseBindMatrices']]['count'] != len(skin['joints']):
                raise ValueError('Bind pose incompleta no GLB exportado.')
            for primitive in meshes[node['mesh']]['primitives']:
                if not {'JOINTS_0', 'WEIGHTS_0'} <= set(primitive['attributes']):
                    raise ValueError('Uma primitiva exportada não possui joints e pesos.')
    all_animations = doc.get('animations', [])
    animations = {item['name']: item for item in all_animations if 'name' in item}
    original_clips = {item['name'] for item in before.get('animations', []) if 'name' in item}
    if not original_clips <= animations.keys():
        raise ValueError(f'O GLB exportado perdeu clips de origem: {", ".join(sorted(original_clips - animations.keys()))}.')
    for clip in clips.get('clips', []) if clips is not None else []:
        animation = animations.get(clip['name'])
        if animation is None or not animation['channels']:
            raise ValueError(f'Clip {clip["name"]!r} ausente do GLB exportado.')
        duration = max(accessors[sample['input']]['max'][0] for sample in animation['samplers'])
        if abs(duration - clip['duration']) > 1e-4:
            raise ValueError(f'Clip {clip["name"]!r} exportado com {duration:g} s em vez de {clip["duration"]:g} s.')
    return {'triangles': triangles, 'triangleDeltaFromScene': triangles - geometry['after'] if geometry else 0,
            'meshes': len(meshes), 'meshInstances': len(mesh_indices), 'surfaces': surfaces,
            'materials': len(doc.get('materials', [])), 'images': image_count,
            'textureRoles': sorted(texture_roles), 'uvPrimitives': uv_primitives,
            'skins': len(skins), 'skinnedMeshes': len(skinned_nodes),
            'animations': [{'name': item.get('name'), 'channels': len(item['channels'])} for item in all_animations]}


def write_report(config, exported, geometry, rig=None, motion=None, retarget=None, batch=None, textures=None, repair=None):
    with open(config['report'], 'w', encoding='utf-8') as report:
        json.dump({'blender': bpy.app.version_string, 'geometry': geometry, 'rig': rig,
                   'motion': motion, 'retarget': retarget, 'batch': batch,
                   'textures': textures, 'repair': repair, 'glb': exported}, report, ensure_ascii=False, allow_nan=False)


def texture_only(config, before, edge):
    # Retain the original scene and accessors; no import/export round trip for an image-only operation.
    shutil.copyfile(config['input'], config['output'])
    textures = optimize_textures(config['output'], edge)
    exported = inspect_export(glb_json(config['output']), before)
    triangles = exported['triangles']
    geometry = {'before': triangles, 'after': triangles, 'targetTriangles': None,
                'meshCount': exported['meshes'], 'instanceCount': exported['meshInstances'], 'method': 'textures-only'}
    write_report(config, exported, geometry, textures=textures)

def repair_only(config, before, edge, meshes):
    repair = repair_meshes(meshes)
    original = inspect_export(before, before)
    if repair['degenerateFacesRemoved'] or repair['finFacesRemoved']:
        normals = any('NORMAL' in primitive['attributes']
                      for mesh in before['meshes'] for primitive in mesh['primitives'])
        if bpy.ops.export_scene.gltf(filepath=config['output'], export_format='GLB', export_yup=True,
                                     export_animations=False, export_normals=normals) != {'FINISHED'}:
            raise ValueError('Não foi possível exportar o GLB reparado.')
    else:
        shutil.copyfile(config['input'], config['output'])
    textures = optimize_textures(config['output'], edge) if edge is not None else None
    exported = inspect_export(glb_json(config['output']), before)
    counts = {mesh['mesh']: mesh for mesh in repair['meshes']}
    if (original['triangles'] != sum(counts[obj.data.name]['before'] for obj in meshes)
            or exported['triangles'] != sum(counts[obj.data.name]['after'] for obj in meshes)
            or exported['meshInstances'] != original['meshInstances']
            or exported['surfaces'] != original['surfaces']
            or exported['uvPrimitives'] != original['uvPrimitives']):
        raise ValueError('A importação ou exportação do reparo alterou triângulos, instâncias, superfícies ou UVs além do esperado.')
    geometry = {'before': original['triangles'], 'after': exported['triangles'], 'targetTriangles': None,
                'meshCount': exported['meshes'], 'instanceCount': exported['meshInstances'], 'method': 'topology-repair'}
    write_report(config, exported, geometry, textures=textures, repair=repair)


def run(config):
    before = glb_json(config['input'])
    for resource in (*before.get('buffers', []), *before.get('images', [])):
        if 'uri' in resource and not resource['uri'].startswith('data:'):
            raise ValueError('Use GLB autocontido; há dados referenciados por URI externa.')
    edge = config.get('textureMaxEdge')
    repair = config.get('repairTopology', False)
    if edge is not None and config.get('triangles') is None and config.get('rig') is None and not repair:
        texture_only(config, before, edge)
        return
    if repair:
        primitives = (primitive for mesh in before.get('meshes', []) for primitive in mesh['primitives'])
        if before.get('skins') or before.get('animations') or any(
                primitive.get('mode', 4) != 4 or primitive.get('targets') for primitive in primitives):
            raise ValueError('O reparo exige um GLB estático composto por primitivas TRIANGLES.')
    bpy.ops.wm.read_factory_settings(use_empty=True)
    # glTF splits vertices at UV seams. Restore connectivity where Blender can
    # do so without merging distinct normals; UVs stay per face corner.
    if bpy.ops.import_scene.gltf(filepath=config['input'], merge_vertices=config.get('triangles') is not None) != {'FINISHED'}:
        raise ValueError('Não foi possível importar o GLB.')
    scene = bpy.context.scene
    meshes = [obj for obj in scene.objects if obj.type == 'MESH']
    if not meshes:
        raise ValueError('O GLB não possui malhas.')
    if repair:
        repair_only(config, before, edge, meshes)
        return
    rig_spec, clip_spec = config.get('rig'), config.get('clips')
    if rig_spec is not None and (before.get('skins') or before.get('animations')):
        raise ValueError('Rig novo exige GLB sem skeleton ou animação preexistente.')
    geometry = optimize_meshes(meshes, config.get('triangles'), config['maxDrift'])
    rig_report, motion, retarget, batch = None, None, None, None
    if rig_spec is not None:
        armature, rig_report = make_rig(meshes, rig_spec)
        if clip_spec is not None:
            if config.get('sourceRig') is not None:
                clip_spec, retarget = retarget_clips(clip_spec, config['sourceRig'], armature, config['jointMap'])
            motion = animate_rig(armature, clip_spec)
        if config.get('batchRig'):
            meshes, batch = batch_skinned_meshes(meshes, armature)
    export_options = {}
    if clip_spec is not None:
        export_options.update(export_animations=True, export_animation_mode='ACTIONS', export_force_sampling=False,
                              export_merge_animation='NONE', export_anim_single_armature=False,
                              export_frame_range=False, export_optimize_animation_size=False)
    if bpy.ops.export_scene.gltf(filepath=config['output'], export_format='GLB', export_yup=True,
                                 export_def_bones=False, export_all_influences=False, **export_options) != {'FINISHED'}:
        raise ValueError('Não foi possível exportar o GLB.')
    doc = glb_json(config['output'])
    if rig_spec is not None:
        make_skinned_meshes_scene_roots(config['output'], doc)
    textures = None
    if edge is not None:
        textures = optimize_textures(config['output'], edge)
        doc = glb_json(config['output'])
    exported = inspect_export(doc, before, geometry, rig_spec, clip_spec, batch)
    write_report(config, exported, geometry, rig_report, motion, retarget, batch, textures)


try:
    config_path, = sys.argv[sys.argv.index('--') + 1:]
    with open(config_path, encoding='utf-8') as file:
        run(json.load(file))
except Exception as error:
    print(f'FORGE_3D_ERROR: {error}', flush=True)
    raise
