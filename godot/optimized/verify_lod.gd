extends SceneTree

const BACKGROUND := Color("#202936")
const FOV := 38.0
const AZIMUTH := 35.0
const ELEVATION := 16.0
const REPEATS := 5
const SWEEP := [["near", 1.0], ["sweep-2x", 2.0], ["mid", 4.0], ["sweep-8x", 8.0],
	["sweep-16x", 16.0], ["far", 32.0], ["near-return", 1.0]]
const CAPTURES := ["near", "mid", "far"]

var viewport := SubViewport.new()
var stage := Node3D.new()
var camera := Camera3D.new()
var blank: PackedByteArray

func _initialize() -> void:
	_run.call_deferred()

func _run() -> void:
	var args := OS.get_cmdline_user_args()
	if args.size() not in [3, 4]:
		_fail("Expected: <disabled.glb> <enabled.glb> <output-dir> [config.json] after --.")
		return
	if DisplayServer.get_name() == "headless":
		_fail("LOD selection and captures require a graphical Godot renderer.")
		return
	var config := {}
	if args.size() == 4:
		var parsed: Variant = JSON.parse_string(FileAccess.get_file_as_string(args[3]))
		if not parsed is Dictionary:
			_fail("LOD benchmark config must be a JSON object: " + args[3])
			return
		config = parsed
	var raw_size: Variant = config.get("viewport_size", 512)
	var raw_clip: Variant = config.get("animation", "")
	var raw_time: Variant = config.get("animation_seconds", 1.0 / 3.0)
	var raw_threshold: Variant = config.get("lod_threshold_pixels", 1.0)
	if not _number(raw_size) or raw_size < 128 or raw_size > 2048 or int(raw_size) != raw_size \
			or not raw_clip is String or not _number(raw_time) or raw_time < 0.0 \
			or not _number(raw_threshold) or raw_threshold <= 0.0 or raw_threshold > 32.0:
		_fail("Invalid viewport_size, animation, animation_seconds, or lod_threshold_pixels (0 < x <= 32).")
		return
	var source_hash := FileAccess.get_sha256(args[0])
	if source_hash.is_empty() or source_hash != FileAccess.get_sha256(args[1]):
		_fail("The two GLB source files must be readable and byte-identical.")
		return
	var output_dir := ProjectSettings.globalize_path(args[2])
	var error := DirAccess.make_dir_recursive_absolute(output_dir)
	if error != OK:
		_fail("Cannot create %s: %s" % [output_dir, error_string(error)])
		return

	_setup(int(raw_size), float(raw_threshold))
	await _settle()
	var background := _read_pixels()
	if background == null or _counters() != [0, 0, 0]:
		_fail("Empty SubViewport did not provide a native background readback and zero geometry counts.")
		return
	blank = background.get_data()
	var disabled := _load_import(args[0], false, raw_clip)
	var enabled := _load_import(args[1], true, raw_clip)
	for asset in [disabled, enabled]:
		if asset.has("error"):
			_fail(asset["error"])
			return
	var off_import: Dictionary = disabled["import"]
	var on_import: Dictionary = enabled["import"]
	if disabled["baseSurfaces"] != enabled["baseSurfaces"] or disabled["settings"] != enabled["settings"] \
			or off_import["skin"] != on_import["skin"] or disabled["clip"] != enabled["clip"] \
			or not is_equal_approx(disabled["duration"], enabled["duration"]):
		_fail("The two imports differ in more than LOD generation (import settings, base geometry, skin, or clip).")
		return

	var clip: String = disabled["clip"]
	var duration: float = disabled["duration"]
	var seconds := float(raw_time)
	if not clip.is_empty() and seconds >= duration:
		if config.has("animation_seconds"):
			_fail("animation_seconds must be less than the clip duration (%s)." % duration)
			return
		seconds = duration * 0.25
	var off_pose := await _pose(disabled, seconds)
	var on_pose := await _pose(enabled, seconds)
	if off_pose.has("error") or on_pose.has("error"):
		_fail(off_pose.get("error", on_pose.get("error", "")))
		return
	if not _same_pose(off_pose, on_pose):
		_fail("The base mesh transforms, posed bounds, or weighted bone transforms do not match across imports.")
		return
	var bounds: AABB = off_pose["bounds"]
	var radius := bounds.size.length() * 0.5
	var near_distance := 1.12 * radius / sin(deg_to_rad(FOV * 0.5))
	camera.near = radius * 0.25
	camera.far = near_distance * 34.0 + radius
	var center := bounds.get_center()
	var yaw := deg_to_rad(AZIMUTH)
	var pitch := deg_to_rad(ELEVATION)
	var direction := Vector3(sin(yaw) * cos(pitch), sin(pitch), cos(yaw) * cos(pitch))

	var samples: Array[Dictionary] = []
	var full: int = off_import["baseTriangles"]
	var largest_saving := 0
	var reductions: Dictionary = {0: true}
	var previous_primitives := full
	var changed_on_approach := false
	var off_reference: Array = []
	var base_control := {}
	for step in SWEEP:
		var label: String = step[0]
		var distance: float = near_distance * step[1]
		camera.position = center + direction * distance
		camera.look_at(center, Vector3.UP)
		var projection := _projected_bounds(bounds)
		if not Rect2(Vector2.ZERO, Vector2(viewport.size)).encloses(projection):
			_fail("Shared camera would clip the common posed bounds at " + label)
			return
		var off := await _observe(disabled, "disabled", label, output_dir, label == "near")
		if off.has("error"):
			_fail(off["error"])
			return
		if label == "near":
			var threshold := viewport.mesh_lod_threshold
			viewport.mesh_lod_threshold = 0.0
			base_control = await _observe(enabled, "enabled", "near-base-control", output_dir, true)
			viewport.mesh_lod_threshold = threshold
			if base_control.has("error"):
				_fail(base_control["error"])
				return
			var different := _different_pixels(off["_pixels"], base_control["_pixels"])
			off.erase("_pixels")
			base_control.erase("_pixels")
			base_control["differentPixelsFromDisabled"] = different
			base_control["meshLodThresholdPixels"] = 0.0
			if base_control["visiblePrimitives"] != full or base_control["drawCalls"] != off["drawCalls"] \
					or base_control["visibleObjects"] != off["visibleObjects"] \
					or different > maxi(4, ceili(off["foregroundPixels"] * 0.005)):
				_fail("Enabled import with runtime LOD selection disabled did not match the full-detail near control: %s" % base_control)
				return
		var on := await _observe(enabled, "enabled", label, output_dir)
		if on.has("error"):
			_fail(on["error"])
			return
		var stable_geometry := [off["drawCalls"], off["visibleObjects"]]
		if samples.is_empty():
			off_reference = stable_geometry
		var saved: int = off["visiblePrimitives"] - on["visiblePrimitives"]
		if off["visiblePrimitives"] != full or saved < 0 or stable_geometry != off_reference \
				or on["drawCalls"] != off["drawCalls"] or on["visibleObjects"] != off["visibleObjects"]:
			_fail("%s: counters indicate a culling/pass discrepancy; disabled %s, enabled %s, expected base triangles %s."
				% [label, off, on, full])
			return
		largest_saving = maxi(largest_saving, saved)
		reductions[saved] = true
		if label == "near-return":
			if on["visiblePrimitives"] != samples[0]["enabled"]["visiblePrimitives"] \
					or off["pixelSha256"] != samples[0]["disabled"]["pixelSha256"] \
					or on["pixelSha256"] != samples[0]["enabled"]["pixelSha256"]:
				_fail("Returning to the same near camera did not restore the initial render and primitive counts.")
				return
		elif not samples.is_empty():
			if on["visiblePrimitives"] > previous_primitives:
				_fail("Enabled visible primitives increased along the outward leg at " + label)
				return
			changed_on_approach = changed_on_approach or on["visiblePrimitives"] < previous_primitives
		previous_primitives = on["visiblePrimitives"]
		samples.append({"label": label, "distance": distance, "projectedBoundsPx": [projection.size.x, projection.size.y],
			"disabled": off, "enabled": on, "primitivesSaved": saved})

	if not _matches_lod_totals(on_import["surfaces"], reductions, largest_saving):
		_fail("Enabled primitive counts do not reconcile with the imported alternate index buffers.")
		return
	var status := "no_lod" if on_import["lodSurfaces"] == 0 else ("selected" if largest_saving > 0 else "no_selection")
	var report := {
		"status": status, "sourceSha256": source_hash,
		"renderer": {"version": Engine.get_version_info()["string"],
			"method": RenderingServer.get_current_rendering_method(),
			"driver": RenderingServer.get_current_rendering_driver_name(),
			"adapter": RenderingServer.get_video_adapter_name()},
		"camera": {"projection": "perspective", "viewportPx": [viewport.size.x, viewport.size.y],
			"verticalFovDegrees": FOV, "azimuthDegrees": AZIMUTH, "elevationDegrees": ELEVATION,
			"center": _xyz(center), "nearClip": camera.near, "farClip": camera.far,
			"meshLodThresholdPixels": viewport.mesh_lod_threshold, "occlusionCulling": false,
			"shadows": false},
		"animation": null if clip.is_empty() else {"clip": clip, "seconds": seconds, "duration": duration,
			"weightedBonesCompared": off_pose["bones"].size(), "movedWeightedBones": off_pose["moved"]},
		"imports": {"disabled": off_import, "enabled": on_import},
		"enabledNearBaseControl": base_control,
		"changedWithDistance": changed_on_approach, "maxPrimitivesSaved": largest_saving, "samples": samples,
		"method": {"counters": "Median of identical SubViewport VISIBLE counts after frame_post_draw; reductions reconcile with native surface index buffers.",
			"frameIntervalMsP50": "CPU-observed interval between post-draw notifications (includes engine, driver and scheduling); not GPU execution time.",
			"baseParity": "Same GLB bytes and import settings apart from LOD generation. Godot can reorder packed base vertices for coarse-to-fine vertex fetch; full-detail near counters and pixels are compared with runtime LOD temporarily disabled.",
			"foregroundPixels": "RGB pixels differing from the empty native viewport by more than 12 summed 8-bit steps; not a silhouette mask."},
	}
	var output := FileAccess.open(output_dir.path_join("lod.json"), FileAccess.WRITE)
	if output == null:
		_fail("Cannot open lod.json: " + error_string(FileAccess.get_open_error()))
		return
	output.store_line(JSON.stringify(report))
	output.flush()
	if output.get_error() != OK:
		_fail("Cannot write lod.json: " + error_string(output.get_error()))
		return
	output.close()
	print("FORGE_LOD %s: %s" % [status, output_dir.path_join("lod.json")])
	quit()

