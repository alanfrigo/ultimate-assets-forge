extends SceneTree

const REPORT_PREFIX := "FORGE_ENGINE_MEASUREMENT "
const BACKGROUND := Color("#202936")
const AMBIENT_COLOR := Color("#d4e2f5")
const AMBIENT_ENERGY := 0.55
const KEY_ROTATION := Vector3(-38.0, 35.0, 0.0)
const KEY_COLOR := Color("#fff3e6")
const KEY_ENERGY := 1.15
const FILL_ROTATION := Vector3(-24.0, -135.0, 0.0)
const FILL_COLOR := Color("#c6deff")
const FILL_ENERGY := 0.65
const VIEW_AZIMUTH := 35.0
const VIEW_ELEVATION := 16.0
const FRAME_PADDING := 1.15
const CAPTURE_VIEWS := {"three-quarter": VIEW_AZIMUTH, "profile": 105.0, "reverse": 215.0}

var viewport := SubViewport.new()
var stage := Node3D.new()
var camera := Camera3D.new()

func _initialize() -> void:
	_run.call_deferred()

func _run() -> void:
	var args := OS.get_cmdline_user_args()
	if (args.size() != 6 and args.size() != 7) or args[0] not in ["sample", "capture", "plan"]:
		_fail("Launch this project through tools/measure-engine.mjs.")
		return
	if DisplayServer.get_name() == "headless":
		_fail("A graphical Godot display and renderer are required; headless counters are dummy values.")
		return
	_setup(Vector2i(args[2].to_int(), args[3].to_int()))
	if args[0] == "plan":
		var request: Dictionary = JSON.parse_string(args[5])
		var preflight := await _plan([args[1], args[4]], request)
		if preflight.has("error"):
			_fail(preflight["error"])
		else:
			_emit(preflight)
		return
	var animation: Dictionary = JSON.parse_string(args[6]) if args.size() == 7 else {}
	if args[0] == "capture":
		_emit(await _capture(args[1], args[4], args[5], animation))
		return

	var warmup := args[4].to_int()
	var frames := args[5].to_int()
	var animated := not animation.is_empty()
	if animated:
		_set_view(_read_bounds(animation["measurementBounds"]), VIEW_AZIMUTH)
	var baseline := await _sample(warmup, frames)
	var asset := _load_asset(args[1], animation.get("clip", ""), animation.get("offsets", []))
	if asset.has("error"):
		_fail(asset["error"])
		return
	var bounds: AABB = _read_bounds(animation["measurementBounds"]) if animated else asset["bounds"]
	_set_view(bounds, VIEW_AZIMUTH)
	var loaded := await _sample(warmup, frames, asset["actors"], animation)
	var report := {
		"engine": _engine(),
		"stage": _stage_config(),
		"inventory": asset["inventory"],
		"camera": _camera_config(bounds),
		"loadPackedSceneMs": asset["loadPackedSceneMs"],
		"instantiateMs": asset["instantiateMs"],
		"baseline": baseline,
		"loaded": loaded,
	}
	if animated:
		report["animation"] = loaded["motion"]
		report["animation"]["expectedVisibleTriangles"] = asset["inventory"]["triangles"] * animation["instances"]
		loaded.erase("motion")
	_emit(report)

func _setup(size: Vector2i) -> void:
	Engine.max_fps = 0
	OS.low_processor_usage_mode = false
	DisplayServer.window_set_vsync_mode(DisplayServer.VSYNC_DISABLED)
	root.title = "Forge Engine Measurement (offscreen viewport)"
	root.disable_3d = true
	viewport.size = size
	viewport.own_world_3d = true
	viewport.render_target_update_mode = SubViewport.UPDATE_ALWAYS
	viewport.msaa_3d = Viewport.MSAA_DISABLED
	viewport.mesh_lod_threshold = 0.0
	root.add_child(viewport)
	viewport.add_child(stage)

	var world := WorldEnvironment.new()
	var environment := Environment.new()
	environment.background_mode = Environment.BG_COLOR
	environment.background_color = BACKGROUND
	environment.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	environment.ambient_light_color = AMBIENT_COLOR
	environment.ambient_light_energy = AMBIENT_ENERGY
	world.environment = environment
	stage.add_child(world)
	_add_light(KEY_ROTATION, KEY_COLOR, KEY_ENERGY)
	_add_light(FILL_ROTATION, FILL_COLOR, FILL_ENERGY)
	camera.projection = Camera3D.PROJECTION_ORTHOGONAL
	camera.keep_aspect = Camera3D.KEEP_HEIGHT
	stage.add_child(camera)
	camera.make_current()
	_set_view(AABB(Vector3(-0.5, -0.5, -0.5), Vector3.ONE), VIEW_AZIMUTH)

