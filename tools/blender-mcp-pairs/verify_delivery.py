"""Re-export the gated mesh from a checkpoint in an isolated Blender process."""
from pathlib import Path
import sys

import bpy

output, = sys.argv[sys.argv.index('--') + 1:]
if not bpy.data.filepath or bpy.context.mode != 'OBJECT':
    raise RuntimeError('Expected a saved object-mode checkpoint')
selected = bpy.context.selected_objects
if len(selected) != 1 or selected[0].type != 'MESH' or selected[0] != bpy.context.view_layer.objects.active:
    raise RuntimeError('Expected one selected active mesh (no sentinel objects)')
if bpy.ops.export_scene.gltf(filepath=str(Path(output)), use_selection=True, export_format='GLB',
                             export_yup=True, export_cameras=False, export_lights=False,
                             export_animations=False) != {'FINISHED'}:
    raise RuntimeError('Trusted checkpoint export did not finish')
