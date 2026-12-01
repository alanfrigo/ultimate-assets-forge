"""Author independent Blender actions for glTF/Godot.

Keys are pose deltas from the rest pose. Translation is in meters in the
Blender bone's local rest basis (+Y points from head to tail), not glTF or
world axes. Rotation is local XYZ Euler degrees, stored as quaternions; use
intermediate keys to specify an arc of 180 degrees or more. Scale is a positive
unitless multiplier per axis. Tracks interpolate linearly unless explicitly
set to "step". An omitted end key is filled with the starting pose.
The optional rootMotion displacement is the exception: it is in glTF world
meters and advances a dedicated parentless, nondeforming joint over the loop.
"""

import math
import struct

import bpy
from mathutils import Euler, Vector


_PROPERTIES = {"rotation": "rotation_quaternion", "translation": "location", "scale": "scale"}
_INTERPOLATION = {"linear": "LINEAR", "step": "CONSTANT"}
_FLOAT32 = struct.Struct("=f")
_FRAME_EPSILON = 0.0001  # Blender's F-Curve evaluation treats closer keys as equivalent.


def _object(value, field):
    if not isinstance(value, dict):
        raise ValueError(f"{field} must be an object")
    return value


def _items(value, field):
    if not isinstance(value, list) or not value:
        raise ValueError(f"{field} must be a nonempty array")
    return value


def _number(value, field):
    if type(value) in (int, float):
        try:
            number = float(value)
            if math.isfinite(number):
                return number
        except OverflowError:
            pass
    raise ValueError(f"{field} must be a finite number")


def _float32(value, field):
    try:
        return _FLOAT32.unpack(_FLOAT32.pack(value))[0]
    except OverflowError:
        raise ValueError(f"{field} exceeds Blender's numeric range") from None


def _key_value(raw, path, field):
    if not isinstance(raw, list) or len(raw) != 3:
        raise ValueError(f"{field} must have exactly three components")
    values = tuple(_number(v, f"{field}[{i}]") for i, v in enumerate(raw))
    if path == "rotation":
        radians = tuple(math.radians(math.remainder(v, 360.0)) for v in values)
        return Euler(radians, "XYZ").to_quaternion()
    values = tuple(_float32(v, field) for v in values)
    if path == "scale" and any(v <= 0 for v in values):
        raise ValueError(f"{field} scale components must be positive")
    return values


def _close_pose(first, last, rotation):
    if not rotation:
        return first == last
    sign = -1 if first.dot(last) < 0 else 1
    return all(abs(a - sign * b) <= 1e-6 for a, b in zip(first, last))


def _track_keys(raw, path, duration, fps, end_frame, field):
    keys = []
    rotation = path == "rotation"
    previous_time = previous_export_time = -1.0
    for index, key in enumerate(_items(raw, field)):
        row = f"{field}[{index}]"
        key = _object(key, row)
        time = _number(key.get("time"), f"{row}.time")
        if time < 0 or time > duration or time <= previous_time:
            raise ValueError(f"{row}.time must increase strictly within [0, {duration}]")
        if not keys and time != 0:
            raise ValueError(f"{field} must start at time 0")
        frame = _float32(time * fps, f"{row}.time")
        export_time = _float32(frame / fps, f"{row}.time")
        if export_time <= previous_export_time or (keys and frame - keys[-1][0] <= _FRAME_EPSILON):
            raise ValueError(f"{row}.time is too close to the previous key to export")
        value = _key_value(key.get("value"), path, f"{row}.value")
        if time == duration:
            if not _close_pose(keys[0][1], value, rotation):
                raise ValueError(f"{row}.value must close the loop with the first key")
            value = keys[0][1]
        if rotation and keys and keys[-1][1].dot(value) < 0:
            value = -value
        keys.append((frame, value))
        previous_time = time
        previous_export_time = export_time

    if previous_time == duration:
        return keys, 0
    if (end_frame - keys[-1][0] <= _FRAME_EPSILON
            or _float32(end_frame / fps, field) <= previous_export_time):
        raise ValueError(f"{field} cannot fit a closure key after the last key at {previous_time}s")
    first = keys[0][1]
    if rotation and keys[-1][1].dot(first) < 0:
        first = -first
    keys.append((end_frame, first))
    return keys, 1


