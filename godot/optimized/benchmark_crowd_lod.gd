extends SceneTree

const ASSET := "res://bipede.glb"
const FOV := 38.0
const PITCH := 33.0
const STEP := 1.0 / 60.0
const THRESHOLDS := [0.0, 1.0, 4.0]
const MODES := ["off", "1px", "4px"]
# Each group of three puts every mode in every slot once; six also balance both directions.
const ORDERS := [[0, 1, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0], [0, 2, 1], [1, 0, 2]]

var viewport := SubViewport.new()
var stage := Node3D.new()
var camera := Camera3D.new()
var actors: Array[Dictionary] = []
var mesh_paths: Array[NodePath] = []
var mesh_resources: Array[ArrayMesh] = []
var weighted := {}
var clip := ""
var duration := 0.0
var source_bounds := AABB()
var base_triangles := 0
var surfaces: Array[Dictionary] = []
var lod_surfaces := 0
var placements: Array[Vector3] = []
var columns := 0
var column_spacing := 0.0
var row_spacing := 0.0
var camera_target := Vector3.ZERO

func _initialize() -> void:
	_run.call_deferred()

func _run() -> void:
	var parsed: Variant = JSON.parse_string(FileAccess.get_file_as_string("res://crowd-config.json"))
	if not parsed is Dictionary or DisplayServer.get_name() == "headless":
		_fail("Expected CLI configuration and a graphical display server.")
		return
	var config: Dictionary = parsed
	_setup(Vector2i(config["width"], config["height"]))
	if DisplayServer.window_get_vsync_mode() != DisplayServer.VSYNC_DISABLED:
		_fail("DisplayServer did not accept disabling VSync.")
		return
	await _settle()
	if _counters() != [0, 0, 0]:
		_fail("The isolated, empty 3D viewport did not report zero visible geometry.")
		return

	var metadata := ConfigFile.new()
	if metadata.load(ASSET + ".import") != OK or metadata.get_value("params", "meshes/generate_lods", false) != true:
		_fail("The GLB must be a Godot scene imported with meshes/generate_lods=true.")
		return
	var packed := ResourceLoader.load(ASSET, "PackedScene") as PackedScene
	if packed == null:
		_fail("Could not load the imported PackedScene.")
		return
	var prototype := _instantiate(packed, 0)
	if prototype.has("error"):
		_fail(prototype["error"])
		return
	var inspect_error := _inspect(prototype, config["animation"])
	if not inspect_error.is_empty():
		_fail(inspect_error)
		return
	actors.append(prototype)
	if not await _sample_bounds():
		_fail("Could not bake a finite framing envelope for the animated skin.")
		return
	var counts: Array = config["counts"]
	var maximum := int(counts.back())
	_place(maximum)
	for i in range(1, maximum):
		var actor := _instantiate(packed, i)
		if actor.has("error"):
			_fail(actor["error"])
			return
		actors.append(actor)
	for i in maximum:
		var actor := actors[i]
		var scene: Node3D = actor["scene"]
		actor["anchor"].position = placements[i]
		for mesh_index in mesh_paths.size():
			var mesh := scene.get_node(mesh_paths[mesh_index]) as MeshInstance3D
			if mesh == null or mesh.mesh != mesh_resources[mesh_index]:
				_fail("Scene instance %s did not reuse the exact imported mesh resource." % i)
				return
		if not _verify_motion(actor):
			_fail("Instance %s has no moving, actually weighted bone across the measured pose sequence." % i)
			return

	var scenarios: Array[Dictionary] = []
	for count: int in counts:
		var case_report := await _scenario(count, config)
		if case_report.has("error"):
			_fail(case_report["error"])
			return
		scenarios.append(case_report)
	if config["capture"]:
		for count: int in counts:
			if not await _capture(count):
				_fail("Could not write native viewport captures for population %s." % count)
				return

	var report := {
		"schemaVersion": 1, "status": "verified",
		"asset": {"sha256": FileAccess.get_sha256(ASSET), "baseTriangles": base_triangles,
			"meshInstances": mesh_paths.size(), "surfacesPerInstance": surfaces.size(), "lodSurfaces": lod_surfaces,
			"surfaces": surfaces},
		"hardware": {"cpu": OS.get_processor_name(), "logicalProcessors": OS.get_processor_count(),
			"os": "%s %s" % [OS.get_name(), OS.get_version()], "adapter": RenderingServer.get_video_adapter_name(),
			"adapterVendor": RenderingServer.get_video_adapter_vendor(), "graphicsApi": RenderingServer.get_video_adapter_api_version(),
			"displayRefreshHz": DisplayServer.screen_get_refresh_rate()},
		"settings": {"renderer": RenderingServer.get_current_rendering_method(),
			"driver": RenderingServer.get_current_rendering_driver_name(), "godotVersion": Engine.get_version_info()["string"],
			"viewportPx": [viewport.size.x, viewport.size.y], "vsync": false, "engineFpsCap": Engine.max_fps,
			"presentation": "graphical window with one full-size SubViewport texture",
			"windowPx": [root.size.x, root.size.y], "textureImport": "desktop VRAM",
			"occlusionCulling": viewport.use_occlusion_culling, "shadows": false, "msaa3d": 0, "taa": false,
			"animation": {"clip": clip, "durationSeconds": duration, "stepSeconds": STEP,
				"phaseFractionFormula": "((index * 37) % 101) / 101", "speedFormula": "0.75 + ((index * 7) % 9) * 0.0625",
				"weightedBonesPerInstance": _weighted_count()},
			"camera": {"position": _xyz(camera.position), "target": _xyz(camera_target),
				"verticalFovDegrees": FOV, "pitchDegrees": PITCH, "nearClip": camera.near, "farClip": camera.far},
			"warmupFrames": config["warmup"], "sampleFramesPerRun": config["frames"], "repeats": config["repeats"],
			"runOrders": _order_names(int(config["repeats"]))},
		"scenarios": scenarios,
		"limits": [
			"Wall time between Godot frame_post_draw notifications includes animation, rendering, driver/presentation, and host scheduling; this is not a GPU timestamp or a game-wide estimate.",
			"Throughput FPS = completed frame intervals / elapsed wall seconds. Median and nearest-rank p95 pool intervals across repeated runs of the same mode; gain uses that population's LOD-off FPS.",
			"The fixed animation step and per-instance phase/speed reproduce the exact pose sequence independently of throughput. This is not real-time playback speed.",
			"One asset and renderer on one host; matching timings can be noise. No confidence bound, CPU/GPU bottleneck attribution, or visual error threshold is inferred.",
			"Visible counters are submitted 3D surfaces, not pixel occlusion. A sampled animated framing envelope is inside the frustum; every sampled frame accounts for every expected surface. Shadows and occlusion culling are off.",
			"Visible primitive totals can vary with the animated pose. The mean and min/max summarize a separately checked, repeatable primitive sequence at matched frame indices.",
			"The window requests VSync disabled and no Godot FPS cap. A desktop compositor or external driver policy may still pace presentation. Optional readbacks run only after all measured cases.",
		],
	}
	var output := FileAccess.open("res://crowd-result.json", FileAccess.WRITE)
	if output == null:
		_fail("Could not open crowd-result.json: " + error_string(FileAccess.get_open_error()))
		return
	output.store_line(JSON.stringify(report))
	output.flush()
	if output.get_error() != OK:
		_fail("Could not write crowd-result.json: " + error_string(output.get_error()))
		return
	output.close()
	print("FORGE_CROWD verified: ", counts)
	quit()