func _add_light(angles: Vector3, color: Color, energy: float) -> void:
	var light := DirectionalLight3D.new()
	light.rotation_degrees = angles
	light.light_color = color
	light.light_energy = energy
	light.shadow_enabled = false
	stage.add_child(light)

func _set_view(bounds: AABB, azimuth: float) -> void:
	var center := bounds.get_center()
	var radius := maxf(bounds.size.length() * 0.5, 0.01)
	var yaw := deg_to_rad(azimuth)
	var pitch := deg_to_rad(VIEW_ELEVATION)
	var direction := Vector3(sin(yaw) * cos(pitch), sin(pitch), cos(yaw) * cos(pitch))
	camera.size = 2.0 * radius * FRAME_PADDING * maxf(1.0, float(viewport.size.y) / viewport.size.x)
	camera.near = 1.5 * radius
	camera.far = 4.5 * radius
	camera.position = center + direction * (3.0 * radius)
	camera.look_at(center, Vector3.UP)

func _camera_config(bounds: AABB) -> Dictionary:
	return {"center": _xyz(bounds.get_center()), "orthographicSize": camera.size, "near": camera.near, "far": camera.far}

func _spawn(packed: PackedScene, clip: String, offset: Variant) -> Dictionary:
	var started := Time.get_ticks_usec()
	var scene := packed.instantiate()
	var instantiate_ms := (Time.get_ticks_usec() - started) / 1000.0
	var nodes := scene.find_children("*", "Node", true, false)
	nodes.push_front(scene)
	var animations: Array[String] = []
	var player: AnimationPlayer
	var imported_clip := ""
	for node in nodes:
		if node is Light3D:
			node.hide()
		elif node is AnimationPlayer:
			node.autoplay = ""
			node.active = false
			for name in node.get_animation_list():
				animations.append(name)
			if not clip.is_empty():
				# The glTF importer can consume the -loop suffix in the authored clip name.
				var candidate := clip if node.has_animation(clip) else clip.trim_suffix("-loop")
				if node.has_animation(candidate):
					if player != null:
						scene.free()
						return {"error": "Multiple AnimationPlayers contain clip '%s'." % clip}
					player = node
					imported_clip = candidate
	if not clip.is_empty() and player == null:
		scene.free()
		return {"error": "Missing imported clip '%s'; available clips: %s." % [clip, ", ".join(animations)]}
	if offset == null:
		stage.add_child(scene)
	else:
		var cell := Node3D.new()
		cell.position = _vector(offset)
		stage.add_child(cell)
		cell.add_child(scene)
	if player != null:
		player.callback_mode_process = AnimationMixer.ANIMATION_CALLBACK_MODE_PROCESS_MANUAL
		player.active = true
		player.play(imported_clip, 0.0)
	return {"root": scene, "nodes": nodes, "player": player, "importedClip": imported_clip,
		"animations": animations, "instantiateMs": instantiate_ms}

