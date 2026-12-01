"""Private Blender worker for the prompt benchmark: one import per asset."""
import json
import math
import sys
from pathlib import Path

import bpy
from mathutils import Vector

asset, motion = sys.argv[sys.argv.index('--') + 1:]
asset = Path(asset)
bpy.ops.wm.read_factory_settings(use_empty=True)
if bpy.ops.import_scene.gltf(filepath=str(asset), import_scene_as_collection=False) != {'FINISHED'}:
    raise RuntimeError('GLB import did not finish')
scene = bpy.context.scene
objects = list(scene.objects)
for obj in objects:
    if obj.type in {'CAMERA', 'LIGHT'}:
        bpy.data.objects.remove(obj, do_unlink=True)
meshes = [obj for obj in scene.objects if obj.type == 'MESH']

# The glTF importer enables the first clip; include its endpoints and interior
# samples. Strip extents use scene frames, including the importer's start offset.
frames = [scene.frame_current]
if motion == 'motion':
    tracks = [track for obj in scene.objects if obj.animation_data
              for track in obj.animation_data.nla_tracks if not track.mute]
    strips = [strip for track in tracks for strip in track.strips if not strip.mute]
    actions = [obj.animation_data.action for obj in scene.objects
               if obj.animation_data and obj.animation_data.action]
    ranges = [(strip.frame_start, strip.frame_end) for strip in strips]
    ranges.extend(tuple(action.frame_range) for action in actions)
    if ranges:
        start = min(pair[0] for pair in ranges)
        end = max(pair[1] for pair in ranges)
        if end > start:
            frames = [start + (end - start) * index / 3 for index in range(4)]


def set_frame(frame):
    scene.frame_set(math.floor(frame), subframe=frame % 1)


lo = Vector((float('inf'),) * 3)
hi = Vector((-float('inf'),) * 3)
for frame in frames:
    set_frame(frame)
    graph = bpy.context.evaluated_depsgraph_get()
    for obj in meshes:
        evaluated = obj.evaluated_get(graph)
        for corner in evaluated.bound_box:
            point = evaluated.matrix_world @ Vector(corner)
            if not all(map(math.isfinite, point)):
                raise RuntimeError('Non-finite evaluated bounds')
            for axis, value in enumerate(point):
                lo[axis] = min(lo[axis], value)
                hi[axis] = max(hi[axis], value)
center = (lo + hi) / 2
span = (hi - lo).length
if not 0 < span < float('inf'):
    raise RuntimeError('No finite positive evaluated mesh bounds')

scene.render.engine = 'CYCLES'
scene.cycles.device = 'CPU'
scene.cycles.samples = 6
scene.render.threads_mode = 'FIXED'
scene.render.threads = 2
scene.render.resolution_x = scene.render.resolution_y = 256
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGB'
scene.world = bpy.data.worlds.new('Review world')
scene.world.use_nodes = True
background = scene.world.node_tree.nodes.get('Background')
background.inputs['Color'].default_value = (0.27, 0.30, 0.35, 1)
background.inputs['Strength'].default_value = 0.5


def place(data, offset):
    obj = bpy.data.objects.new(data.name, data)
    scene.collection.objects.link(obj)
    obj.location = center + Vector(offset) * span
    obj.rotation_euler = (center - obj.location).to_track_quat('-Z', 'Y').to_euler()
    return obj


for offset, power in [((0.8, -1.0, 1.3), 550), ((-1.0, -0.2, 0.6), 275), ((0.1, 1.0, 0.9), 450)]:
    lamp = bpy.data.lights.new('Review light', 'AREA')
    lamp.energy = power * span ** 2
    lamp.shape = 'DISK'
    lamp.size = 0.9 * span
    place(lamp, offset)

lens = bpy.data.cameras.new('Review camera')
lens.type = 'ORTHO'
lens.ortho_scale = 1.12 * span
lens.clip_start = 0.005 * span
lens.clip_end = 20 * span
camera = place(lens, (1.2, -1.7, 1.0))
scene.camera = camera


def render(name, offset, frame):
    set_frame(frame)
    camera.location = center + Vector(offset) * span
    camera.rotation_euler = (center - camera.location).to_track_quat('-Z', 'Y').to_euler()
    scene.render.filepath = str(asset.with_name(f'{name}.png'))
    bpy.ops.render.render(write_still=True)


# glTF +Z front maps to Blender -Y.
for name, offset in [('three-quarter', (1.2, -1.7, 1.0)), ('front', (0, -2, 0.12)), ('rear', (0, 2, 0.4))]:
    render(name, offset, frames[len(frames) // 2 if len(frames) > 1 else 0])
if len(frames) > 1:
    for index, frame in enumerate(frames):
        render(f'frame-{index}', (1.2, -1.7, 1.0), frame)
asset.with_name('frames.json').write_text(json.dumps(frames), encoding='utf-8')