func _setup(size: Vector2i) -> void:
	Engine.max_fps = 0
	OS.low_processor_usage_mode = false
	DisplayServer.window_set_vsync_mode(DisplayServer.VSYNC_DISABLED)
	root.disable_3d = true
	root.title = "Ultimate Assets Forge | Native Crowd LOD"
	viewport.size = size
	viewport.own_world_3d = true
	viewport.render_target_update_mode = SubViewport.UPDATE_ALWAYS
	viewport.use_occlusion_culling = false
	viewport.mesh_lod_threshold = 0.0
	viewport.msaa_3d = Viewport.MSAA_DISABLED
	viewport.use_taa = false
	root.add_child(viewport)
	viewport.add_child(stage)
	var canvas := TextureRect.new()
	canvas.texture = viewport.get_texture()
	canvas.expand_mode = TextureRect.EXPAND_IGNORE_SIZE
	root.add_child(canvas)
	canvas.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)

	var world := WorldEnvironment.new()
	var environment := Environment.new()
	environment.background_mode = Environment.BG_COLOR
	environment.background_color = Color("#202936")
	environment.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	environment.ambient_light_color = Color("#d4e2f5")
	environment.ambient_light_energy = 0.65
	world.environment = environment
	stage.add_child(world)
	var light := DirectionalLight3D.new()
	light.rotation_degrees = Vector3(-38.0, 35.0, 0.0)
	light.shadow_enabled = false
	stage.add_child(light)
	camera.keep_aspect = Camera3D.KEEP_HEIGHT
	camera.fov = FOV
	stage.add_child(camera)
	camera.make_current()