def _prepare_root_motion(raw, field, armature, end_frame, fps):
    motion = _object(raw, field)
    joint = motion.get("joint")
    bone = armature.pose.bones.get(joint) if isinstance(joint, str) else None
    if bone is None or bone.parent is not None or bone.bone.use_deform:
        raise ValueError(f"{field}.joint must name a parentless nondeforming bone")
    displacement = motion.get("displacement")
    if not isinstance(displacement, list) or len(displacement) != 3:
        raise ValueError(f"{field}.displacement must have exactly three components")
    vector_field = f"{field}.displacement"
    x, y, z = (_number(value, f"{vector_field}[{i}]") for i, value in enumerate(displacement))
    if y != 0:
        raise ValueError(f"{vector_field} must be horizontal (Y must be zero)")
    if end_frame <= _FRAME_EPSILON or _float32(end_frame / fps, field) <= 0:
        raise ValueError(f"{field} cannot fit two translation keys within the clip duration")

    # Invert Blender's Y-up glTF basis conversion, then convert that world-space
    # vector into the basis in which Blender evaluates this bone's location.
    world_basis = (armature.matrix_world @ bone.bone.matrix_local).to_3x3()
    delta = Vector((_float32(x, vector_field), -_float32(z, vector_field), 0.0))
    local = tuple(world_basis.inverted() @ delta)
    if not all(math.isfinite(v) for v in local):
        raise ValueError(f"{vector_field} exceeds Blender's numeric range in the bone's rest frame")
    keys = [(0.0, (0.0, 0.0, 0.0)), (end_frame, local)]
    return {"joint": joint, "displacement": [x, y, z]}, (bone, "location", "LINEAR", keys)


def _prepare_clip(clip, field, armature, fps, names, max_frame):
    clip = _object(clip, field)
    name = clip.get("name")
    if (not isinstance(name, str) or len(name) <= len("-loop") or not name.endswith("-loop")
            or name != name.strip() or "\0" in name or len(name.encode("utf-8")) > 63):
        raise ValueError(f"{field}.name must be a clip name ending in -loop (at most 63 UTF-8 bytes)")
    if name in names or bpy.data.actions.get(name) is not None:
        raise ValueError(f"{field}.name already names an action: {name!r}")
    names.add(name)

    if clip.get("loop") is not True:
        raise ValueError(f"{field}.loop must be true")
    duration = _number(clip.get("duration"), f"{field}.duration")
    if not 0 < duration <= max_frame / fps:
        raise ValueError(f"{field}.duration must be positive and within Blender's action range")
    end_frame = _float32(duration * fps, f"{field}.duration")

    bones = armature.pose.bones
    root_motion = None
    tracks = []
    seen = set()
    key_count = generated_key_count = 0
    raw_tracks = clip.get("tracks", [])
    if "rootMotion" in clip:
        root_motion, root_track = _prepare_root_motion(
            clip["rootMotion"], f"{field}.rootMotion", armature, end_frame, fps
        )
        tracks.append(root_track)
        key_count = generated_key_count = len(root_track[3])
    if not (root_motion is not None and raw_tracks == []):
        raw_tracks = _items(raw_tracks, f"{field}.tracks")
    for index, track in enumerate(raw_tracks):
        row = f"{field}.tracks[{index}]"
        track = _object(track, row)
        joint = track.get("joint")
        bone = bones.get(joint) if isinstance(joint, str) else None
        if bone is None:
            raise ValueError(f"{row}.joint is not a bone in the rig: {joint!r}")
        path = track.get("path")
        if not isinstance(path, str) or path not in _PROPERTIES:
            raise ValueError(f"{row}.path must be rotation, translation, or scale")
        if root_motion is not None and joint == root_motion["joint"] and path in ("translation", "rotation"):
            raise ValueError(f"{row} cannot author an explicit {path} track for rootMotion joint {joint!r}")
        if (joint, path) in seen:
            raise ValueError(f"{row} repeats the {joint!r} {path} track")
        seen.add((joint, path))
        if path == "translation" and bone.bone.use_connect:
            raise ValueError(f"{row} cannot translate connected bone {joint!r}")

        interpolation = track.get("interpolation", "linear")
        if not isinstance(interpolation, str) or interpolation not in _INTERPOLATION:
            raise ValueError(f"{row}.interpolation must be linear or step")
        keys, generated = _track_keys(track.get("keys"), path, duration, fps, end_frame, f"{row}.keys")
        tracks.append((bone, _PROPERTIES[path], _INTERPOLATION[interpolation], keys))
        key_count += len(keys)
        generated_key_count += generated

    summary = {
        "name": name,
        "duration": duration,
        "loop": True,
        "trackCount": len(tracks),
        "keyCount": key_count,
        "generatedKeyCount": generated_key_count,
    }
    if root_motion is not None:
        summary["rootMotion"] = root_motion
    return summary, end_frame, tracks