func _load_asset(path: String, clip := "", offsets: Array = []) -> Dictionary:
	var load_start := Time.get_ticks_usec()
	var packed := ResourceLoader.load(path, "PackedScene") as PackedScene
	var load_ms := (Time.get_ticks_usec() - load_start) / 1000.0
	if packed == null or not packed.can_instantiate():
		return {"error": "Cannot load imported GLB as a PackedScene: " + path}
	var actor := _spawn(packed, clip, null if offsets.is_empty() else offsets[0])
	if actor.has("error"):
		return {"error": "%s %s" % [path, actor["error"]]}
	var actors: Array[Dictionary] = [actor]
	var instantiate_ms: float = actor["instantiateMs"]
	for i in range(1, offsets.size()):
		var instance := _spawn(packed, clip, offsets[i])
		if instance.has("error"):
			return {"error": "%s %s" % [path, instance["error"]]}
		actors.append(instance)
		instantiate_ms += instance["instantiateMs"]
	var nodes: Array[Node] = actor["nodes"]
	var bones := 0
	for node in nodes:
		if node is Skeleton3D:
			bones += node.get_bone_count()

	var bounds := AABB()
	var actor_offset := Vector3.ZERO if offsets.is_empty() else _vector(offsets[0])
	var meshes: Array[MeshInstance3D] = []
	var skinned_instances := 0
	var surfaces := 0
	var vertices := 0
	var triangles := 0
	var materials := {}
	var textures := {}
	for node in nodes:
		var instance := node as MeshInstance3D
		if instance == null or not instance.is_visible_in_tree():
			continue
		var mesh := instance.mesh as ArrayMesh
		if mesh == null or mesh.get_surface_count() == 0:
			continue
		var world_bounds := instance.global_transform * instance.get_aabb()
		world_bounds.position -= actor_offset
		bounds = world_bounds if meshes.is_empty() else bounds.merge(world_bounds)
		meshes.append(instance)
		skinned_instances += int(instance.skin != null)
		for surface in mesh.get_surface_count():
			var vertex_count := mesh.surface_get_array_len(surface)
			var index_count := mesh.surface_get_array_index_len(surface)
			surfaces += 1
			vertices += vertex_count
			if mesh.surface_get_primitive_type(surface) == Mesh.PRIMITIVE_TRIANGLES:
				triangles += floori((index_count if index_count > 0 else vertex_count) / 3.0)
			var material := instance.get_active_material(surface)
			if material != null and not materials.has(material.get_instance_id()):
				materials[material.get_instance_id()] = true
				if material is BaseMaterial3D:
					_record_textures(material, textures)
	if triangles == 0 or not bounds.is_finite() or not is_finite(bounds.size.length()) or bounds.size.length() <= 0.0:
		return {"error": "Imported GLB has no visible triangle mesh with finite, nonempty bounds: " + path}
	return {
		"bounds": bounds,
		"actors": actors,
		"meshes": meshes,
		"loadPackedSceneMs": load_ms,
		"instantiateMs": instantiate_ms,
		"inventory": {
			"nodes": nodes.size(), "meshInstances": meshes.size(), "surfaces": surfaces,
			"vertices": vertices, "triangles": triangles, "materials": materials.size(),
			"skinnedInstances": skinned_instances, "bones": bones, "animations": actor["animations"],
			"bounds": _bounds_json(bounds),
			"textures": textures.values(),
		},
	}

func _plan(paths: Array[String], request: Dictionary) -> Dictionary:
	var assets: Array[Dictionary] = []
	var duration := INF
	for path in paths:
		var asset := _load_asset(path, request["clip"])
		if asset.has("error"):
			return asset
		var player: AnimationPlayer = asset["actors"][0]["player"]
		var seconds := player.get_animation(asset["actors"][0]["importedClip"]).length
		if not is_finite(seconds) or seconds <= 0.0:
			return {"error": "%s has a nonpositive or nonfinite duration for clip '%s'." % [path, request["clip"]]}
		asset["clipSeconds"] = seconds
		duration = minf(duration, seconds)
		assets.append(asset)
	var capture_time: Variant = request["captureTimeSeconds"]
	if request["capture"] and capture_time == null:
		capture_time = duration * 0.25
	if capture_time != null and capture_time >= duration:
		return {"error": "--pose-time must be less than the common clip duration (%s seconds)." % duration}
	var steps := int(request["poseSteps"])
	var common_bounds: AABB = assets[0]["bounds"].merge(assets[1]["bounds"])
	var findings: Array[Dictionary] = []
	for i in assets.size():
		var finding := await _sweep(assets[i], duration, steps, capture_time)
		if finding.has("error"):
			return {"error": "%s: %s" % [paths[i], finding["error"]]}
		common_bounds = common_bounds.merge(finding["bounds"])
		finding["bounds"] = _bounds_json(finding["bounds"])
		findings.append(finding)
		var scene: Node = assets[i]["actors"][0]["root"]
		scene.free()
	var grid := _layout(common_bounds, int(request["instances"]))
	return {"assets": findings, "plan": {
		"clip": request["clip"], "instances": request["instances"], "poseSteps": steps,
		"durationSeconds": duration, "captureTimeSeconds": capture_time, "actorBounds": _bounds_json(common_bounds),
		"offsets": grid["offsets"], "measurementBounds": _bounds_json(grid["bounds"]),
	}}