func _instantiate(packed: PackedScene, index: int) -> Dictionary:
	var instance := packed.instantiate()
	var scene := instance as Node3D
	if scene == null:
		instance.free()
		return _error("The imported scene must have a Node3D root.")
	var anchor := Node3D.new()
	stage.add_child(anchor)
	var players := scene.find_children("*", "AnimationPlayer", true, false)
	if players.size() != 1:
		scene.free()
		anchor.free()
		return _error("Expected one AnimationPlayer in the crowd asset.")
	var player := players[0] as AnimationPlayer
	player.autoplay = ""
	player.callback_mode_process = AnimationMixer.ANIMATION_CALLBACK_MODE_PROCESS_MANUAL
	anchor.add_child(scene)
	return {"scene": scene, "anchor": anchor, "player": player,
		"phase": float((index * 37) % 101) / 101.0,
		"speed": 0.75 + ((index * 7) % 9) * 0.0625}

func _inspect(actor: Dictionary, requested_clip: String) -> String:
	var scene: Node3D = actor["scene"]
	var player: AnimationPlayer = actor["player"]
	clip = requested_clip
	if clip.is_empty():
		if player.has_animation(&"walk"):
			clip = "walk"
		else:
			for available in player.get_animation_list():
				if available != &"RESET":
					clip = String(available)
					break
	if clip.is_empty() or not player.has_animation(clip):
		return "Expected a playable animation; resolved clip '%s' from %s." % [clip, player.get_animation_list()]
	duration = player.get_animation(clip).length
	if not is_finite(duration) or duration <= 0.0:
		return "The animation must have a finite, positive duration."
	player.play(clip)
	var nodes := scene.find_children("*", "Node", true, false)
	nodes.push_front(scene)
	for node in nodes:
		# Other scene cameras/environments or renderables would invalidate the isolated counters.
		if node is WorldEnvironment or node is Camera3D or (node is VisualInstance3D and not node is MeshInstance3D):
			return "Unexpected imported render contributor: " + str(node.name)
		if not node is MeshInstance3D or not node.is_visible_in_tree():
			continue
		var mesh := node as MeshInstance3D
		var source := mesh.mesh as ArrayMesh
		if source == null or mesh.visibility_range_begin != 0.0 or mesh.visibility_range_end != 0.0:
			return "Expected visible ArrayMesh without manual distance visibility ranges."
		var path := scene.get_path_to(mesh)
		mesh_paths.append(path)
		mesh_resources.append(source)
		var skeleton: Skeleton3D
		var binds := PackedInt32Array()
		var used := {}
		if mesh.skin != null:
			skeleton = mesh.get_node_or_null(mesh.skeleton) as Skeleton3D
			if skeleton == null or mesh.skin.get_bind_count() == 0:
				return "A skinned mesh lacks its skeleton or bind table."
			var skeleton_path := scene.get_path_to(skeleton)
			if not weighted.has(skeleton_path):
				weighted[skeleton_path] = {}
			used = weighted[skeleton_path]
			for i in mesh.skin.get_bind_count():
				var bind_name := mesh.skin.get_bind_name(i)
				binds.append(skeleton.find_bone(bind_name) if not bind_name.is_empty() else mesh.skin.get_bind_bone(i))
		for i in source.get_surface_count():
			var raw := RenderingServer.mesh_get_surface(source.get_rid(), i)
			var vertices: int = raw.get("vertex_count", 0)
			var indices: int = raw.get("index_count", 0)
			var count := indices if indices > 0 else vertices
			if source.surface_get_primitive_type(i) != Mesh.PRIMITIVE_TRIANGLES or count <= 0 or count % 3 != 0:
				return "The asset must have valid triangle-list surfaces."
			var levels: Array[Dictionary] = []
			var stride := RenderingServer.mesh_surface_get_format_index_stride(raw["format"], vertices)
			for level: Dictionary in raw.get("lods", []):
				var index_bytes: int = level["index_data"].size()
				if stride not in [2, 4] or index_bytes <= 0 or index_bytes % (3 * stride) != 0 or index_bytes >= count * stride:
					return "Godot returned an invalid generated LOD index buffer."
				levels.append({"triangles": int(float(index_bytes) / (3 * stride)), "edgeLength": level["edge_length"]})
			var triangles := int(float(count) / 3)
			surfaces.append({"meshPath": str(path), "surface": i, "baseTriangles": triangles, "lods": levels})
			base_triangles += triangles
			lod_surfaces += int(not levels.is_empty())
			if skeleton != null and not _collect_weights(source.surface_get_arrays(i), binds, skeleton.get_bone_count(), used):
				return "A skinned surface lacks usable weighted vertices."
	if lod_surfaces == 0 or _weighted_count() == 0:
		return "The asset must contain native generated LODs and weighted skeletal animation."
	return ""