def animate_rig(armature, specification):
    """Install one slotted action per clip and return JSON-safe authoring counts.

    Use glTF ACTIONS mode without forced sampling or animation size optimization.
    Tracks are stashed on muted NLA tracks so the rig remains in its rest pose;
    ACTIONS discovers their unmuted strips and exports each action independently.
    """
    if armature.type != "ARMATURE":
        raise ValueError("motion requires an armature object")
    existing = armature.animation_data
    if existing is not None and (existing.action is not None or existing.nla_tracks):
        raise ValueError("motion requires an armature without existing actions or NLA tracks")

    specification = _object(specification, "motion")
    fps = specification.get("fps")
    if type(fps) is not int or not 1 <= fps <= 32767:
        raise ValueError("motion.fps must be an integer from 1 to 32767")

    names = set()
    max_frame = bpy.types.Action.bl_rna.properties["frame_end"].hard_max
    clips = [
        _prepare_clip(clip, f"motion.clips[{index}]", armature, fps, names, max_frame)
        for index, clip in enumerate(_items(specification.get("clips"), "motion.clips"))
    ]

    render = bpy.context.scene.render
    render.fps = fps
    render.fps_base = 1.0
    animation = armature.animation_data_create()
    for summary, end_frame, tracks in clips:
        name = summary["name"]
        action = bpy.data.actions.new(name)
        slot = action.slots.new("OBJECT", armature.name)
        strip = action.layers.new("Motion").strips.new(type="KEYFRAME")
        channels = strip.channelbag(slot, ensure=True)
        for bone, prop, interpolation, keys in tracks:
            if prop == "rotation_quaternion":
                bone.rotation_mode = "QUATERNION"
            data_path = bone.path_from_id(prop)
            for component in range(len(keys[0][1])):
                curve = channels.fcurves.new(data_path, index=component, group_name=bone.name)
                points = curve.keyframe_points
                points.add(len(keys))
                for index, (frame, value) in enumerate(keys):
                    point = points[index]
                    point.co = (frame, value[component])
                    point.interpolation = interpolation
                curve.update()

        action.frame_range = (0.0, end_frame)
        action.use_cyclic = True
        track = animation.nla_tracks.new()
        track.name = name
        track.mute = True
        nla_strip = track.strips.new(name, 0, action)
        nla_strip.action_slot = slot
        nla_strip.extrapolation = "NOTHING"

    return {"fps": fps, "clips": [summary for summary, _, _ in clips]}