func _setup(size: int, threshold: float) -> void:
	Engine.max_fps = 0
	OS.low_processor_usage_mode = false
	DisplayServer.window_set_vsync_mode(DisplayServer.VSYNC_DISABLED)
	root.title = "Forge Native Mesh LOD Benchmark"
	root.disable_3d = true
	viewport.size = Vector2i(size, size)
	viewport.own_world_3d = true
	viewport.render_target_update_mode = SubViewport.UPDATE_ALWAYS
	viewport.use_occlusion_culling = false
	viewport.mesh_lod_threshold = threshold
	viewport.msaa_3d = Viewport.MSAA_DISABLED
	viewport.use_taa = false
	root.add_child(viewport)
	viewport.add_child(stage)

	var world := WorldEnvironment.new()
	var environment := Environment.new()
	environment.background_mode = Environment.BG_COLOR
	environment.background_color = BACKGROUND
	environment.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	environment.ambient_light_color = Color("#d4e2f5")
	environment.ambient_light_energy = 0.55
	world.environment = environment
	stage.add_child(world)
	_add_light(Vector3(-38.0, 35.0, 0.0), Color("#fff3e6"), 1.15)
	_add_light(Vector3(-24.0, -135.0, 0.0), Color("#c6deff"), 0.65)
	camera.projection = Camera3D.PROJECTION_PERSPECTIVE
	camera.keep_aspect = Camera3D.KEEP_HEIGHT
	camera.fov = FOV
	stage.add_child(camera)
	camera.make_current()

