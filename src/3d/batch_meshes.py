"""Concatenate Forge's static mesh nodes without changing their shared skin."""

from collections import defaultdict

import bpy
import numpy as np  # Bundled with Blender.


# Topology, material slots and resolved normals are copied separately. The
# other built-ins below may be absent on meshes where every flag is false.
_STRUCTURAL = {"position", ".edge_verts", ".corner_vert", ".corner_edge", "material_index", "custom_normal"}
_FLAGS = {"sharp_edge", "sharp_face", "uv_seam"}
_ATTRIBUTE_FORMATS = {
    "BOOLEAN": ("value", np.bool_, 1),
    "INT": ("value", np.int32, 1),
    "INT8": ("value", np.int32, 1),
    "INT16_2D": ("value", np.int32, 2),
    "INT32_2D": ("value", np.int32, 2),
    "FLOAT": ("value", np.float32, 1),
    "FLOAT2": ("vector", np.float32, 2),
    "FLOAT_VECTOR": ("vector", np.float32, 3),
    "FLOAT4": ("vector", np.float32, 4),
    "QUATERNION": ("value", np.float32, 4),
    "FLOAT4X4": ("value", np.float32, 16),
    "FLOAT_COLOR": ("color", np.float32, 4),
    "BYTE_COLOR": ("color_srgb", np.float32, 4),
}


def _read(collection, key, dtype, width=1):
    values = np.empty((len(collection), width), dtype=dtype)
    collection.foreach_get(key, values.ravel())
    return values if width > 1 else values[:, 0]


def _layout(mesh):
    uv = mesh.uv_layers
    colors = mesh.color_attributes
    return (tuple(uv.keys()), uv.active_render_index,
            tuple(colors.keys()), colors.render_color_index)


def _attributes(mesh):
    return {attr.name: (attr.domain, attr.data_type) for attr in mesh.attributes
            if attr.name not in _STRUCTURAL}


def _optional(name, kind):
    return kind == 'BOOLEAN' and (name in _FLAGS or name.startswith('.'))


def _unsafe(obj, detail):
    raise ValueError(f"mesh batching: {obj.name!r} {detail}")


def _check_source(obj, armature, collections, children):
    if obj.parent != armature or obj.parent_type != 'OBJECT':
        _unsafe(obj, "is not a direct child of the shared armature")
    if obj.animation_data or obj.data.animation_data or obj.data.shape_keys or obj.constraints or obj in children:
        _unsafe(obj, "has independent animation, morphs, constraints, or child nodes")
    if obj.mode != 'OBJECT' or set(obj.users_collection) != collections:
        _unsafe(obj, "has a different collection or is not in Object Mode")
    if obj.hide_viewport or obj.hide_render or obj.hide_get():
        _unsafe(obj, "has independent visibility settings")
    if (getattr(obj.data, 'gltf2_variant_mesh_data', ()) or
            getattr(obj.data, 'gltf2_variant_default_materials', ())):
        _unsafe(obj, "has per-primitive glTF material variants")
    if len(obj.modifiers) != 1 or obj.modifiers[0].type != 'ARMATURE':
        _unsafe(obj, "does not have exactly one shared Armature modifier")
    skin = obj.modifiers[0]
    if (skin.object != armature or not skin.use_vertex_groups or skin.use_bone_envelopes or
            skin.use_deform_preserve_volume or skin.use_multi_modifier or skin.vertex_group or
            not skin.show_viewport or not skin.show_render):
        _unsafe(obj, "has different skin deformation settings")


def _new_attribute(mesh, name, domain, kind):
    attr = mesh.attributes.get(name)
    if attr is None:
        attr = mesh.attributes.new(name, kind, domain)
    if attr.name != name or attr.domain != domain or attr.data_type != kind:
        _unsafe(mesh, f"cannot represent attribute {name!r} ({domain}/{kind})")
    return attr


def _copy_attributes(destination, sources, schema, slices):
    for name, (domain, kind) in schema.items():
        attr = _new_attribute(destination, name, domain, kind)
        if kind == 'STRING':
            for source, part in zip(sources, slices[domain]):
                for index, item in enumerate(source.attributes[name].data, part.start):
                    attr.data[index].value = item.value
            continue
        key, dtype, width = _ATTRIBUTE_FORMATS[kind]
        values = np.empty((len(attr.data), width), dtype=dtype)
        for source, part in zip(sources, slices[domain]):
            src = source.attributes.get(name)
            if src is None:
                values[part] = False
            else:
                src.data.foreach_get(key, values[part].ravel())
        attr.data.foreach_set(key, values.ravel())


