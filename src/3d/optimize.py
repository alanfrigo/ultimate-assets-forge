"""Budget GLB mesh triangles without changing object transforms or hierarchy."""

from array import array
from contextlib import ExitStack
from math import dist, isfinite

import bpy


def _triangle_count(mesh):
    mesh.calc_loop_triangles()
    return len(mesh.loop_triangles)


def _union(bounds):
    result = None
    for box in bounds:
        if box is None:
            continue
        if result is None:
            result = box
        else:
            result = (tuple(map(min, zip(result[0], box[0]))),
                      tuple(map(max, zip(result[1], box[1]))))
    return result


def _world_bounds(mesh, matrices):
    if not mesh.vertices:
        return None
    coordinates = array('f', [0]) * (3 * len(mesh.vertices))
    mesh.vertices.foreach_get('co', coordinates)
    axes = tuple(memoryview(coordinates)[i::3] for i in range(3))
    extents = {}

    def box(matrix):
        minimum, maximum = [], []
        for row in range(3):
            a, b, c, offset = matrix[row]
            nonzero = [(i, factor) for i, factor in enumerate((a, b, c)) if factor]
            if len(nonzero) == 1:
                i, factor = nonzero[0]
                if i not in extents:
                    extents[i] = min(axes[i]), max(axes[i])
                low, high = (value * factor + offset for value in extents[i])
                low, high = min(low, high), max(low, high)
            elif nonzero:
                values = (a * x + b * y + c * z for x, y, z in zip(*axes))
                low = high = next(values)
                for value in values:
                    if value < low:
                        low = value
                    if value > high:
                        high = value
                low, high = low + offset, high + offset
            else:
                low = high = offset
            minimum.append(low)
            maximum.append(high)
        return tuple(minimum), tuple(maximum)

    return _union(box(matrix) for matrix in matrices)


def _bounds_drift(before, after):
    if before is None:
        return 0.0
    return max(dist(before[0], after[0]), dist(before[1], after[1]))


def _polygon_data(mesh, property_name):
    values = array('i', [0]) * len(mesh.polygons)
    mesh.polygons.foreach_get(property_name, values)
    return values


def _regions(mesh):
    """Identify each (edge-connected face island, material slot)."""
    sizes = _polygon_data(mesh, 'loop_total')
    slots = _polygon_data(mesh, 'material_index')
    edges = array('i', [0]) * len(mesh.loops)
    mesh.loops.foreach_get('edge_index', edges)
    faces = array('i', [-1]) * len(mesh.edges)
    parents = array('i', range(len(sizes)))

    def root(face):
        while parents[face] != face:
            parents[face] = parents[parents[face]]
            face = parents[face]
        return face

    corner = 0
    for face, size in enumerate(sizes):
        for index in range(corner, corner + size):
            edge = edges[index]
            neighbor = faces[edge]
            if neighbor == -1:
                faces[edge] = face
            else:
                parents[root(face)] = root(neighbor)
        corner += size

    ids, indices, counts, island_sizes, keys = array('i'), {}, [], {}, []
    for face, (size, slot) in enumerate(zip(sizes, slots)):
        island = root(face)
        key = island, slot
        index = indices.get(key)
        if index is None:
            index = indices[key] = len(counts)
            keys.append(key)
            counts.append(0)
        ids.append(index)
        counts[index] += size - 2
        island_sizes[island] = island_sizes.get(island, 0) + size - 2
    # Don't consume tiny disconnected details while decimating a larger mesh.
    minimums = tuple((slot, count if island_sizes[island] <= 3 else 1)
                     for (island, slot), count in zip(keys, counts))
    return ids, minimums


def _remove_attribute(mesh, name, active_index):
    mesh.attributes.remove(mesh.attributes[name])
    mesh.attributes.active_index = active_index


def _remove_unused(mesh):
    if mesh.users == 0:
        bpy.data.meshes.remove(mesh)


