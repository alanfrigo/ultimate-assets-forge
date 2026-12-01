"""Build and bind an authored glTF-space skeleton in Blender."""

import math
import re
from collections import defaultdict

import bpy
from mathutils import Matrix, Vector
import numpy as np  # Bundled with Blender.


_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_.-]{0,47}")
_MAX_JOINTS = 128
_MAX_METERS = 1000
_MIN_METERS = 0.0001
_BATCH_VERTICES = 4096
_MAX_INFLUENCES = 4


def _object(value, required, optional, path):
    if not isinstance(value, dict):
        raise ValueError(f"{path}: expected an object")
    missing = required - value.keys()
    if missing:
        raise ValueError(f"{path}: missing {', '.join(sorted(missing))}")
    unknown = value.keys() - required - optional
    if unknown:
        raise ValueError(f"{path}: unknown fields {', '.join(sorted(unknown))}")


def _name(value, path):
    if not isinstance(value, str) or not _NAME.fullmatch(value):
        raise ValueError(f"{path}: expected 1–48 ASCII characters, beginning with a letter and using only letters, digits, '.', '-' or '_'")
    return value


def _number(value, minimum, maximum, path):
    if type(value) not in (int, float) or not minimum <= value <= maximum:
        raise ValueError(f"{path}: expected a number between {minimum} and {maximum} meters")
    return float(value)


def _point(value, path):
    if not isinstance(value, list) or len(value) != 3:
        raise ValueError(f"{path}: expected three glTF XYZ coordinates in meters")
    return [_number(axis, -_MAX_METERS, _MAX_METERS, f"{path}[{i}]") for i, axis in enumerate(value)]


def _parse(specification):
    _object(specification, {"name", "joints"}, set(), "rig")
    name = _name(specification["name"], "rig.name")
    entries = specification["joints"]
    if not isinstance(entries, list) or not 1 <= len(entries) <= _MAX_JOINTS:
        raise ValueError(f"rig.joints: expected 1–{_MAX_JOINTS} joints")
    by_name = {}
    for i, entry in enumerate(entries):
        path = f"rig.joints[{i}]"
        _object(entry, {"name", "head", "tail"}, {"parent", "deform", "radius"}, path)
        joint = _name(entry["name"], f"{path}.name")
        if joint in by_name:
            raise ValueError(f"{path}.name: duplicate joint {joint!r}")
        parent = _name(entry["parent"], f"{path}.parent") if "parent" in entry else None
        head = _point(entry["head"], f"{path}.head")
        tail = _point(entry["tail"], f"{path}.tail")
        length = math.dist(head, tail)
        if length < _MIN_METERS:
            raise ValueError(f"{path}: bone length must be at least {_MIN_METERS} meters")
        deform = entry.get("deform", True)
        if type(deform) is not bool:
            raise ValueError(f"{path}.deform: expected a boolean")
        radius = (_number(entry["radius"], _MIN_METERS, _MAX_METERS, f"{path}.radius")
                  if "radius" in entry else min(_MAX_METERS, max(_MIN_METERS, length * 0.55)))
        by_name[joint] = {"name": joint, "head": head, "tail": tail, "parent": parent,
                          "deform": deform, "radius": radius}

    ordered = []
    visiting, done = set(), set()

    def visit(joint):
        if joint in done:
            return
        if joint in visiting:
            raise ValueError(f"rig.joints: parent cycle involving {joint!r}")
        visiting.add(joint)
        entry = by_name[joint]
        parent = entry["parent"]
        if parent is not None:
            if parent not in by_name:
                raise ValueError(f"rig.joints: {joint!r} refers to unknown parent {parent!r}")
            visit(parent)
        visiting.remove(joint)
        done.add(joint)
        ordered.append(entry)

    for joint in by_name:
        visit(joint)
    roots = [entry["name"] for entry in ordered if entry["parent"] is None]
    if len(roots) != 1:
        raise ValueError(f"rig.joints: expected one root, found {len(roots)}")
    if not any(entry["deform"] for entry in ordered):
        raise ValueError("rig.joints: at least one joint must deform the mesh")
    return name, roots[0], ordered


def _blender_point(point):
    x, y, z = point
    return x, -z, y


