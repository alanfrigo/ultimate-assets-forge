"""Expose only the same two tools of the verified stock BlenderMCP server."""
import ast
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time

from blender_mcp.safe_mode import SandboxViolation, validate_code

TOOLS = {'get_scene_info', 'execute_blender_code'}
METHODS = {'initialize', 'notifications/initialized', 'notifications/cancelled', 'ping', 'tools/list', 'tools/call'}
OPERATORS = {
    'object.select_all', 'object.join', 'object.delete', 'object.mode_set', 'object.transform_apply',
    'object.origin_set', 'object.modifier_apply', 'object.shade_flat', 'object.shade_smooth', 'object.shade_smooth_by_angle',
    'mesh.primitive_cube_add', 'mesh.primitive_cylinder_add', 'mesh.primitive_cone_add', 'mesh.primitive_torus_add',
    'mesh.primitive_uv_sphere_add', 'mesh.primitive_ico_sphere_add', 'mesh.primitive_plane_add', 'mesh.primitive_circle_add',
    'mesh.select_all', 'mesh.remove_doubles', 'mesh.normals_make_consistent', 'uv.smart_project', 'uv.pack_islands',
    'uv.unwrap', 'wm.save_as_mainfile', 'export_scene.gltf',
}
DATA = {'objects', 'meshes', 'materials', 'collections', 'scenes', 'curves'}
CONTEXT = {'scene', 'view_layer', 'collection', 'selected_objects', 'active_object', 'object', 'mode',
           'edit_object', 'evaluated_depsgraph_get'}
BLOCKED = {'app', 'ops', 'utils', 'path', 'types', 'context', 'load', 'reload', 'load_image', 'filepath',
           'filepath_raw', 'directory', 'save', 'save_render', 'library', 'libraries', 'preferences',
           'asset_mark', 'asset_clear', 'external_save', 'files', 'filepaths', 'handlers', 'timers', 'url_open',
           'path_open', 'write_still', 'cache_directory', 'addon_search', 'window_manager', 'screens',
           'driver_add', 'driver_remove', 'as_pointer', 'id_data', 'bl_rna', 'rna_type', 'rna_ancestors',
           'format', 'format_map', 'render', 'script', 'texts', 'images', 'image', 'font', 'sound',
           'movie_clip', 'cache_file', 'packed_file', 'packed_files', 'unpack', 'pack', 'read', 'write'}
MODULES = {'bpy', 'bmesh', 'mathutils', 'math', 'colorsys', 'itertools', 'json', 'random', 'collections'}
FILES = {
    'wm.save_as_mainfile': ('checkpoint.blend', {'check_existing': False, 'relative_remap': False}),
    'export_scene.gltf': ('asset.glb', {'use_selection': True, 'export_format': 'GLB', 'export_yup': True,
                                       'export_cameras': False, 'export_lights': False, 'export_animations': False}),
}
DYNAMIC = {'getattr', 'setattr', 'delattr', 'hasattr'}
DELIVERY_FILES = {'checkpoint.blend', 'asset.glb'}
DELIVERY_LIMIT = 128 * 1024 * 1024