func _sweep(asset: Dictionary, duration: float, steps: int, capture_time: Variant) -> Dictionary:
	var actor: Dictionary = asset["actors"][0]
	var player: AnimationPlayer = actor["player"]
	var scene: Node = actor["root"]
	var meshes: Array[MeshInstance3D] = asset["meshes"]
	var weighted_bones := {}
	var skins := {}
	var binds := 0
	for mesh in meshes:
		var skin := mesh.skin
		if skin == null:
			continue
		var rig := mesh.get_node_or_null(mesh.skeleton) as Skeleton3D
		if rig == null or skin.get_bind_count() == 0:
			return {"error": "A visible skin is not bound to a skeleton."}
		if not skins.has(skin):
			skins[skin] = true
			binds += skin.get_bind_count()
		if not weighted_bones.has(rig):
			weighted_bones[rig] = {}
		var used: Dictionary = weighted_bones[rig]
		var source := mesh.mesh as ArrayMesh
		for surface in source.get_surface_count():
			var format := source.surface_get_format(surface)
			if not (format & Mesh.ARRAY_FORMAT_BONES) or not (format & Mesh.ARRAY_FORMAT_WEIGHTS):
				return {"error": "A visible skin surface has no bone indices or weights."}
			var arrays := source.surface_get_arrays(surface)
			var joints: PackedInt32Array = arrays[Mesh.ARRAY_BONES]
			var weights: PackedFloat32Array = arrays[Mesh.ARRAY_WEIGHTS]
			for j in joints.size():
				if weights[j] <= 0.0:
					continue
				var bind_name := skin.get_bind_name(joints[j])
				var bone := rig.find_bone(bind_name) if not bind_name.is_empty() else skin.get_bind_bone(joints[j])
				if bone < 0 or bone >= rig.get_bone_count():
					return {"error": "A weighted skin bind does not resolve to a skeleton bone."}
				used[bone] = true
	if weighted_bones.is_empty():
		return {"error": "Animated measurement requires a visible skinned mesh."}
	var bounds: AABB = asset["bounds"]
	var witness := {}
	var first_poses := {}
	var baked := ArrayMesh.new()
	for step in steps + int(capture_time != null):
		var time := float(capture_time) if step == steps else _pose_seconds(step, duration, steps)
		player.seek(time, true, true)
		await RenderingServer.frame_post_draw
		for mesh in meshes:
			var mesh_bounds := mesh.get_aabb()
			if mesh.skin != null:
				var posed := mesh.bake_mesh_from_current_skeleton_pose(baked)
				if posed == null or posed.get_surface_count() == 0:
					return {"error": "Could not bake the imported skin for camera framing: " + str(mesh.name)}
				mesh_bounds = posed.get_aabb()
			bounds = bounds.merge(mesh.global_transform * mesh_bounds)
		if step == steps or not witness.is_empty():
			continue
		for key in weighted_bones:
			var rig: Skeleton3D = key
			if step == 0:
				var poses := {}
				for bone in weighted_bones[rig]:
					poses[bone] = rig.get_bone_global_pose(bone)
				first_poses[rig] = poses
				continue
			for bone in weighted_bones[rig]:
				var before: Transform3D = first_poses[rig][bone]
				if not before.is_equal_approx(rig.get_bone_global_pose(bone)):
					witness = {"skeletonPath": str(scene.get_path_to(rig)), "boneIndex": bone,
						"bone": String(rig.get_bone_name(bone)), "sampleFrame": step}
					break
			if not witness.is_empty():
				break
	if witness.is_empty():
		return {"error": "No weighted bone moved across the sampled clip poses. Select a moving clip or more frames."}
	if not bounds.is_finite() or not is_finite(bounds.size.length()):
		return {"error": "Imported clip produced nonfinite animated bounds."}
	return {"bounds": bounds, "clipSeconds": asset["clipSeconds"], "witness": witness,
		"skin": {"skeletons": weighted_bones.size(), "skinnedMeshInstances": asset["inventory"]["skinnedInstances"],
			"bones": asset["inventory"]["bones"], "skinResources": skins.size(), "skinBinds": binds}}