class _Group:
    def __init__(self, source):
        self.source = source
        self.objects = []
        self.before = self.after = self.goal = _triangle_count(source)
        self.minimum = min(self.before, 1) if len(source.polygons) > 3 else self.before
        self.modifier = self.marker = None
        self.active_attribute = source.attributes.active_index
        self.uv_layers = tuple(layer.name for layer in source.uv_layers)
        self.active_uvs = {flag: next((layer.name for layer in source.uv_layers if getattr(layer, flag)), None)
                           for flag in ('active', 'active_render', 'active_clone')}
        self.materials = tuple(source.materials)
        self.custom_normals = source.has_custom_normals

    def measure(self, depsgraph):
        evaluated = [obj.evaluated_get(depsgraph) for obj in self.objects]
        self.matrices = tuple(obj.matrix_world.copy() for obj in evaluated)
        if self.source.shape_keys or any(obj.modifiers for obj in self.objects):
            self.counts = [_triangle_count(obj.data) for obj in evaluated]
            self.bounds = _union(_world_bounds(obj.data, (matrix,)) for obj, matrix in zip(evaluated, self.matrices))
        else:
            self.counts = [self.before] * len(self.objects)
            self.bounds = _world_bounds(self.source, self.matrices)

    def start(self, probes):
        ids, self.minimums = _regions(self.source)
        self.minimum = sum(count for _, count in self.minimums)
        if self.minimum >= self.before:
            return
        if len(self.minimums) > 1:
            attribute = self.source.attributes.new('forge_collapse_region', 'INT', 'FACE')
            self.marker = attribute.name
            probes.callback(_remove_attribute, self.source, self.marker, self.active_attribute)
            attribute.data.foreach_set('value', ids)
        obj = self.objects[0]
        self.modifier = obj.modifiers.new('Forge Collapse', 'DECIMATE')
        probes.callback(obj.modifiers.remove, self.modifier)
        self.modifier.decimate_type = 'COLLAPSE'
        # Blender tessellates internally for collapse. Keep that tessellation
        # only when the input actually has non-triangular polygons.
        self.modifier.use_collapse_triangulate = len(self.source.polygons) != self.before

    def retains_regions(self, mesh, triangles):
        slots = _polygon_data(mesh, 'material_index')
        if self.marker is None:
            slot, minimum = self.minimums[0]
            return triangles >= minimum and all(index == slot for index in slots)
        attribute = mesh.attributes.get(self.marker)
        if attribute is None:
            raise ValueError(f'{self.source.name}: Blender discarded the face-island verification attribute')
        sizes = _polygon_data(mesh, 'loop_total')
        ids = array('i', [0]) * len(sizes)
        attribute.data.foreach_get('value', ids)
        counts = [0] * len(self.minimums)
        for index, slot, size in zip(ids, slots, sizes):
            if not 0 <= index < len(counts) or slot != self.minimums[index][0]:
                return False
            counts[index] += size - 2
        return all(count >= minimum for count, (_, minimum) in zip(counts, self.minimums))

    def set_goal(self, goal):
        # Collapse floors ratio * input triangles; stay away from float rounding at integers.
        self.modifier.ratio = 1.0 if goal == self.before else (goal + 0.5) / self.before

    def fit(self, goal, others, scene_bounds, max_drift, probes):
        if self.modifier is None:
            self.start(probes)
        goal = max(goal, self.minimum)
        if goal >= self.goal:
            return 0
        reduced_from = self.after
        high = self.goal
        low = None
        while goal < high:
            self.set_goal(goal)
            depsgraph = bpy.context.evaluated_depsgraph_get()
            mesh = self.objects[0].evaluated_get(depsgraph).data
            triangles = _triangle_count(mesh)
            if triangles >= reduced_from:
                if low is None:
                    break
                high = goal
            else:
                valid = False
                if self.retains_regions(mesh, triangles):
                    bounds = _world_bounds(mesh, self.matrices)
                    valid = _bounds_drift(scene_bounds, _union((others, bounds))) <= max_drift
                if valid:
                    self.goal, self.after, self.bounds = goal, triangles, bounds
                    if low is None:
                        break
                    high = goal
                else:
                    low = goal
            goal = (low + high) // 2
            if goal == low:
                break
        self.set_goal(self.goal)
        return (reduced_from - self.after) * len(self.objects)

    def finish(self, outputs):
        depsgraph = bpy.context.evaluated_depsgraph_get()
        obj = self.objects[0].evaluated_get(depsgraph)
        mesh = bpy.data.meshes.new_from_object(obj, preserve_all_data_layers=True, depsgraph=depsgraph)
        outputs.callback(_remove_unused, mesh)
        triangles = _triangle_count(mesh)
        if triangles != self.after or not self.retains_regions(mesh, triangles):
            raise ValueError(f'{self.source.name}: baking collapse changed triangles or material regions')
        if self.marker is not None:
            _remove_attribute(mesh, self.marker, self.active_attribute)
        if tuple(layer.name for layer in mesh.uv_layers) != self.uv_layers:
            raise ValueError(f'{self.source.name}: baking collapse did not retain all UV layers in order')
        for flag, name in self.active_uvs.items():
            if name is not None:
                setattr(mesh.uv_layers[name], flag, True)
        if len(mesh.materials) != len(self.materials):
            raise ValueError(f'{self.source.name}: baking collapse changed the number of material slots')
        for index, material in enumerate(self.materials):
            if mesh.materials[index] != material:
                mesh.materials[index] = material
        self.bounds = _world_bounds(mesh, self.matrices)
        return mesh

    def install(self, mesh):
        for obj in self.objects:
            slots = [(slot.link, slot.material) for slot in obj.material_slots]
            active_index = obj.active_material_index
            obj.data = mesh
            for slot, (link, material) in zip(obj.material_slots, slots):
                if slot.link != link:
                    slot.link = link
                if slot.material != material:
                    slot.material = material
            if obj.active_material_index != active_index:
                obj.active_material_index = active_index
        if self.source.users == 0:
            name = self.source.name
            bpy.data.meshes.remove(self.source)
            mesh.name = name

    def evidence(self, mesh):
        return {
            'mesh': self.source.name,
            'before': self.before,
            'after': self.after,
            'instances': [{'object': obj.name, 'before': count, 'after': self.after if mesh != self.source else count,
                           'activeMaterial': obj.active_material.name if obj.active_material else None,
                           'materials': [slot.material.name if slot.material else None for slot in obj.material_slots]}
                          for obj, count in zip(self.objects, self.counts)],
            'materials': [material.name if material else None for material in self.materials],
            'materialSlotsRetained': True,
            'uvLayers': list(self.uv_layers),
            'activeUV': self.active_uvs['active'],
            'renderUV': self.active_uvs['active_render'],
            'uvLayersRetained': True,
            'customNormalsBefore': self.custom_normals,
            'customNormalsAfter': mesh.has_custom_normals,
        }