def chain(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        parent = chain(node.value)
        return f'{parent}.{node.attr}' if parent else ''
    return ''


def file_call(operator, call, artifact_dir):
    filename, options = FILES[operator]
    keywords = {kw.arg: kw.value for kw in call.keywords}
    allowed = options.keys() | {'filepath'}
    if call.args or len(keywords) != len(call.keywords) or keywords.keys() - allowed:
        raise ValueError(f'{operator} only allows filepath and {", ".join(options)} keywords')
    literal = keywords.get('filepath')
    if not isinstance(literal, ast.Constant) or literal.value != filename:
        raise ValueError(f'{operator} requires literal filepath="{filename}"')
    for key, value in options.items():
        if key in keywords or operator == 'export_scene.gltf':
            node = keywords.get(key)
            if not isinstance(node, ast.Constant) or type(node.value) is not type(value) or node.value != value:
                raise ValueError(f'{operator} requires {key}={value!r} when applicable')
    return literal, repr((artifact_dir / filename).as_posix()).encode('utf-8')


def policy(code, artifact_dir):
    validate_code(code)
    tree = ast.parse(code)
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    edits = []
    files = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            if any(name.name not in MODULES or name.asname for name in node.names):
                raise ValueError('Only direct imports from the modeling module allowlist are admitted')
        if isinstance(node, ast.ImportFrom):
            if node.level or node.module not in MODULES - {'bpy', 'bmesh'} or any(name.asname for name in node.names):
                raise ValueError('Use direct import bpy/bmesh and no import aliases')
        if isinstance(node, ast.Name) and node.id in DYNAMIC:
            raise ValueError('Dynamic attribute access is not admitted')
        if not isinstance(node, ast.Attribute):
            continue
        dotted = chain(node)
        if dotted.startswith('bpy.'):
            parts = dotted.split('.')
            root = parts[1]
            parent = parents.get(node)
            if root == 'ops':
                if len(parts) < 4 and isinstance(parent, ast.Attribute) and parent.value is node:
                    continue
                operator = '.'.join(parts[2:])
                if operator not in OPERATORS or not isinstance(parent, ast.Call) or parent.func is not node:
                    raise ValueError(f'Operator not admitted: {operator}')
                if operator in FILES:
                    edits.append(file_call(operator, parent, artifact_dir))
                    files.add(FILES[operator][0])
                continue
            allowed = DATA if root == 'data' else CONTEXT if root == 'context' else ()
            if not allowed or (len(parts) >= 3 and parts[2] not in allowed):
                raise ValueError(f'Blender namespace not admitted: {dotted}')
            if len(parts) == 2:
                if isinstance(parent, ast.Attribute) and parent.value is node:
                    continue
                raise ValueError(f'Cannot pass Blender namespace {dotted} as a value')
        if dotted == 'bmesh.ops':
            if isinstance(parents.get(node), ast.Attribute):
                continue
            raise ValueError('Cannot pass bmesh.ops as a value')
        if node.attr.startswith(('_', 'blendermcp')) or node.attr in BLOCKED:
            raise ValueError(f'Attribute not admitted: {node.attr}')
    if edits:
        # Normalize only approved path literals. Keep every other byte of the
        # generated script, including line numbers in stock addon errors.
        lines = code.encode('utf-8').splitlines(keepends=True)
        offsets = [0]
        for line in lines:
            offsets.append(offsets[-1] + len(line))
        source = b''.join(lines)
        for node, replacement in sorted(edits, key=lambda item: (item[0].lineno, item[0].col_offset), reverse=True):
            start = offsets[node.lineno - 1] + node.col_offset
            end = offsets[node.end_lineno - 1] + node.end_col_offset
            source = source[:start] + replacement + source[end:]
        code = source.decode('utf-8')
    return code, sorted(files)

def file_stamps(directory):
    stamps = {}
    for filename in DELIVERY_FILES:
        try:
            info = (directory / filename).stat()
        except FileNotFoundError:
            continue
        if 0 < info.st_size <= DELIVERY_LIMIT:
            stamps[filename] = (info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_ino)
    return stamps


class Deliveries:
    """Retain only files freshly written by successful, unambiguous MCP calls."""

    def __init__(self, directory):
        self.directory = directory
        self.working = directory / 'working'
        self.working.mkdir(parents=True)
        self.sequence = 0
        self.partial = None

    def start(self, overlapping):
        self.sequence += 1
        return self.sequence, None if overlapping else file_stamps(self.working)

    def finish(self, capture, files, success):
        sequence, before = capture
        if before is None or sequence != self.sequence:
            self.partial = None
            return None
        after = file_stamps(self.working)
        changed = {name for name in files if name in after and after[name] != before.get(name)} if success else set()
        if self.partial is not None:
            previous, name, stamp = self.partial
            if previous + 1 == sequence and changed == DELIVERY_FILES - {name} and after.get(name) == stamp:
                changed.add(name)
        self.partial = None
        if changed == DELIVERY_FILES:
            snapshot = self.directory / str(sequence)
            snapshot.mkdir()
            for filename in sorted(DELIVERY_FILES):
                shutil.copyfile(self.working / filename, snapshot / filename)
            return sequence
        if len(changed) == 1:
            name, = changed
            self.partial = sequence, name, after[name]
        return None



def main():
    artifact_dir, profile, stock, port, max_calls, *delivery_paths = sys.argv[1:]
    artifact_dir = Path(artifact_dir).resolve()
    deliveries = Deliveries(Path(delivery_paths[0]).resolve()) if delivery_paths else None
    output_dir = deliveries.working if deliveries else artifact_dir
    profile = Path(profile)
    clock = time.perf_counter()
    lock = threading.Lock()
    pending = {}
    call_count = 0
    scene_seen = False
    env = {key: value for key, value in os.environ.items()
           if key.upper() in {'PATH', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'PATHEXT', 'COMSPEC'}}
    env.update(BLENDER_HOST='127.0.0.1', BLENDER_PORT=port, DISABLE_TELEMETRY='true',
               BLENDERMCP_NO_UPDATE_CHECK='1', BLENDER_MCP_SAFE_MODE='1', BLENDERMCP_ADDONS_DIR=stock,
               APPDATA=str(profile / 'roaming'), LOCALAPPDATA=str(profile / 'local'),
               USERPROFILE=str(profile), HOME=str(profile), TEMP=str(profile / 'temp'), TMP=str(profile / 'temp'))
    with (artifact_dir / 'wire.jsonl').open('x', encoding='utf-8') as wire, (artifact_dir / 'stock.stderr').open('xb') as err:
        child = subprocess.Popen([sys.executable, '-I', '-B', '-X', 'utf8', '-m', 'blender_mcp.server'],
                                 cwd=profile, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=err)

        def record(direction, packet, **detail):
            wire.write(json.dumps({'seconds': round(time.perf_counter() - clock, 6), 'direction': direction,
                                   'packet': packet, **detail}, ensure_ascii=False) + '\n')
            wire.flush()

        def respond(packet):
            sys.stdout.buffer.write(json.dumps(packet).encode('utf-8') + b'\n')
            sys.stdout.buffer.flush()

        def forward(packet):
            child.stdin.write(json.dumps(packet).encode('utf-8') + b'\n')
            child.stdin.flush()

        def receive():
            nonlocal scene_seen
            for line in child.stdout:
                packet = json.loads(line)
                with lock:
                    if 'method' in packet:
                        if 'id' in packet:
                            record('stock-request-denied', packet)
                            forward({'jsonrpc': '2.0', 'id': packet['id'], 'error': {
                                'code': -32601, 'message': 'Client callbacks are disabled by the local gate'}})
                        continue
                    meta = pending.pop(packet.get('id'), None)
                    if meta is None:
                        continue
                    method, tool, files, capture = meta
                    result = packet.get('result', {})
                    content = result.get('content', [])
                    texts = [item.get('text', '') for item in content if item.get('type') == 'text']
                    success = 'error' not in packet and not result.get('isError') and bool(texts) and not any(
                        text.lstrip().startswith(('Error', 'Rejected')) for text in texts)
                    if tool == 'execute_blender_code':
                        success = success and texts[0].startswith('Code executed successfully:')
                    if tool == 'get_scene_info' and success:
                        scene_seen = True
                    observation = {}
                    if capture is not None:
                        try:
                            if (delivery := deliveries.finish(capture, files, success)) is not None:
                                observation['delivery'] = delivery
                        except OSError as exc:
                            observation['delivery_error'] = str(exc)
                    record('stock-to-gate', packet, method=method, tool=tool, files=files, success=success, **observation)
                    if method == 'initialize':
                        result.pop('instructions', None)  # stock instructions reference tools we do not expose
                    if method == 'tools/list' and 'tools' in result:
                        result['tools'] = [item for item in result['tools'] if item['name'] in TOOLS]
                        result.pop('nextCursor', None)
                    respond(packet)

        reader = threading.Thread(target=receive, daemon=True)
        reader.start()
        try:
            for line in sys.stdin.buffer:
                packet = json.loads(line)
                with lock:
                    method = packet.get('method')
                    request_id = packet.get('id')
                    tool = None
                    files = []
                    capture = None
                    record('client-to-gate', packet)
                    try:
                        if method not in METHODS:
                            raise ValueError('MCP method not admitted')
                        if method == 'initialize':
                            # No elicitation, sampling or roots from either provider.
                            packet['params']['capabilities'] = {}
                        if method == 'tools/call':
                            if not isinstance(request_id, (str, int)):
                                raise ValueError('Tool calls must have a request ID')
                            call_count += 1
                            if call_count > int(max_calls):
                                raise ValueError('The shared tool call budget is exhausted')
                            args = packet['params']
                            tool = args['name']
                            if tool not in TOOLS:
                                raise ValueError('Tool not admitted')
                            if tool == 'execute_blender_code':
                                if not scene_seen:
                                    raise ValueError('Inspect the initial scene successfully before executing code')
                                values = args['arguments']
                                values['code'], files = policy(values['code'], output_dir)
                                if deliveries:
                                    capture = deliveries.start(any(meta[1] == tool for meta in pending.values()))
                    except (SandboxViolation, ValueError, KeyError, TypeError, RuntimeError) as exc:
                        if request_id is not None:
                            rejection = {'jsonrpc': '2.0', 'id': request_id,
                                         'error': {'code': -32602, 'message': f'Local gate rejected request: {exc}'}}
                            record('gate-rejection', rejection, tool=tool)
                            respond(rejection)
                        continue
                    if request_id is not None:
                        pending[request_id] = method, tool, files, capture
                    forward(packet)
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=3)
            reader.join(timeout=2)


if __name__ == '__main__':
    main()