func _layout(bounds: AABB, instances: int) -> Dictionary:
	_set_view(bounds, VIEW_AZIMUTH)
	var screen_bounds := Transform3D(camera.basis.transposed(), Vector3.ZERO) * bounds
	var spacing := Vector2(maxf(screen_bounds.size.x, 0.01), maxf(screen_bounds.size.y, 0.01)) * 1.1
	var aspect := float(viewport.size.x) / viewport.size.y
	var columns := clampi(ceili(sqrt(instances * aspect * spacing.y / spacing.x)), 1, instances)
	var rows := ceili(float(instances) / columns)
	var offsets: Array[Array] = []
	var union := AABB()
	for i in instances:
		var row := floori(float(i) / columns)
		var row_width := mini(columns, instances - row * columns)
		var x := (i % columns - (row_width - 1) * 0.5) * spacing.x
		var y := ((rows - 1) * 0.5 - row) * spacing.y
		var offset := camera.basis.x * x + camera.basis.y * y
		offsets.append(_xyz(offset))
		var cell := AABB(bounds.position + offset, bounds.size)
		union = cell if i == 0 else union.merge(cell)
	return {"offsets": offsets, "bounds": union}

func _pose_seconds(frame: int, duration: float, steps: int) -> float:
	return (frame % steps) * duration / steps

func _seek(players: Array[AnimationPlayer], seconds: float) -> void:
	for player in players:
		player.seek(seconds, true, true)

func _pose_json(pose: Transform3D) -> Dictionary:
	return {"origin": _xyz(pose.origin), "basis": [_xyz(pose.basis.x), _xyz(pose.basis.y), _xyz(pose.basis.z)]}

func _record_textures(material: BaseMaterial3D, textures: Dictionary) -> void:
	var slots := {
		"albedo": material.albedo_texture, "metallic": material.metallic_texture,
		"roughness": material.roughness_texture, "normal": material.normal_texture,
		"ambientOcclusion": material.ao_texture, "emission": material.emission_texture,
	}
	for role in slots:
		var texture := slots[role] as Texture2D
		if texture == null:
			continue
		var id := texture.get_instance_id()
		if not textures.has(id):
			textures[id] = {"width": texture.get_width(), "height": texture.get_height(), "roles": []}
		var roles: Array = textures[id]["roles"]
		if role not in roles:
			roles.append(role)