func _collect_weights(arrays: Array, binds: PackedInt32Array, bone_count: int, used: Dictionary) -> bool:
	if not arrays[Mesh.ARRAY_BONES] is PackedInt32Array or not arrays[Mesh.ARRAY_WEIGHTS] is PackedFloat32Array:
		return false
	var indices: PackedInt32Array = arrays[Mesh.ARRAY_BONES]
	var weights: PackedFloat32Array = arrays[Mesh.ARRAY_WEIGHTS]
	if indices.size() != weights.size():
		return false
	var found := false
	for i in weights.size():
		if weights[i] <= 0.0:
			continue
		var bind := indices[i]
		if bind < 0 or bind >= binds.size() or binds[bind] < 0 or binds[bind] >= bone_count:
			return false
		used[binds[bind]] = true
		found = true
	return found

func _weighted_count() -> int:
	var total := 0
	for bones in weighted.values():
		total += bones.size()
	return total

func _sample_bounds() -> bool:
	var first := true
	var scene: Node3D = actors[0]["scene"]
	var player: AnimationPlayer = actors[0]["player"]
	var baked := ArrayMesh.new()
	for step in 12:
		player.seek(duration * step / 12.0, true, true)
		await RenderingServer.frame_post_draw
		for path in mesh_paths:
			var mesh := scene.get_node(path) as MeshInstance3D
			var local := mesh.get_aabb()
			if mesh.skin != null:
				var posed := mesh.bake_mesh_from_current_skeleton_pose(baked)
				if posed == null or posed.get_surface_count() == 0:
					return false
				local = posed.get_aabb()
			var bounds := mesh.global_transform * local
			if not bounds.is_finite() or not bounds.has_surface():
				return false
			source_bounds = bounds if first else source_bounds.merge(bounds)
			first = false
	return source_bounds.size.y > 0.0