def _gather(meshes, armature, material_slots, output, slices):
    sources = [obj.data for obj in meshes]
    positions = np.empty((len(output.vertices), 3), dtype=np.float32)
    normals = np.empty((len(output.loops), 3), dtype=np.float32)
    edges = np.empty((len(output.edges), 2), dtype=np.int32)
    loop_verts = np.empty(len(output.loops), dtype=np.int32)
    loop_edges = np.empty(len(output.loops), dtype=np.int32)
    loop_starts = np.empty(len(output.polygons), dtype=np.int32)
    materials = np.empty(len(output.polygons), dtype=np.int32)
    try:
        armature_inverse = armature.matrix_world.inverted()
    except ValueError as error:
        raise ValueError("mesh batching: the shared armature has a singular transform") from error
    identity = np.eye(4)

    for obj, src, slot_map, vertex, edge, corner, face in zip(
            meshes, sources, material_slots, slices['POINT'], slices['EDGE'], slices['CORNER'], slices['FACE']):
        transform = np.asarray(armature_inverse @ obj.matrix_world, dtype=np.float64)
        if np.array_equal(transform, identity):
            src.vertices.foreach_get('co', positions[vertex].ravel())
            src.corner_normals.foreach_get('vector', normals[corner].ravel())
        else:
            if not np.isfinite(transform).all():
                _unsafe(obj, "has a non-finite transform")
            try:
                normal_matrix = np.linalg.inv(transform[:3, :3]).T
            except np.linalg.LinAlgError:
                _unsafe(obj, "has a singular transform")
            if not np.isfinite(normal_matrix).all():
                _unsafe(obj, "has a non-finite normal transform")
            positions[vertex] = (_read(src.vertices, 'co', np.float32, 3) @ transform[:3, :3].T + transform[:3, 3])
            direction = _read(src.corner_normals, 'vector', np.float32, 3) @ normal_matrix.T
            lengths = np.linalg.norm(direction, axis=1, keepdims=True)
            np.divide(direction, lengths, out=direction, where=lengths != 0)
            normals[corner] = direction
        src.edges.foreach_get('vertices', edges[edge].ravel())
        edges[edge] += vertex.start
        src.loops.foreach_get('vertex_index', loop_verts[corner])
        loop_verts[corner] += vertex.start
        src.loops.foreach_get('edge_index', loop_edges[corner])
        loop_edges[corner] += edge.start
        src.polygons.foreach_get('loop_start', loop_starts[face])
        loop_starts[face] += corner.start
        materials[face] = slot_map[_read(src.polygons, 'material_index', np.int32)]

    output.vertices.foreach_set('co', positions.ravel())
    output.edges.foreach_set('vertices', edges.ravel())
    output.loops.foreach_set('vertex_index', loop_verts)
    output.loops.foreach_set('edge_index', loop_edges)
    output.polygons.foreach_set('loop_start', loop_starts)
    output.polygons.foreach_set('material_index', materials)
    # Setting split normals with normals_split_custom_set quantizes to short2
    # and may alter sharp-edge flags. Blender's float corner normals avoid both.
    _new_attribute(output, 'custom_normal', 'CORNER', 'FLOAT_VECTOR').data.foreach_set('vector', normals.ravel())


def _copy_weights(output, meshes, parts):
    groups = {}
    rigid = defaultdict(list)
    for obj, part in zip(meshes, parts):
        remap = []
        for source in obj.vertex_groups:
            group = groups.get(source.name)
            if group is None:
                group = groups[source.name] = output.vertex_groups.new(name=source.name)
            remap.append(group)
        for index, vertex in enumerate(obj.data.vertices, part.start):
            for assignment in vertex.groups:
                group = remap[assignment.group]
                if assignment.weight == 1.0:
                    rigid[group].append(index)
                else:
                    group.add((index,), assignment.weight, 'REPLACE')
    for group, indices in rigid.items():
        group.add(indices, 1.0, 'REPLACE')