func _sample(warmup: int, count: int, actors: Array[Dictionary] = [], animation: Dictionary = {}) -> Dictionary:
	var animated := not animation.is_empty()
	var players: Array[AnimationPlayer] = []
	var rigs: Array[Skeleton3D] = []
	var witness: Dictionary = animation.get("witness", {})
	var steps := int(animation.get("poseSteps", 0))
	var duration := float(animation.get("durationSeconds", 0.0))
	var witness_frame := int(witness.get("sampleFrame", -1))
	var bone := int(witness.get("boneIndex", -1))
	if animated:
		for actor in actors:
			var scene: Node = actor["root"]
			players.append(actor["player"])
			rigs.append(scene.get_node(witness["skeletonPath"]) as Skeleton3D)
	var first_poses: Array[Transform3D] = []
	var later_pose := Transform3D.IDENTITY
	var moved := 0
	for frame in warmup:
		if animated:
			_seek(players, _pose_seconds(frame, duration, steps))
		await RenderingServer.frame_post_draw
	var samples: Array[Array] = []
	samples.resize(count)
	var previous := Time.get_ticks_usec()
	for frame in count:
		if animated:
			_seek(players, _pose_seconds(frame, duration, steps))
		await RenderingServer.frame_post_draw
		var now := Time.get_ticks_usec()
		samples[frame] = [
			(now - previous) / 1000.0,
			viewport.get_render_info(Viewport.RENDER_INFO_TYPE_VISIBLE, Viewport.RENDER_INFO_DRAW_CALLS_IN_FRAME),
			viewport.get_render_info(Viewport.RENDER_INFO_TYPE_VISIBLE, Viewport.RENDER_INFO_PRIMITIVES_IN_FRAME),
			viewport.get_render_info(Viewport.RENDER_INFO_TYPE_VISIBLE, Viewport.RENDER_INFO_OBJECTS_IN_FRAME),
		]
		previous = now
		if animated and frame == 0:
			for rig in rigs:
				first_poses.append(rig.get_bone_global_pose(bone))
		elif frame == witness_frame:
			for i in rigs.size():
				var pose := rigs[i].get_bone_global_pose(bone)
				moved += int(not first_poses[i].is_equal_approx(pose))
				if i == 0:
					later_pose = pose
	var result := {"frames": samples, "memory": {
		"videoBytes": RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_VIDEO_MEM_USED),
		"textureBytes": RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TEXTURE_MEM_USED),
		"bufferBytes": RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_BUFFER_MEM_USED),
		"staticBytes": int(Performance.get_monitor(Performance.MEMORY_STATIC)),
	}}
	if animated:
		result["motion"] = {"clip": animation["clip"], "instances": actors.size(),
			"actorsWithSampledBoneMovement": moved, "bone": witness["bone"], "sampleFrames": [0, witness_frame],
			"sampleTimesSeconds": [0.0, _pose_seconds(witness_frame, duration, steps)],
			"firstActorPoses": [_pose_json(first_poses[0]), _pose_json(later_pose)]}
	return result

func _engine() -> Dictionary:
	return {
		"version": Engine.get_version_info()["string"],
		"platform": OS.get_name(), "processor": OS.get_processor_name(),
		"displayServer": DisplayServer.get_name(),
		"renderer": RenderingServer.get_current_rendering_method(),
		"driver": RenderingServer.get_current_rendering_driver_name(),
		"adapter": RenderingServer.get_video_adapter_name(),
		"adapterVendor": RenderingServer.get_video_adapter_vendor(),
		"adapterApiVersion": RenderingServer.get_video_adapter_api_version(),
		"vsyncMode": DisplayServer.window_get_vsync_mode(), "maxFps": Engine.max_fps,
	}

func _stage_config() -> Dictionary:
	return {
		"viewport": [viewport.size.x, viewport.size.y], "msaa": "disabled", "meshLodThreshold": viewport.mesh_lod_threshold,
		"camera": {"projection": "orthographic", "azimuthDegrees": VIEW_AZIMUTH,
			"elevationDegrees": VIEW_ELEVATION, "boundingSpherePadding": FRAME_PADDING},
		"backgroundColor": BACKGROUND.to_html(false),
		"ambient": {"color": AMBIENT_COLOR.to_html(false), "energy": AMBIENT_ENERGY},
		"directionalLights": [
			{"rotationDegrees": _xyz(KEY_ROTATION), "color": KEY_COLOR.to_html(false), "energy": KEY_ENERGY},
			{"rotationDegrees": _xyz(FILL_ROTATION), "color": FILL_COLOR.to_html(false), "energy": FILL_ENERGY},
		],
		"shadows": false,
	}