func _place(maximum: int) -> void:
	columns = mini(12, maximum)
	var height := source_bounds.size.y
	column_spacing = maxf(1.12 * height, 1.25 * source_bounds.size.x)
	row_spacing = maxf(2.5 * height, 1.25 * source_bounds.size.z)
	for i in maximum:
		@warning_ignore("integer_division")
		var row := i / columns
		placements.append(Vector3(((i % columns) - (columns - 1) * 0.5) * column_spacing, 0.0, -row * row_spacing))
	camera_target = source_bounds.get_center() + placements.back() * Vector3(0.0, 0.0, 0.38)
	var pitch := deg_to_rad(PITCH)
	var backwards := Vector3(0.0, sin(pitch), cos(pitch))
	var up := backwards.cross(Vector3.RIGHT)
	var tan_y := tan(deg_to_rad(FOV * 0.5)) * 0.9
	var tan_x := tan_y * viewport.size.x / viewport.size.y
	var distance := 0.0
	for position in placements:
		for corner in 8:
			var offset := position + source_bounds.get_endpoint(corner) - camera_target
			var room := maxf(13.0 * height, maxf(absf(offset.x) / tan_x, absf(offset.dot(up)) / tan_y))
			distance = maxf(distance, offset.dot(backwards) + room)
	camera.position = camera_target + backwards * distance
	camera.look_at(camera_target, Vector3.UP)
	camera.near = height * 0.1
	camera.far = distance - placements.back().z + 4.0 * height

func _phase_seconds(actor: Dictionary, tick: int) -> float:
	return fposmod(actor["phase"] * duration + tick * STEP * actor["speed"], duration)

func _verify_motion(actor: Dictionary) -> bool:
	var scene: Node3D = actor["scene"]
	var player: AnimationPlayer = actor["player"]
	player.play(clip)
	player.seek(_phase_seconds(actor, 0), true, true)
	var baseline: Array[Transform3D] = []
	var witnesses: Array[Array] = []
	for path in weighted:
		var skeleton := scene.get_node(path) as Skeleton3D
		for bone: int in weighted[path]:
			var before := skeleton.get_bone_global_pose(bone)
			if not before.is_finite():
				return false
			witnesses.append([skeleton, bone])
			baseline.append(before)
	for tick in [1, 5, 11, 19]:
		player.seek(_phase_seconds(actor, tick), true, true)
		for i in witnesses.size():
			var after: Transform3D = witnesses[i][0].get_bone_global_pose(witnesses[i][1])
			if after.is_finite() and not after.is_equal_approx(baseline[i]):
				return true
	return false

func _activate(count: int) -> void:
	for i in actors.size():
		actors[i]["anchor"].visible = i < count

func _pose(count: int, tick: int) -> void:
	for i in count:
		var actor := actors[i]
		actor["player"].seek(_phase_seconds(actor, tick), true, true)

func _placement(count: int) -> Dictionary:
	var distances := Vector2(INF, 0.0)
	var px := Vector2(INF, 0.0)
	var screen := Rect2(Vector2.ZERO, Vector2(viewport.size))
	var instances: Array[Dictionary] = []
	for i in count:
		var position := placements[i]
		var center := position + source_bounds.get_center()
		var distance := center.distance_to(camera.position)
		distances = Vector2(minf(distances.x, distance), maxf(distances.y, distance))
		var projection := Rect2(camera.unproject_position(position + source_bounds.position), Vector2.ZERO)
		for corner in range(1, 8):
			var point := position + source_bounds.get_endpoint(corner)
			if camera.is_position_behind(point):
				return _error("An animated framing envelope is behind the camera.")
			projection = projection.expand(camera.unproject_position(point))
		if not screen.encloses(projection):
			return _error("An animated framing envelope extends beyond the viewport.")
		px = Vector2(minf(px.x, projection.size.y), maxf(px.y, projection.size.y))
		instances.append({"index": i, "offset": _xyz(position), "startPhaseFraction": actors[i]["phase"],
			"speed": actors[i]["speed"], "cameraDistance": distance, "projectedHeightPx": projection.size.y})
	return {"layout": "nested row-major grid on X/Z plane", "columns": columns,
		"columnSpacing": column_spacing, "rowSpacing": row_spacing,
		"cameraDistanceRange": [distances.x, distances.y], "projectedHeightPxRange": [px.x, px.y],
		"boundsPoseSamples": 12, "instances": instances}