def _create_armature(name, joints):
    armature = bpy.data.objects.new(name, bpy.data.armatures.new(name))
    bpy.context.scene.collection.objects.link(armature)
    for obj in bpy.context.selected_objects:
        obj.select_set(False)
    armature.select_set(True)
    bpy.context.view_layer.objects.active = armature
    bpy.ops.object.mode_set(mode="EDIT")
    try:
        edit_bones = armature.data.edit_bones
        for joint in joints:
            bone = edit_bones.new(joint["name"])
            bone.head = _blender_point(joint["head"])
            bone.tail = _blender_point(joint["tail"])
            if joint["parent"] is not None:
                bone.parent = edit_bones[joint["parent"]]
            # A child may translate even when its head touches the parent's tail.
            bone.use_connect = False
            bone.use_deform = joint["deform"]
            axis = (bone.tail - bone.head).normalized()
            # Keep local X as close to world +X as the bone direction permits.
            z_axis = Vector((1, 0, 0)).cross(axis)
            if z_axis.length_squared < 1e-6:
                z_axis = Vector((0, 0, 1)).cross(axis)
            bone.align_roll(z_axis)
    finally:
        bpy.ops.object.mode_set(mode="OBJECT")
    return armature


def _capsule(joint):
    head = np.array(_blender_point(joint["head"]))
    segment = np.array(_blender_point(joint["tail"])) - head
    length = np.linalg.norm(segment)
    return head, segment / length, length, 1.0 / joint["radius"] ** 2


def _weights(points, capsules):
    """Evaluate compact capsule envelopes in batches; ties use sorted names."""
    count = len(points)
    scores = np.empty((count, len(capsules)))
    nearest = np.empty(count, dtype=np.intp)
    nearest_squared = np.full(count, np.inf)
    for index, (head, direction, length, inverse_radius_squared) in enumerate(capsules):
        delta = points - head
        along = np.einsum("ij,j->i", delta, direction)
        np.clip(along, 0, length, out=along)
        delta -= along[:, None] * direction
        distance_squared = np.einsum("ij,ij->i", delta, delta)
        nearer = distance_squared < nearest_squared
        nearest[nearer] = index
        np.minimum(nearest_squared, distance_squared, out=nearest_squared)
        score = scores[:, index]
        np.maximum(1 - distance_squared * inverse_radius_squared, 0, out=score)
        np.square(score, out=score)

    rows = np.arange(count)
    limit = min(_MAX_INFLUENCES, len(capsules))
    selected = np.empty((limit, count), dtype=np.intp)
    weights = np.empty((limit, count))
    for slot in range(limit):
        indices = scores.argmax(axis=1)
        selected[slot] = indices
        weights[slot] = scores[rows, indices]
        scores[rows, indices] = 0

    # Bind uncovered vertices to the nearest deform segment, not a synthetic root.
    uncovered = weights[0] == 0
    fallback_count = int(np.count_nonzero(uncovered))
    fallback_distance = math.sqrt(nearest_squared[uncovered].max()) if fallback_count else 0.0
    selected[0, uncovered] = nearest[uncovered]
    weights[0, uncovered] = 1
    weights /= weights.sum(axis=0)
    return selected, weights, fallback_count, fallback_distance


def _bind_weights(mesh, matrix_world, names, capsules):
    # Vertex-group names live on Object but their weights live on Mesh data.
    if mesh.data.users > 1:
        mesh.data = mesh.data.copy()
    vertices = mesh.data.vertices
    local = np.empty((len(vertices), 3), dtype=np.float32)
    vertices.foreach_get("co", local.ravel())
    world = np.array(matrix_world, dtype=np.float64)
    groups = {}
    blended_count = fallback_count = max_influences = 0
    max_fallback_distance = 0.0

    def group(index):
        if index not in groups:
            groups[index] = mesh.vertex_groups.new(name=names[index])
        return groups[index]

    for start in range(0, len(vertices), _BATCH_VERTICES):
        points = np.einsum("ij,kj->ik", local[start:start + _BATCH_VERTICES], world[:3, :3]) + world[:3, 3]
        if not np.isfinite(points).all():
            raise ValueError(f"rig: mesh {mesh.name!r} has non-finite world coordinates")
        selected, weights, fallback, distance = _weights(points, capsules)
        counts = np.count_nonzero(weights, axis=0)
        max_influences = max(max_influences, int(counts.max()))
        fallback_count += fallback
        max_fallback_distance = max(max_fallback_distance, distance)

        # Batch calls for rigid regions, where all weights on a group are identical.
        rigid = defaultdict(list)
        singles = counts == 1
        for offset, index in zip(np.flatnonzero(singles).tolist(), selected[0, singles].tolist()):
            rigid[index].append(start + offset)
        for index, indices in rigid.items():
            group(index).add(indices, 1.0, "REPLACE")
        blended = np.flatnonzero(~singles)
        blended_count += len(blended)
        for offset, indices, values in zip(blended.tolist(), selected[:, blended].T.tolist(), weights[:, blended].T.tolist()):
            for index, weight in zip(indices, values):
                if weight == 0:
                    break
                group(index).add([start + offset], weight, "REPLACE")

    return {"name": mesh.name, "vertexCount": len(vertices), "weightedVertices": len(vertices),
            "blendedVertices": blended_count, "nearestFallbackVertices": fallback_count,
            "maxFallbackDistanceMeters": max_fallback_distance, "maxInfluences": max_influences}, groups.keys()