func _capture(path: String, directory: String, label: String, animation: Dictionary) -> Dictionary:
	await RenderingServer.frame_post_draw
	await RenderingServer.frame_post_draw
	var blank := viewport.get_texture().get_image()
	if not _valid_image(blank):
		return {"status": "unavailable", "errors": ["No native viewport background readback at requested size."]}
	var asset := _load_asset(path, animation.get("clip", ""))
	if asset.has("error"):
		return {"status": "unavailable", "errors": [asset["error"]]}
	var animated := not animation.is_empty()
	var bounds: AABB = _read_bounds(animation["actorBounds"]) if animated else asset["bounds"]
	var proof := {}
	if animated:
		var actor: Dictionary = asset["actors"][0]
		var player: AnimationPlayer = actor["player"]
		var scene: Node = actor["root"]
		var witness: Dictionary = animation["witness"]
		var rig := scene.get_node(witness["skeletonPath"]) as Skeleton3D
		var time := float(animation["captureTimeSeconds"])
		player.seek(time, true, true)
		proof = {"clip": animation["clip"], "timeSeconds": time, "bone": witness["bone"],
			"bonePose": _pose_json(rig.get_bone_global_pose(int(witness["boneIndex"])))}
	var size := viewport.size
	var scale := minf(1.0, minf(320.0 / size.x, 240.0 / size.y))
	var tile := Vector2i(maxi(1, roundi(size.x * scale)), maxi(1, roundi(size.y * scale)))
	var sheet := Image.create_empty(tile.x * CAPTURE_VIEWS.size(), tile.y, false, Image.FORMAT_RGB8)
	sheet.fill(BACKGROUND)
	var views: Array[Dictionary] = []
	var errors: Array[String] = []
	var column := 0
	for angle in CAPTURE_VIEWS:
		var azimuth: float = CAPTURE_VIEWS[angle]
		var tile_column := column
		column += 1
		_set_view(bounds, azimuth)
		await RenderingServer.frame_post_draw
		await RenderingServer.frame_post_draw
		var image := viewport.get_texture().get_image()
		if not _valid_image(image):
			errors.append("%s: no native viewport image at requested size" % angle)
			continue
		var changed := _changed_probes(blank, image)
		if changed < 4:
			errors.append("%s: viewport still matches the empty stage" % angle)
			continue
		var filename := "%s-%s.png" % [label, angle]
		image.convert(Image.FORMAT_RGB8)
		var save_error := image.save_png(directory.path_join(filename))
		if save_error != OK:
			errors.append("%s: %s" % [filename, error_string(save_error)])
			continue
		views.append({"angle": angle, "azimuthDegrees": azimuth, "elevationDegrees": VIEW_ELEVATION,
			"size": [size.x, size.y], "changedProbes": changed, "path": "captures/" + filename})
		if animated:
			views.back()["camera"] = _camera_config(bounds)
		if tile != size:
			image.resize(tile.x, tile.y, Image.INTERPOLATE_LANCZOS)
		sheet.blit_rect(image, Rect2i(Vector2i.ZERO, tile), Vector2i(tile_column * tile.x, 0))
	var sheet_path: Variant = null
	if views.size() == CAPTURE_VIEWS.size():
		var filename := "%s-contact-sheet.png" % label
		var save_error := sheet.save_png(directory.path_join(filename))
		if save_error == OK:
			sheet_path = "captures/" + filename
		else:
			errors.append("%s: %s" % [filename, error_string(save_error)])
	var status := "complete" if errors.is_empty() else ("unavailable" if views.is_empty() else "partial")
	var result := {"status": status, "views": views, "contactSheet": sheet_path, "errors": errors}
	if animated:
		result["pose"] = proof
	return result

func _valid_image(image: Image) -> bool:
	return image != null and not image.is_empty() and image.get_size() == viewport.size

func _changed_probes(blank: Image, image: Image) -> int:
	var changed := 0
	for row in range(1, 32):
		var y := floori(row * image.get_height() / 32.0)
		for column in range(1, 32):
			var x := floori(column * image.get_width() / 32.0)
			var before := blank.get_pixel(x, y)
			var after := image.get_pixel(x, y)
			if absf(before.r - after.r) + absf(before.g - after.g) + absf(before.b - after.b) > 0.06:
				changed += 1
	return changed

func _xyz(value: Vector3) -> Array[float]:
	return [value.x, value.y, value.z]

func _vector(values: Array) -> Vector3:
	return Vector3(values[0], values[1], values[2])

func _read_bounds(bounds: Dictionary) -> AABB:
	var start := _vector(bounds["min"])
	return AABB(start, _vector(bounds["max"]) - start)

func _bounds_json(bounds: AABB) -> Dictionary:
	return {"min": _xyz(bounds.position), "max": _xyz(bounds.end)}

func _emit(result: Dictionary) -> void:
	print(REPORT_PREFIX, JSON.stringify(result))
	quit()

func _fail(reason: String) -> void:
	printerr("Forge engine measurement: ", reason)
	quit(1)
