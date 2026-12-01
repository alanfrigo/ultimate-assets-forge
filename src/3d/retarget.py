"""Transfer Forge pose deltas between authored armature rest bases."""

import math
from copy import deepcopy

import bpy
from mathutils import Vector

import motion
import rig


def _validate_mapping(spec, source_joints, root, target_bones):
    rig._object(spec, {"joints", "scaleBone"}, set(), "jointMap")
    mapping = motion._object(spec["joints"], "jointMap.joints")
    scale_bone = rig._name(spec["scaleBone"], "jointMap.scaleBone")
    used_targets = set()
    for source, target in mapping.items():
        rig._name(source, "jointMap.joints source")
        rig._name(target, f"jointMap.joints.{source}")
        if source not in source_joints:
            raise ValueError(f"jointMap.joints: unknown source joint {source!r}")
        if target_bones.get(target) is None:
            raise ValueError(f"jointMap.joints: unknown target joint {target!r}")
        if target in used_targets:
            raise ValueError(f"jointMap.joints: target joint {target!r} is mapped more than once")
        used_targets.add(target)
    if root not in mapping:
        raise ValueError(f"jointMap.joints: source root {root!r} must be mapped")
    if scale_bone not in mapping or scale_bone == root:
        raise ValueError("jointMap.scaleBone: must be a mapped source joint other than the root")
    for source, target in mapping.items():
        source_parent = source_joints[source]["parent"]
        target_parent = target_bones[target].parent
        if source_parent is not None and source_parent not in mapping:
            raise ValueError(f"jointMap.joints: parent {source_parent!r} of {source!r} must be mapped")
        if (target_parent.name if target_parent is not None else None) != mapping.get(source_parent):
            raise ValueError(f"jointMap.joints: hierarchy mismatch for {source!r} → {target!r}; "
                             "the mapped root and direct parents must match")
    return mapping, scale_bone


def _rest_changes(source_joints, target_bones, mapping, scale_bone, root):
    # Use the same EditBone construction and roll as rig creation. A scratch
    # name need not match the source recipe, which may name an existing rig.
    context = bpy.context
    selected = context.selected_objects
    active = context.view_layer.objects.active
    name = "forge-retarget-source"
    suffix = 0
    while bpy.data.objects.get(name) is not None or bpy.data.armatures.get(name) is not None:
        suffix += 1
        name = f"forge-retarget-source-{suffix}"
    try:
        source_bones = rig._create_armature(name, source_joints).data.bones
        # glTF +Y up becomes Blender +Z. Use vertical separation, not the
        # length or orientation of either bone or the distance along an axis.
        source_height = source_bones[scale_bone].head_local.z - source_bones[root].head_local.z
        target_height = target_bones[mapping[scale_bone]].head_local.z - target_bones[mapping[root]].head_local.z
        if not all(math.isfinite(height) and height > 0 for height in (source_height, target_height)):
            raise ValueError("jointMap.scaleBone: source and target heights above their roots must be positive and finite")
        translation_scale = target_height / source_height
        if not math.isfinite(translation_scale) or translation_scale <= 0:
            raise ValueError("jointMap.scaleBone: translation scale must be positive and finite")

        changes = {}
        for source, target in mapping.items():
            source_basis = source_bones[source].matrix_local.to_quaternion()
            target_basis = target_bones[target].matrix_local.to_quaternion()
            # Express a source-local vector in armature space, then in the
            # target's local basis. Rotations need the inverse on the right.
            change = (target_basis.inverted() @ source_basis).normalized()
            changes[source] = change, change.inverted()
        return changes, translation_scale
    finally:
        scratch = bpy.data.objects.get(name)
        if scratch is not None:
            bpy.data.objects.remove(scratch, do_unlink=True)
        scratch_data = bpy.data.armatures.get(name)
        if scratch_data is not None:
            bpy.data.armatures.remove(scratch_data)
        for obj in selected:
            obj.select_set(True)
        context.view_layer.objects.active = active


def _mapped_joint(mapping, source, field):
    if not isinstance(source, str) or source not in mapping:
        raise ValueError(f"{field}: source joint {source!r} is not mapped")
    return mapping[source]


def retarget_clips(clips, source_spec, target_armature, mapping_spec):
    """Return a retargeted motion specification and its JSON-safe report."""
    if target_armature.type != "ARMATURE":
        raise ValueError("retarget requires a target armature object")
    _, root, source_joints = rig._parse(source_spec)
    target_bones = target_armature.data.bones
    source_by_name = {joint["name"]: joint for joint in source_joints}
    mapping, scale_bone = _validate_mapping(mapping_spec, source_by_name, root, target_bones)
    new_clips = deepcopy(motion._object(clips, "motion"))
    rows = motion._items(new_clips.get("clips"), "motion.clips")
    changes, translation_scale = _rest_changes(source_joints, target_bones, mapping, scale_bone, root)
    for index, clip in enumerate(rows):
        field = f"motion.clips[{index}]"
        motion._object(clip, field)
        if "rootMotion" in clip:
            row = f"{field}.rootMotion"
            root_motion = motion._object(clip["rootMotion"], row)
            if root_motion.get("joint") != root or source_by_name[root]["deform"]:
                raise ValueError(f"{row}.joint must name the nondeforming source root {root!r}")
            root_motion["joint"] = _mapped_joint(mapping, root_motion.get("joint"), f"{row}.joint")
            displacement = root_motion.get("displacement")
            if not isinstance(displacement, list) or len(displacement) != 3:
                raise ValueError(f"{row}.displacement must have exactly three glTF coordinates")
            # Authored root travel is already in the shared glTF world axes.
            root_motion["displacement"] = [motion._number(axis, f"{row}.displacement[{i}]") * translation_scale
                                           for i, axis in enumerate(displacement)]
        tracks = clip.get("tracks", [])
        if "rootMotion" in clip and tracks == []:
            continue
        for track_index, track in enumerate(motion._items(tracks, f"{field}.tracks")):
            row = f"{field}.tracks[{track_index}]"
            motion._object(track, row)
            source = track.get("joint")
            track["joint"] = _mapped_joint(mapping, source, f"{row}.joint")
            path = track.get("path")
            if path not in ("rotation", "translation", "scale"):
                raise ValueError(f"{row}.path must be rotation, translation, or scale")
            change, inverse = changes[source]
            for key_index, key in enumerate(motion._items(track.get("keys"), f"{row}.keys")):
                key_path = f"{row}.keys[{key_index}]"
                value = motion._key_value(motion._object(key, key_path).get("value"), path, f"{key_path}.value")
                if path == "rotation":
                    rotation = (change @ value @ inverse).normalized()
                    key["value"] = [math.degrees(axis) for axis in rotation.to_euler("XYZ")]
                elif path == "translation":
                    key["value"] = [axis * translation_scale for axis in change @ Vector(value)]
                elif not value[0] == value[1] == value[2]:
                    raise ValueError(f"{key_path}.value: retargeting requires uniform scale; nonuniform scale "
                                     "in a different rest basis can introduce shear")
    return new_clips, {"translationScale": translation_scale, "joints": mapping.copy()}