def make_rig(meshes, specification):
    """Return the new Blender armature and a JSON-serializable binding report."""
    name, root, joints = _parse(specification)
    if bpy.data.objects.get(name) is not None:
        raise ValueError(f"rig.name: {name!r} is already an object name in the scene")
    joint_names = {joint["name"] for joint in joints}
    deform_joints = sorted((joint for joint in joints if joint["deform"]), key=lambda joint: joint["name"])
    names = [joint["name"] for joint in deform_joints]
    capsules = [_capsule(joint) for joint in deform_joints]

    bpy.context.view_layer.update()
    bindings = []
    for mesh in meshes:
        if mesh.type != "MESH" or not mesh.data.vertices:
            raise ValueError(f"rig: {mesh.name!r} is not a mesh with vertices")
        if any(modifier.type == "ARMATURE" for modifier in mesh.modifiers):
            raise ValueError(f"rig: mesh {mesh.name!r} is already skinned")
        conflicts = joint_names.intersection(group.name for group in mesh.vertex_groups)
        if conflicts:
            raise ValueError(f"rig: mesh {mesh.name!r} already has joint groups {', '.join(sorted(conflicts))}")
        world = mesh.matrix_world.copy()
        # Snapshot every parent contribution before moving any mesh: another mesh
        # may be its ancestor. A full matrix preserves inherited nonuniform scale
        # and shear without decomposing the previous world transform.
        if mesh.parent is None:
            parent_inverse = Matrix.Identity(4)
        elif mesh.parent_type == "OBJECT":
            parent_inverse = mesh.parent.matrix_world @ mesh.matrix_parent_inverse
        else:
            try:
                parent_inverse = world @ mesh.matrix_basis.inverted()
            except ValueError as error:
                raise ValueError(f"rig: mesh {mesh.name!r} has a singular local transform") from error
        bindings.append((mesh, world, parent_inverse))
    if not bindings:
        raise ValueError("rig: no meshes to bind")

    armature = _create_armature(name, joints)
    mesh_reports = []
    used = set()
    for mesh, world, parent_inverse in bindings:
        report, indices = _bind_weights(mesh, world, names, capsules)
        mesh_reports.append(report)
        used.update(indices)
        mesh.parent = armature  # Armature object remains at world identity.
        mesh.parent_type = "OBJECT"
        mesh.matrix_parent_inverse = parent_inverse
        modifier = mesh.modifiers.new(name="Skin", type="ARMATURE")
        modifier.object = armature
        modifier.use_vertex_groups = True
        modifier.use_bone_envelopes = False
    bpy.context.view_layer.update()

    report = {"name": name, "root": root, "joints": joints, "meshCount": len(mesh_reports),
              "meshes": mesh_reports, "unusedDeformJoints": [joint for i, joint in enumerate(names) if i not in used],
              "maxFallbackDistanceMeters": max(entry["maxFallbackDistanceMeters"] for entry in mesh_reports),
              "maxInfluences": max(entry["maxInfluences"] for entry in mesh_reports)}
    for key in ("vertexCount", "weightedVertices", "blendedVertices", "nearestFallbackVertices"):
        report[key] = sum(entry[key] for entry in mesh_reports)
    return armature, report