func _scenario(count: int, config: Dictionary) -> Dictionary:
	var placement := _placement(count)
	if placement.has("error"):
		return placement
	_activate(count)
	var runs := [[], [], []]
	var pooled := [PackedInt64Array(), PackedInt64Array(), PackedInt64Array()]
	var reference: Array[PackedInt64Array] = [PackedInt64Array(), PackedInt64Array(), PackedInt64Array()]
	var frames := int(config["frames"])
	var submitted := count * surfaces.size()
	for round_index in int(config["repeats"]):
		for slot in MODES.size():
			var mode: int = ORDERS[round_index][slot]
			var run := await _measure(count, mode, int(config["warmup"]), frames)
			if run.has("error"):
				return run
			var primitives: PackedInt64Array = run["primitives"]
			if reference[mode].is_empty():
				reference[mode] = primitives
			elif reference[mode] != primitives:
				return _error("Primitive sequence changed across repeated runs for %s / %s." % [count, MODES[mode]])
			var intervals: PackedInt64Array = run["intervals"]
			pooled[mode].append_array(intervals)
			var summary := _stats(intervals, int(run["elapsedUsec"]))
			summary.merge({"round": round_index + 1, "slot": slot + 1})
			runs[mode].append(summary)
	var base := count * base_triangles
	for frame in frames:
		if reference[0][frame] != base or reference[1][frame] >= base or reference[2][frame] >= reference[1][frame]:
			return _error("Expected complete LOD-off geometry and per-frame primitive reductions at both thresholds; population %s, frame %s: %s, %s, %s (base %s)." %
				[count, frame, reference[0][frame], reference[1][frame], reference[2][frame], base])
	var modes: Array[Dictionary] = []
	for mode in MODES.size():
		var intervals: PackedInt64Array = pooled[mode]
		var elapsed := 0
		for interval in intervals:
			elapsed += interval
		var summary := _stats(intervals, elapsed)
		var primitives := _primitive_stats(reference[mode])
		var base_fps: float = summary["fps"] if mode == 0 else modes[0]["fps"]
		summary.merge({"id": MODES[mode], "thresholdPixels": THRESHOLDS[mode],
			"visiblePrimitives": primitives[0], "visiblePrimitivesMin": primitives[1], "visiblePrimitivesMax": primitives[2],
			"drawCalls": submitted, "visibleObjects": submitted,
			"fpsGainPercent": (summary["fps"] / base_fps - 1.0) * 100.0,
			"primitiveReductionPercent": (1.0 - primitives[0] / base) * 100.0, "runs": runs[mode],
			"pairedFpsGainPercent": _paired_gain(runs[0], runs[mode])})
		modes.append(summary)
	return {"count": count, "placement": placement, "modes": modes,
		"validation": {"motionInstances": count, "drawCallParity": true, "allVisible": true,
			"expectedVisibleSurfaces": submitted, "stableSubmissionCounters": true, "repeatablePrimitiveSequence": true,
			"basePrimitiveParity": true, "strictPrimitiveReduction": true}}

func _paired_gain(baseline: Array, candidate: Array) -> Dictionary:
	var gains: Array[float] = []
	var faster := 0
	var slower := 0
	for i in baseline.size():
		var gain: float = (candidate[i]["fps"] / baseline[i]["fps"] - 1.0) * 100.0
		gains.append(gain)
		faster += int(gain > 0.0)
		slower += int(gain < 0.0)
	return {"percentByRound": gains, "min": gains.min(), "max": gains.max(),
		"fasterRounds": faster, "slowerRounds": slower}