func _add_light(rotation_degrees: Vector3, color: Color, energy: float) -> void:
	var light := DirectionalLight3D.new()
	light.rotation_degrees = rotation_degrees
	light.light_color = color
	light.light_energy = energy
	light.shadow_enabled = false
	stage.add_child(light)

func _load_import(path: String, generate_lods: bool, requested: String) -> Dictionary:
	var metadata := ConfigFile.new()
	if metadata.load(path + ".import") != OK or not metadata.has_section_key("params", "meshes/generate_lods") \
			or metadata.get_value("params", "meshes/generate_lods") != generate_lods:
		return _error("Missing or incorrect meshes/generate_lods in %s.import (expected %s)." % [path, generate_lods])
	var settings := {}
	for key in metadata.get_section_keys("params"):
		if key != "meshes/generate_lods":
			settings[key] = metadata.get_value("params", key)
	var packed := ResourceLoader.load(path, "PackedScene") as PackedScene
	if packed == null:
		return _error("Could not load imported PackedScene: " + path)
	var instance := packed.instantiate()
	var scene := instance as Node3D
	if scene == null:
		instance.free()
		return _error("Expected a Node3D scene root in " + path)
	var nodes := scene.find_children("*", "Node", true, false)
	nodes.push_front(scene)
	var meshes: Array[MeshInstance3D] = []
	var players: Array[AnimationPlayer] = []
	for node in nodes:
		if node is Light3D:
			node.hide()
		elif node is Camera3D:
			node.current = false
		elif node is AnimationPlayer:
			node.autoplay = ""
			node.callback_mode_process = AnimationMixer.ANIMATION_CALLBACK_MODE_PROCESS_MANUAL
			players.append(node)
	stage.add_child(scene)
	var surfaces: Array[Dictionary] = []
	var base_surfaces: Array[Array] = []
	var weighted := {}
	var base_triangles := 0
	var lod_surfaces := 0
	var skinned := 0
	for node in nodes:
		if node is WorldEnvironment or (node is VisualInstance3D and node.is_visible_in_tree() \
				and not (node is MeshInstance3D or node is Light3D or node is OccluderInstance3D)):
			return _error("Unexpected visual contributor in isolated stage: %s (%s)" % [node.name, path])
		if not node is MeshInstance3D or not node.is_visible_in_tree() or node.mesh == null:
			continue
		var mesh := node as MeshInstance3D
		var source := mesh.mesh as ArrayMesh
		var relative := str(scene.get_path_to(mesh))
		if source == null or mesh.visibility_range_begin != 0.0 or mesh.visibility_range_end != 0.0:
			return _error("Expected ArrayMesh without manual visibility range at %s in %s" % [relative, path])
		meshes.append(mesh)
		var skeleton: Skeleton3D
		var binds := PackedInt32Array()
		if mesh.skin != null:
			skeleton = mesh.get_node_or_null(mesh.skeleton) as Skeleton3D
			if skeleton == null or mesh.skin.get_bind_count() == 0:
				return _error("Missing skeleton or skin binds at %s in %s" % [relative, path])
			binds = _resolve_binds(mesh.skin, skeleton)
			skinned += 1
		if skeleton != null and not weighted.has(skeleton):
			weighted[skeleton] = {}
		for i in source.get_surface_count():
			if source.surface_get_primitive_type(i) != Mesh.PRIMITIVE_TRIANGLES:
				return _error("Non-triangle surface cannot be compared with triangle counters: %s:%s" % [relative, i])
			var raw := RenderingServer.mesh_get_surface(source.get_rid(), i)
			var info := _surface_info(raw, relative, i)
			if info.has("error"):
				return info
			surfaces.append(info)
			base_surfaces.append([relative, i, mesh.lod_bias, raw["format"], info["vertices"], info["baseTriangles"]])
			base_triangles += int(info["baseTriangles"])
			lod_surfaces += int(not info["lods"].is_empty())
			if skeleton != null:
				var used: Dictionary = weighted[skeleton]
				if not _collect_weights(source.surface_get_arrays(i), binds, used):
					return _error("Missing or invalid vertex skin weights at %s:%s in %s" % [relative, i, path])
	if base_triangles == 0 or (not generate_lods and lod_surfaces != 0):
		return _error("No base triangles, or generated LODs present in disabled import: " + path)

	var player: AnimationPlayer
	var clip := ""
	for candidate in players:
		var name := requested
		if name.is_empty():
			for available in candidate.get_animation_list():
				if available != &"RESET":
					name = String(available)
					break
			if candidate.has_animation(&"walk"):
				name = "walk"
		elif not candidate.has_animation(name):
			name = name.trim_suffix("-loop")
		if not name.is_empty() and candidate.has_animation(name):
			player = candidate
			clip = name
			break
	var duration := player.get_animation(clip).length if player != null else 0.0
	if (player != null and (not is_finite(duration) or duration <= 0.0)) \
			or (player == null and (skinned > 0 or not requested.is_empty())):
		return _error("Expected a playable animation for " + path)
	var bone_count := 0
	var weighted_count := 0
	for skeleton in weighted:
		bone_count += skeleton.get_bone_count()
		weighted_count += weighted[skeleton].size()
	scene.hide()
	return {"scene": scene, "meshes": meshes, "player": player, "clip": clip, "duration": duration,
		"weighted": weighted, "settings": settings, "baseSurfaces": base_surfaces,
		"import": {"path": path, "generateLods": generate_lods, "meshInstances": meshes.size(),
			"baseTriangles": base_triangles, "surfaces": surfaces, "lodSurfaces": lod_surfaces,
			"skin": {"skinnedMeshInstances": skinned, "skeletons": weighted.size(),
				"bones": bone_count, "weightedBones": weighted_count}}}

