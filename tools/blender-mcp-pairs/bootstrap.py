"""Initialize the unchanged audited addon in a disposable GUI Blender instance."""
import importlib.util
import os
from pathlib import Path
import sys
import threading

import bpy

addon_path, port, artifact_dir, *checkpoint_paths = sys.argv[sys.argv.index('--') + 1:]
port = int(port)
artifact_dir = Path(artifact_dir)
checkpoint = Path(checkpoint_paths[0]).resolve() if checkpoint_paths else None
loaded = Path(bpy.data.filepath).resolve() if bpy.data.filepath else None
if bpy.app.background or loaded != checkpoint:
    raise RuntimeError('Owned Blender did not start with the expected factory scene or staged checkpoint')
spec = importlib.util.spec_from_file_location('pairs_blendermcp', addon_path)
addon = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = addon
spec.loader.exec_module(addon)

bpy.context.preferences.filepaths.save_version = 0
scene = bpy.context.scene
scene.render.engine = 'CYCLES'
scene.cycles.device = 'CPU'
scene.render.threads_mode = 'FIXED'
scene.render.threads = 2
addon.register()
scene.blendermcp_port = port
for vendor in ('polyhaven', 'hyper3d', 'sketchfab', 'polypizza', 'hunyuan3d', 'tripo', 'meshy', 'worldlabs'):
    setattr(scene, 'blendermcp_use_' + vendor, False)

# Blender's own exporter imports the Windows ctypes helpers on first use.
# Load those trusted bundled dependencies before denying ctypes to scripts.
importlib.import_module('io_scene_gltf2.blender.exp.export')

# The AST gate handles native Blender RNA and operators. Supplement it with a
# CPython audit policy for I/O from the unmodified addon's execution frame.
state = threading.local()
execute_frame = addon.BlenderMCPServer.execute_code.__code__
installation = Path(bpy.app.binary_path).resolve().parent
outputs = {artifact_dir / 'asset.glb', artifact_dir / 'checkpoint.blend', artifact_dir / 'checkpoint.blend@'}


def profile(frame, event, _arg):
    if frame.f_code is execute_frame:
        if event == 'call':
            state.active = True
        elif event == 'return':
            state.active = False


def audit(event, args):
    if not getattr(state, 'active', False):
        return
    if event == 'open':
        requested, _mode, flags = args
        if not isinstance(requested, (str, bytes)):
            raise PermissionError('Descriptor I/O is not allowed')
        path = Path(os.fsdecode(requested)).resolve()
        if path in outputs:
            return
        writing = flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND)
        if not writing and path.is_relative_to(installation):
            return  # Blender's own bundled glTF exporter and stdlib imports.
        raise PermissionError('File I/O is limited to the designated output files')
    if event.startswith(('socket.', 'subprocess.', 'ctypes.', 'winreg.', 'shutil.', 'sys.set')):
        raise PermissionError('Host operations are not allowed in modeling scripts')
    if event.startswith('os.') and event not in {'os.listdir', 'os.scandir'}:
        raise PermissionError('Filesystem changes are not allowed in modeling scripts')
    if event in {'os.listdir', 'os.scandir'}:
        requested, = args
        if not isinstance(requested, (str, bytes)) or not Path(os.fsdecode(requested)).resolve().is_relative_to(installation):
            raise PermissionError('Filesystem inspection is not allowed in modeling scripts')


sys.addaudithook(audit)
sys.setprofile(profile)
if bpy.ops.blendermcp.start_server() != {'FINISHED'}:
    raise RuntimeError('Stock BlenderMCP start operator failed')
server = bpy.types.blendermcp_server
if server.host not in ('127.0.0.1', 'localhost') or server.port != port or not server.is_serving():
    raise RuntimeError('Owned BlenderMCP listener was not established')
print(f'PAIRS_MCP_READY {port} {bpy.app.version_string} {bpy.app.build_hash.decode()}', flush=True)