def batch_skinned_meshes(meshes, armature):
    """Return the batched meshes and estimates for default triangle glTF export.

    This runs on original mesh datablocks, not a mesh evaluated in an animated
    pose. Only independently static nodes bound by Forge to the same armature
    may be replaced. Fail before unlinking originals if batching is unsafe.
    """
    meshes = list(meshes)
    if not meshes or len(set(meshes)) != len(meshes) or armature.type != 'ARMATURE':
        raise ValueError("mesh batching: expected distinct mesh objects and their shared armature")
    material_ids = {}
    slots = []
    input_surfaces = 0
    for obj in meshes:
        if obj.type != 'MESH' or not obj.data.polygons:
            _unsafe(obj, "is not a mesh with faces")
        used = np.unique(_read(obj.data.polygons, 'material_index', np.int32))
        remap = np.empty(max(1, len(obj.material_slots)), dtype=np.int32)
        for index in used:
            if index < 0 or index >= len(remap):
                _unsafe(obj, f"uses nonexistent material slot {index}")
            material = obj.material_slots[int(index)].material if obj.material_slots else None
            remap[index] = material_ids.setdefault(material, len(material_ids))
        input_surfaces += len(used)
        slots.append(remap)

    report = {"inputInstances": len(meshes), "outputInstances": 1,
              "inputSurfaces": input_surfaces, "outputSurfaces": len(material_ids),
              "usedMaterials": len(material_ids) - (None in material_ids)}
    if len(meshes) == 1 and input_surfaces == len(material_ids):
        return meshes, report

    collections = set(meshes[0].users_collection)
    parents = {obj.parent for obj in bpy.data.objects if obj.parent}
    layout = _layout(meshes[0].data)
    schema = {}
    required = None
    for obj in meshes:
        _check_source(obj, armature, collections, parents)
        mesh = obj.data
        if len(mesh.loops) != 3 * len(mesh.polygons):
            _unsafe(obj, "has non-triangular faces, whose tessellation could change")
        attrs = _attributes(mesh)
        current = {name: spec for name, spec in attrs.items() if not _optional(name, spec[1])}
        if required is None:
            required = current
        elif current != required:
            different = sorted(name for name in current.keys() | required.keys()
                               if current.get(name) != required.get(name))
            _unsafe(obj, f"has incompatible attributes: {', '.join(different)}")
        if _layout(mesh) != layout:
            _unsafe(obj, "has different UV or vertex-color layer order or render selection")
        for name, spec in attrs.items():
            if spec[1] not in _ATTRIBUTE_FORMATS and spec[1] != 'STRING':
                _unsafe(obj, f"has unsupported attribute {name!r} ({spec[1]})")
            if schema.setdefault(name, spec) != spec:
                _unsafe(obj, f"has an incompatible attribute {name!r}")
    for material in material_ids:
        if material is not None and (getattr(material, 'surface_render_method', None) == 'BLENDED' or
                                     getattr(material, 'blend_method', None) == 'BLEND'):
            _unsafe(material, "uses alpha blending, which depends on per-instance draw sorting")

    bpy.context.view_layer.update()
    name = f'{armature.name} Mesh'
    data = bpy.data.meshes.new(name)
    output = None
    try:
        slices = {}
        for domain, collection in (('POINT', 'vertices'), ('EDGE', 'edges'),
                                   ('CORNER', 'loops'), ('FACE', 'polygons')):
            parts = slices[domain] = []
            end = 0
            for obj in meshes:
                start = end
                end += len(getattr(obj.data, collection))
                parts.append(slice(start, end))
            getattr(data, collection).add(end)
        for material in material_ids:
            data.materials.append(material)
        _gather(meshes, armature, slots, data, slices)
        _copy_attributes(data, [obj.data for obj in meshes], schema, slices)
        if layout[0]:
            data.uv_layers.active_index = meshes[0].data.uv_layers.active_index
            data.uv_layers[layout[1]].active_render = True
        if layout[2]:
            data.color_attributes.active_color_index = meshes[0].data.color_attributes.active_color_index
            data.color_attributes.render_color_index = layout[3]
        data.update(calc_edges_loose=True)
        if not data.has_custom_normals:
            _unsafe(data, "requires a Blender version with float corner-normal support")
        output = bpy.data.objects.new(name, data)
        output.parent = armature
        modifier = output.modifiers.new(name='Skin', type='ARMATURE')
        modifier.object = armature
        modifier.use_vertex_groups = True
        modifier.use_bone_envelopes = False
        _copy_weights(output, meshes, slices['POINT'])
        for collection in meshes[0].users_collection:
            collection.objects.link(output)
    except Exception:
        if output is not None:
            bpy.data.objects.remove(output, do_unlink=True)
        bpy.data.meshes.remove(data)
        raise
    bpy.data.batch_remove(ids=meshes)
    return [output], report