func _surface_info(raw: Dictionary, mesh_path: String, surface: int) -> Dictionary:
	var vertices: int = raw.get("vertex_count", 0)
	var base_count: int = raw.get("index_count", vertices)
	if vertices <= 0 or base_count <= 0 or base_count % 3 != 0:
		return _error("Invalid base triangles at %s:%s" % [mesh_path, surface])
	var lods: Array[Dictionary] = []
	var stride := RenderingServer.mesh_surface_get_format_index_stride(raw["format"], vertices)
	var previous_edge := 0.0
	for native: Dictionary in raw.get("lods", []):
		var data: PackedByteArray = native["index_data"]
		var edge: float = native["edge_length"]
		if stride not in [2, 4] or data.size() % (stride * 3) != 0 or data.is_empty() \
				or not is_finite(edge) or edge <= 0.0 or edge < previous_edge:
			return _error("Malformed native LOD table at %s:%s" % [mesh_path, surface])
		@warning_ignore("integer_division")
		var count := data.size() / stride
		if count >= base_count:
			return _error("Native LOD is not smaller than its base index count at %s:%s" % [mesh_path, surface])
		for offset in range(0, data.size(), stride):
			var index := data.decode_u16(offset) if stride == 2 else data.decode_u32(offset)
			if index >= vertices:
				return _error("Out-of-range native LOD index at %s:%s" % [mesh_path, surface])
		@warning_ignore("integer_division")
		lods.append({"edgeLength": edge, "indexBytes": data.size(), "triangles": count / 3})
		previous_edge = edge
	@warning_ignore("integer_division")
	return {"meshPath": mesh_path, "surface": surface, "vertices": vertices,
		"baseTriangles": base_count / 3, "baseDataSha256": _base_hash(raw), "lods": lods}

