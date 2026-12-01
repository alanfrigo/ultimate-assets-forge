import sys
from pathlib import Path

import bpy
from mathutils import Vector

asset = Path(sys.argv[sys.argv.index('--') + 1])
bpy.ops.wm.read_factory_settings(use_empty=True)
if bpy.ops.import_scene.gltf(filepath=str(asset)) != {'FINISHED'}:
    raise ValueError('Blender did not import asset.glb')

scene = bpy.context.scene
depsgraph = bpy.context.evaluated_depsgraph_get()
lo = Vector((float('inf'),) * 3)
hi = Vector((-float('inf'),) * 3)
for item in scene.objects:
    if item.type in {'CAMERA', 'LIGHT'}:
        item.hide_render = True
        continue
    if item.type != 'MESH':
        continue
    obj = item.evaluated_get(depsgraph)
    for vertex in obj.data.vertices:
        point = obj.matrix_world @ vertex.co
        for axis in range(3):
            lo[axis] = min(lo[axis], point[axis])
            hi[axis] = max(hi[axis], point[axis])

center = (lo + hi) / 2
span = (hi - lo).length
if not 0 < span < float('inf'):
    raise ValueError('Blender import has no finite, positive bounds')

scene.render.engine = 'CYCLES'
scene.cycles.device = 'CPU'
scene.cycles.samples = 12
scene.cycles.use_denoising = True
scene.render.threads_mode = 'FIXED'
scene.render.threads = 2
scene.render.resolution_x = scene.render.resolution_y = 320
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGB'
scene.view_settings.view_transform = 'AgX'
scene.world = bpy.data.worlds.new('Witness world')
scene.world.use_nodes = True
background = scene.world.node_tree.nodes.get('Background')
background.inputs['Color'].default_value = (0.175, 0.196, 0.23, 1)
background.inputs['Strength'].default_value = 0.65


def link(data, location):
    obj = bpy.data.objects.new(data.name, data)
    scene.collection.objects.link(obj)
    obj.location = location
    return obj


def aim(obj, point):
    obj.rotation_euler = (point - obj.location).to_track_quat('-Z', 'Y').to_euler()


for offset, power, width, color in (
    ((-1.8, -2.2, 2.8), 440, 2.1, (1, 0.96, 0.90)),
    ((2.2, -1.5, 1.4), 270, 2.3, (0.91, 0.95, 1)),
    ((1.1, 2.2, 2.8), 520, 2.2, (1, 0.97, 0.92)),
    ((-1.8, 2.3, 1.5), 310, 2.3, (0.94, 0.97, 1)),
):
    lamp = bpy.data.lights.new('Witness softbox', 'AREA')
    lamp.energy = power * span ** 2
    lamp.size = width * span
    lamp.color = color
    aim(link(lamp, center + Vector(offset) * span), center)

stage = bpy.data.meshes.new('Witness stage')
edge = 40 * span
stage.from_pydata([(-edge, -edge, 0), (edge, -edge, 0), (edge, edge, 0), (-edge, edge, 0)], [], [(0, 1, 2, 3)])
link(stage, (center.x, center.y, lo.z - 0.006 * span))
finish = bpy.data.materials.new('Witness backdrop')
finish.use_nodes = True
bsdf = finish.node_tree.nodes.get('Principled BSDF')
bsdf.inputs['Base Color'].default_value = (0.105, 0.125, 0.16, 1)
bsdf.inputs['Roughness'].default_value = 0.88
stage.materials.append(finish)

lens = bpy.data.cameras.new('Witness camera')
lens.type = 'ORTHO'
lens.ortho_scale = 1.14 * span
lens.clip_start = 0.01 * span
lens.clip_end = 80 * span
camera = link(lens, center)
scene.camera = camera
# The glTF importer maps GLB +Z (front) to Blender -Y; GLB +Y maps to Blender +Z.
for label, offset in (
    ('three-quarter', (1.8, -2.6, 1.5)),
    ('front', (0, -3.2, 0)),
    ('rear', (0, 3.2, 0)),
):
    camera.location = center + Vector(offset) * span
    aim(camera, center)
    scene.render.filepath = str(asset.with_name(f'{label}.png'))
    bpy.ops.render.render(write_still=True)