def optimize_meshes(meshes, target_triangles, max_bounds_drift):
    """Use an instance-weighted triangle cap, keeping shared datablocks shared.

    Measure-only requests (including caps already satisfied) do not modify the scene.
    Bounds cover world-space vertices at the current frame; drift is the larger
    displacement of the two AABB corners divided by the original diagonal.
    """
    if target_triangles is not None and (type(target_triangles) is not int or target_triangles < 0):
        raise ValueError('target_triangles must be a non-negative integer or None')
    if not isfinite(max_bounds_drift) or max_bounds_drift < 0:
        raise ValueError('max_bounds_drift must be finite and non-negative')
    by_mesh = {}
    pre_skinned = False
    for obj in meshes:
        key = obj.data.as_pointer()
        if key not in by_mesh:
            by_mesh[key] = _Group(obj.data)
        by_mesh[key].objects.append(obj)
        pre_skinned |= obj.find_armature() is not None or any(mod.type == 'ARMATURE' for mod in obj.modifiers)
    groups = list(by_mesh.values())
    depsgraph = bpy.context.evaluated_depsgraph_get()
    for group in groups:
        group.measure(depsgraph)
    before = sum(sum(group.counts) for group in groups)
    scene_bounds = _union(group.bounds for group in groups)
    diagonal = dist(*scene_bounds) if scene_bounds is not None else 0.0
    if not isfinite(diagonal):
        raise ValueError('input mesh world bounds are not finite')
    max_drift = max_bounds_drift * diagonal
    total = before
    bounds_after, drift = scene_bounds, 0.0

    with ExitStack() as outputs:
        replacements = {}
        if target_triangles is not None and before > target_triangles:
            if pre_skinned:
                raise ValueError('cannot reduce a pre-skinned asset; use measure-only or optimize before skinning')
            for group in groups:
                if group.source.shape_keys or any(obj.modifiers for obj in group.objects):
                    raise ValueError(f'{group.source.name}: collapse requires a mesh without morph targets or modifiers')

            def fit(group, goal, probes):
                others = _union(other.bounds for other in groups if other is not group)
                return group.fit(goal, others, scene_bounds, max_drift, probes)

            candidates = sorted((g for g in groups if g.before > g.minimum),
                                key=lambda g: -(g.before - g.minimum) * len(g.objects))
            remaining = sum((g.before - g.minimum) * len(g.objects) for g in candidates)
            if target_triangles < before - remaining:
                raise ValueError(f'triangle cap {target_triangles} is below the preserved mesh floor '
                                 f'of {before - remaining} triangles')
            with ExitStack() as probes:
                # Distribute reduction by available triangle count; share the same
                # candidate across instances rather than duplicating their mesh.
                for group in candidates:
                    if total <= target_triangles:
                        break
                    room = group.before - group.minimum
                    desired = ((total - target_triangles) * room + remaining - 1) // remaining
                    remaining -= room * len(group.objects)
                    total -= fit(group, group.before - desired, probes)
                # A topology/bounds limit in one group may leave work for another.
                for group in candidates:
                    if total <= target_triangles:
                        break
                    copies = len(group.objects)
                    desired = (total - target_triangles + copies - 1) // copies
                    if group.after > group.minimum:
                        total -= fit(group, group.after - desired, probes)
                if total > target_triangles:
                    raise ValueError(f'triangle cap {target_triangles} cannot be met from {before} with collapse '
                                     f'while preserving objects, material regions, and a bounds drift limit of '
                                     f'{max_bounds_drift:.2%}; lowest verified total was {total}')
                for group in groups:
                    if group.after < group.before:
                        replacements[group] = group.finish(outputs)
                bounds_after = _union(group.bounds for group in groups)
                drift = _bounds_drift(scene_bounds, bounds_after)
                if drift > max_drift:
                    raise ValueError(f'baked world bounds drift {drift / diagonal if diagonal else drift:.2%} '
                                     f'exceeds the {max_bounds_drift:.2%} limit')
        evidence = [group.evidence(replacements.get(group, group.source)) for group in groups]
        for group, mesh in replacements.items():
            group.install(mesh)

    return {
        'before': before,
        'after': total,
        'targetTriangles': target_triangles,
        'uniqueBefore': sum(group.before for group in groups),
        'uniqueAfter': sum(group.after for group in groups),
        'meshCount': len(groups),
        'instanceCount': sum(len(group.objects) for group in groups),
        'boundsBefore': scene_bounds,
        'boundsAfter': bounds_after,
        'boundsDrift': drift,
        'normalizedBoundsDrift': drift / diagonal if diagonal else 0.0,
        'maxBoundsDrift': max_bounds_drift,
        'method': 'DECIMATE_COLLAPSE' if replacements else 'measure-only',
        'inputSkinning': 'measured-not-decimated' if pre_skinned else 'none',
        'meshes': evidence,
    }