func _base_hash(raw: Dictionary) -> String:
	var hash := HashingContext.new()
	hash.start(HashingContext.HASH_SHA256)
	for field in ["vertex_data", "attribute_data", "skin_data", "index_data", "blend_shape_data"]:
		if raw.has(field) and not raw[field].is_empty():
			hash.update(field.to_utf8_buffer())
			hash.update(raw[field])
	return hash.finish().hex_encode()

func _resolve_binds(skin: Skin, skeleton: Skeleton3D) -> PackedInt32Array:
	var binds := PackedInt32Array()
	binds.resize(skin.get_bind_count())
	for i in binds.size():
		var name := skin.get_bind_name(i)
		var bone := skeleton.find_bone(name) if not name.is_empty() else skin.get_bind_bone(i)
		binds[i] = bone if bone >= 0 and bone < skeleton.get_bone_count() and skin.get_bind_pose(i).is_finite() else -1
	return binds

func _collect_weights(arrays: Array, binds: PackedInt32Array, used: Dictionary) -> bool:
	if not arrays[Mesh.ARRAY_BONES] is PackedInt32Array or not arrays[Mesh.ARRAY_WEIGHTS] is PackedFloat32Array:
		return false
	var joints: PackedInt32Array = arrays[Mesh.ARRAY_BONES]
	var weights: PackedFloat32Array = arrays[Mesh.ARRAY_WEIGHTS]
	var vertices: PackedVector3Array = arrays[Mesh.ARRAY_VERTEX]
	if joints.size() != weights.size() or (joints.size() != vertices.size() * 4 and joints.size() != vertices.size() * 8):
		return false
	var any_weight := false
	for j in joints.size():
		var weight := weights[j]
		if not is_finite(weight) or weight < 0.0:
			return false
		if weight > 0.0:
			var bind := joints[j]
			if bind < 0 or bind >= binds.size() or binds[bind] < 0:
				return false
			used[binds[bind]] = true
			any_weight = true
	return any_weight