func _primitive_stats(primitives: PackedInt64Array) -> Array:
	var least := primitives[0]
	var most := least
	var sum := 0
	for count in primitives:
		least = mini(least, count)
		most = maxi(most, count)
		sum += count
	return [float(sum) / primitives.size(), least, most]

func _measure(count: int, mode: int, warmup: int, frames: int) -> Dictionary:
	viewport.mesh_lod_threshold = THRESHOLDS[mode]
	_pose(count, 0)
	await _settle()
	for tick in range(1, warmup + 1):
		_pose(count, tick)
		await RenderingServer.frame_post_draw
	var expected_surfaces := count * surfaces.size()
	var primitives := PackedInt64Array()
	primitives.resize(frames)
	var intervals := PackedInt64Array()
	intervals.resize(frames)
	var start := Time.get_ticks_usec()
	var previous := start
	for frame in frames:
		_pose(count, warmup + frame + 1)
		await RenderingServer.frame_post_draw
		var now := Time.get_ticks_usec()
		intervals[frame] = now - previous
		previous = now
		var observed := _counters()
		if observed[0] <= 0 or observed[1] != expected_surfaces or observed[2] != expected_surfaces:
			return _error("Population %s / %s / frame %s did not submit all %s surfaces: %s." %
				[count, MODES[mode], frame, expected_surfaces, observed])
		primitives[frame] = observed[0]
	for i in count:
		var player: AnimationPlayer = actors[i]["player"]
		if not is_equal_approx(player.current_animation_position, _phase_seconds(actors[i], warmup + frames)):
			return _error("Instance %s ended the measured run outside its expected animation phase." % i)
	return {"primitives": primitives, "intervals": intervals, "elapsedUsec": previous - start}

func _stats(intervals: PackedInt64Array, elapsed: int) -> Dictionary:
	intervals.sort()
	var n := intervals.size()
	@warning_ignore("integer_division")
	var middle := n / 2
	var median := float(intervals[middle]) if n % 2 else (intervals[middle - 1] + intervals[middle]) * 0.5
	return {"frames": n, "elapsedMs": elapsed / 1000.0, "frameMsMedian": median / 1000.0,
		"frameMsP95": intervals[ceili(n * 0.95) - 1] / 1000.0, "fps": n * 1_000_000.0 / elapsed}

func _capture(count: int) -> bool:
	_activate(count)
	_pose(count, 20)
	for mode in MODES.size():
		viewport.mesh_lod_threshold = THRESHOLDS[mode]
		await _settle()
		var image := viewport.get_texture().get_image()
		if image == null or image.is_empty() or image.get_size() != viewport.size \
				or image.save_png("res://%s-%s.png" % [count, MODES[mode]]) != OK:
			return false
	return true

func _settle() -> void:
	await RenderingServer.frame_post_draw
	await RenderingServer.frame_post_draw

func _counters() -> Array[int]:
	return [viewport.get_render_info(Viewport.RENDER_INFO_TYPE_VISIBLE, Viewport.RENDER_INFO_PRIMITIVES_IN_FRAME),
		viewport.get_render_info(Viewport.RENDER_INFO_TYPE_VISIBLE, Viewport.RENDER_INFO_DRAW_CALLS_IN_FRAME),
		viewport.get_render_info(Viewport.RENDER_INFO_TYPE_VISIBLE, Viewport.RENDER_INFO_OBJECTS_IN_FRAME)]

func _order_names(repeats: int) -> Array:
	var result := []
	for round_index in repeats:
		var names := []
		for mode in ORDERS[round_index]:
			names.append(MODES[mode])
		result.append(names)
	return result

func _xyz(value: Vector3) -> Array[float]:
	return [value.x, value.y, value.z]

func _error(message: String) -> Dictionary:
	return {"error": message}

func _fail(message: String) -> void:
	printerr("FORGE_CROWD_ERROR: " + message)
	quit(1)