func _pose(asset: Dictionary, seconds: float) -> Dictionary:
	var scene: Node3D = asset["scene"]
	var player: AnimationPlayer = asset["player"]
	var weighted: Dictionary = asset["weighted"]
	var first := {}
	if player != null:
		player.play(asset["clip"])
		player.seek(0.0, true, true)
		first = _bone_poses(scene, weighted)
		player.seek(seconds, true, true)
		player.pause()
	var bones := _bone_poses(scene, weighted)
	var moved := 0
	for key in bones:
		var pose: Transform3D = bones[key]
		var before: Transform3D = first[key]
		if not pose.is_finite() or not before.is_finite():
			return _error("Nonfinite sampled bone pose: " + key)
		moved += int(not pose.is_equal_approx(before))
	if not bones.is_empty() and moved == 0:
		# Time zero is a legitimate capture pose. Check another frame for motion, then restore it.
		player.seek(float(asset["duration"]) * 0.5, true, true)
		var other := _bone_poses(scene, weighted)
		player.seek(seconds, true, true)
		for key in other:
			var pose: Transform3D = other[key]
			if not pose.is_finite():
				return _error("Nonfinite sampled bone pose: " + key)
			moved += int(not pose.is_equal_approx(bones[key]))
		if moved == 0:
			return _error("No weighted bone moved in the sampled animation: " + str(asset["clip"]))
	scene.show()
	await _settle()
	var bounds := AABB()
	var transforms: Array[Transform3D] = []
	var baked := ArrayMesh.new()
	for mesh: MeshInstance3D in asset["meshes"]:
		var local := mesh.get_aabb()
		if mesh.skin != null:
			var posed := mesh.bake_mesh_from_current_skeleton_pose(baked)
			if posed == null or posed.get_surface_count() == 0:
				return _error("Could not bake skin for pose framing: " + str(mesh.name))
			local = posed.get_aabb()
		var world := mesh.global_transform * local
		if not world.is_finite() or not world.has_surface():
			return _error("Empty or nonfinite mesh bounds: " + str(mesh.name))
		bounds = world if transforms.is_empty() else bounds.merge(world)
		transforms.append(mesh.global_transform)
	scene.hide()
	return {"bones": bones, "moved": moved, "bounds": bounds, "transforms": transforms}

func _bone_poses(scene: Node3D, weighted: Dictionary) -> Dictionary:
	var poses := {}
	for skeleton: Skeleton3D in weighted:
		var path := str(scene.get_path_to(skeleton))
		for bone: int in weighted[skeleton]:
			poses["%s:%s" % [path, skeleton.get_bone_name(bone)]] = skeleton.get_bone_global_pose(bone)
	return poses

func _same_pose(off: Dictionary, on: Dictionary) -> bool:
	var off_bounds: AABB = off["bounds"]
	if not off_bounds.is_equal_approx(on["bounds"]) or off["moved"] != on["moved"] \
			or off["bones"].size() != on["bones"].size() or off["transforms"].size() != on["transforms"].size():
		return false
	for key in off["bones"]:
		var pose: Transform3D = off["bones"][key]
		if not on["bones"].has(key) or not pose.is_equal_approx(on["bones"][key]):
			return false
	for i in off["transforms"].size():
		var transform: Transform3D = off["transforms"][i]
		if not transform.is_equal_approx(on["transforms"][i]):
			return false
	return true

func _projected_bounds(bounds: AABB) -> Rect2:
	var projected := Rect2(camera.unproject_position(bounds.position), Vector2.ZERO)
	for i in range(1, 8):
		projected = projected.expand(camera.unproject_position(bounds.get_endpoint(i)))
	return projected

func _settle() -> void:
	await RenderingServer.frame_post_draw
	await RenderingServer.frame_post_draw

func _counters() -> Array[int]:
	return [
		viewport.get_render_info(Viewport.RENDER_INFO_TYPE_VISIBLE, Viewport.RENDER_INFO_PRIMITIVES_IN_FRAME),
		viewport.get_render_info(Viewport.RENDER_INFO_TYPE_VISIBLE, Viewport.RENDER_INFO_DRAW_CALLS_IN_FRAME),
		viewport.get_render_info(Viewport.RENDER_INFO_TYPE_VISIBLE, Viewport.RENDER_INFO_OBJECTS_IN_FRAME),
	]

func _observe(asset: Dictionary, variant: String, label: String, output_dir: String, keep_pixels := false) -> Dictionary:
	var scene: Node3D = asset["scene"]
	scene.show()
	await _settle()
	var expected := _counters()
	var intervals := PackedFloat64Array()
	intervals.resize(REPEATS)
	var previous := Time.get_ticks_usec()
	for i in REPEATS:
		await RenderingServer.frame_post_draw
		var now := Time.get_ticks_usec()
		intervals[i] = (now - previous) / 1000.0
		previous = now
		if _counters() != expected:
			scene.hide()
			return _error("Draw counters did not stabilize: %s %s" % [variant, label])
	var image := _read_pixels() if label in CAPTURES or label == "near-return" or keep_pixels else null
	scene.hide()
	if expected[0] <= 0 or expected[1] <= 0 or expected[2] <= 0:
		return _error("No visible triangles at %s %s" % [variant, label])
	intervals.sort()
	@warning_ignore("integer_division")
	var result := {"visiblePrimitives": expected[0], "drawCalls": expected[1], "visibleObjects": expected[2],
		"repeats": REPEATS, "frameIntervalMsP50": intervals[REPEATS / 2]}
	if label in CAPTURES or label == "near-return" or keep_pixels:
		if image == null:
			return _error("Missing native viewport readback at %s %s" % [variant, label])
		var pixels := image.get_data()
		var foreground := _different_pixels(pixels, blank)
		if foreground < 4:
			return _error("Native capture has no discernible foreground at %s %s" % [variant, label])
		var hash := HashingContext.new()
		hash.start(HashingContext.HASH_SHA256)
		hash.update(pixels)
		result["pixelSha256"] = hash.finish().hex_encode()
		result["foregroundPixels"] = foreground
		if keep_pixels:
			result["_pixels"] = pixels
		if label in CAPTURES:
			var filename := "%s-%s.png" % [variant, label]
			var save_error := image.save_png(output_dir.path_join(filename))
			if save_error != OK:
				return _error("Cannot save %s: %s" % [filename, error_string(save_error)])
			result["capture"] = filename
	return result

func _different_pixels(a: PackedByteArray, b: PackedByteArray) -> int:
	var changed := 0
	for i in range(0, a.size(), 3):
		if absi(a[i] - b[i]) + absi(a[i + 1] - b[i + 1]) + absi(a[i + 2] - b[i + 2]) > 12:
			changed += 1
	return changed

func _read_pixels() -> Image:
	var image := viewport.get_texture().get_image()
	if image == null or image.is_empty() or image.get_size() != viewport.size:
		return null
	image.convert(Image.FORMAT_RGB8)
	return image

func _matches_lod_totals(surfaces: Array, reductions: Dictionary, limit: int) -> bool:
	if limit == 0:
		return true
	var reachable := {0: true}
	for surface: Dictionary in surfaces:
		var lods: Array = surface["lods"]
		if lods.is_empty():
			continue
		var next := reachable.duplicate()
		for lod: Dictionary in lods:
			var delta: int = surface["baseTriangles"] - lod["triangles"]
			for saved: int in reachable:
				if saved + delta <= limit:
					next[saved + delta] = true
		reachable = next
	for reduction in reductions:
		if not reachable.has(reduction):
			return false
	return true

func _number(value: Variant) -> bool:
	return (value is int or value is float) and is_finite(float(value))

func _xyz(value: Vector3) -> Array[float]:
	return [value.x, value.y, value.z]

func _error(message: String) -> Dictionary:
	return {"error": message}

func _fail(message: String) -> void:
	printerr("FORGE_LOD_ERROR: " + message)
	quit(1)
