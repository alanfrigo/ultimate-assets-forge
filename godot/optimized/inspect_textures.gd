extends SceneTree

const REPORT_PREFIX := "FORGE_GODOT_TEXTURES "
const SETTLE_FRAMES := 8
const COUNTER_SAMPLES := 5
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
const DESKTOP_FORMATS := {
	Image.FORMAT_DXT1: "BC1 / S3TC",
	Image.FORMAT_DXT3: "BC2 / S3TC",
	Image.FORMAT_DXT5: "BC3 / S3TC",
	Image.FORMAT_DXT5_RA_AS_RG: "BC3 / S3TC (RA as RG)",
	Image.FORMAT_RGTC_R: "BC4 / RGTC",
	Image.FORMAT_RGTC_RG: "BC5 / RGTC",
	Image.FORMAT_BPTC_RGBA: "BC7 / BPTC",
	Image.FORMAT_BPTC_RGBF: "BC6H / BPTC (signed)",
	Image.FORMAT_BPTC_RGBFU: "BC6H / BPTC (unsigned)",
}
const TEXTURE_SLOTS := {
	"albedo": BaseMaterial3D.TEXTURE_ALBEDO,
	"metallic": BaseMaterial3D.TEXTURE_METALLIC,
	"roughness": BaseMaterial3D.TEXTURE_ROUGHNESS,
	"normal": BaseMaterial3D.TEXTURE_NORMAL,
	"ambientOcclusion": BaseMaterial3D.TEXTURE_AMBIENT_OCCLUSION,
	"emission": BaseMaterial3D.TEXTURE_EMISSION,
}
const CHANNEL_NAMES := ["red", "green", "blue", "alpha", "grayscale"]

var viewport: SubViewport
var stage: Node3D
var camera: Camera3D

func _initialize() -> void:
	_run.call_deferred()

func _run() -> void:
	var args := OS.get_cmdline_user_args()
	var result: Dictionary
	if args.size() == 3 and args[0] == "compare":
		result = _compare(args[1], args[2])
	elif args.size() in [6, 7, 8] and args[0] == "sample":
		result = await _sample(args)
	else:
		result = {"error": "Use sample <lossless|vram> <res://asset.glb> <capture.png> <width> <height> [clip] [seconds], or compare <lossless.json> <vram.json>."}
	if result.has("error"):
		printerr("Forge Godot texture comparison: ", result["error"])
		quit(1)
	else:
		print(REPORT_PREFIX, JSON.stringify(result, "", true, true))
		quit()

func _sample(args: PackedStringArray) -> Dictionary:
	if DisplayServer.get_name() == "headless":
		return {"error": "A graphical display and renderer are required to sample textures and GPU allocation."}
	var variant := args[1]
	var path := args[2]
	var capture_path := args[3]
	var size := Vector2i(args[4].to_int(), args[5].to_int())
	var clip := args[6] if args.size() >= 7 else ""
	var seconds := args[7].to_float() if args.size() == 8 else 0.0
	if variant not in ["lossless", "vram"] or not args[4].is_valid_int() or not args[5].is_valid_int() or size.x < 32 or size.y < 32:
		return {"error": "Select lossless or vram, and integer capture dimensions of at least 32 pixels each."}
	if args.size() == 8 and (clip.is_empty() or not args[7].is_valid_float() or not is_finite(seconds) or seconds < 0.0):
		return {"error": "A pose time requires a clip and a finite, nonnegative number of seconds."}
	var input_hash := FileAccess.get_sha256(path)
	if input_hash.is_empty():
		return {"error": "Cannot hash the source GLB: " + path}
	_setup(size)
	var baseline := await _counters()
	var packed := ResourceLoader.load(path, "PackedScene") as PackedScene
	if packed == null or not packed.can_instantiate():
		return {"error": "Cannot load imported GLB as a PackedScene: " + path}
	var scene := packed.instantiate()
	var nodes := scene.find_children("*", "Node", true, false)
	nodes.push_front(scene)
	var pose := _pose(scene, nodes, clip, seconds)
	if pose.has("error"):
		return pose
	var inventory := _inventory(scene, nodes)
	if inventory.has("error"):
		return inventory
	var camera_report := _frame(inventory["bounds"], size)
	var loaded := await _counters()
	if baseline["textureBytes"] <= 0 or loaded["textureBytes"] <= 0:
		return {"error": "RenderingServer did not provide usable texture allocation counters."}
	var capture := viewport.get_texture().get_image()
	if capture == null or capture.is_empty() or capture.get_size() != size:
		return {"error": "Offscreen viewport did not return the requested rendered frame."}
	var textures := _describe_textures(inventory["textures"], variant)
	if textures.has("error"):
		return textures
	var save_error := capture.save_png(capture_path)
	if save_error != OK:
		return {"error": "Cannot save capture %s: %s" % [capture_path, error_string(save_error)]}
	return {
		"variant": variant,
		"source": {"path": path, "sha256": input_hash},
		"processId": OS.get_process_id(),
		"engine": {
			"version": Engine.get_version_info()["string"],
			"renderingMethod": RenderingServer.get_current_rendering_method(),
			"renderingDriver": RenderingServer.get_current_rendering_driver_name(),
			"adapter": RenderingServer.get_video_adapter_name(),
			"adapterVendor": RenderingServer.get_video_adapter_vendor(),
			"adapterApiVersion": RenderingServer.get_video_adapter_api_version(),
		},
		"camera": camera_report,
		"pose": pose,
		"capture": {"path": capture_path, "file": capture_path.get_file(), "size": [size.x, size.y], "sha256": FileAccess.get_sha256(capture_path)},
		"surfaces": inventory["surfaces"],
		"textures": textures["entries"],
		"readbackImageBytes": textures["readbackImageBytes"],
		"importedTextureArtifactBytes": textures["importedTextureArtifactBytes"],
		"allocation": {"baseline": baseline, "loaded": loaded, "assetDelta": _delta(loaded, baseline)},
	}

func _setup(size: Vector2i) -> void:
	Engine.max_fps = 0
	OS.low_processor_usage_mode = false
	DisplayServer.window_set_vsync_mode(DisplayServer.VSYNC_DISABLED)
	root.title = "Forge Godot Texture Comparison"
	root.disable_3d = true
	viewport = SubViewport.new()
	viewport.size = size
	viewport.own_world_3d = true
	viewport.mesh_lod_threshold = 0.0
	viewport.msaa_3d = Viewport.MSAA_DISABLED
	viewport.render_target_update_mode = SubViewport.UPDATE_ALWAYS
	root.add_child(viewport)
	stage = Node3D.new()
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
	camera = Camera3D.new()
	camera.projection = Camera3D.PROJECTION_ORTHOGONAL
	camera.keep_aspect = Camera3D.KEEP_HEIGHT
	stage.add_child(camera)
	camera.make_current()
	_frame(AABB(Vector3(-0.5, -0.5, -0.5), Vector3.ONE), size)

func _add_light(angles: Vector3, color: Color, energy: float) -> void:
	var light := DirectionalLight3D.new()
	light.rotation_degrees = angles
	light.light_color = color
	light.light_energy = energy
	stage.add_child(light)

func _frame(bounds: AABB, size: Vector2i) -> Dictionary:
	var center := bounds.get_center()
	var radius := maxf(bounds.size.length() * 0.5, 0.01)
	var yaw := deg_to_rad(VIEW_AZIMUTH)
	var pitch := deg_to_rad(VIEW_ELEVATION)
	var direction := Vector3(sin(yaw) * cos(pitch), sin(pitch), cos(yaw) * cos(pitch))
	camera.size = 2.0 * radius * FRAME_PADDING * maxf(1.0, float(size.y) / size.x)
	camera.near = 1.5 * radius
	camera.far = 4.5 * radius
	camera.position = center + direction * (3.0 * radius)
	camera.look_at(center, Vector3.UP)
	return {"center": _xyz(center), "size": camera.size, "near": camera.near, "far": camera.far,
		"azimuthDegrees": VIEW_AZIMUTH, "elevationDegrees": VIEW_ELEVATION, "lighting": "forge-studio"}

func _pose(scene: Node, nodes: Array[Node], clip: String, seconds: float) -> Dictionary:
	var player: AnimationPlayer
	var imported_clip := clip
	for node in nodes:
		if node is Light3D or node is WorldEnvironment:
			# Ignore authored illumination so the comparison uses only the fixed studio stage.
			node.queue_free()
		elif node is AnimationPlayer:
			node.autoplay = ""
			node.active = false
			var candidate := clip if node.has_animation(clip) else clip.trim_suffix("-loop")
			if not clip.is_empty() and node.has_animation(candidate):
				if player != null:
					scene.free()
					return {"error": "Multiple AnimationPlayers contain clip '%s'." % clip}
				player = node
				imported_clip = candidate
	if not clip.is_empty() and player == null:
		scene.free()
		return {"error": "Missing imported clip '%s'." % clip}
	if player != null and seconds >= player.get_animation(imported_clip).length:
		scene.free()
		return {"error": "Pose time must be less than the duration of '%s'." % imported_clip}
	stage.add_child(scene)
	camera.make_current()
	if player != null:
		player.callback_mode_process = AnimationMixer.ANIMATION_CALLBACK_MODE_PROCESS_MANUAL
		player.active = true
		player.play(imported_clip, 0.0)
		player.seek(seconds, true)
		for node in nodes:
			if node is Skeleton3D:
				node.force_update_all_bone_transforms()
	return {"clip": imported_clip, "seconds": seconds}

func _inventory(scene: Node, nodes: Array[Node]) -> Dictionary:
	var bounds := AABB()
	var surfaces := {}
	var textures: Array[Texture2D] = []
	var texture_ids := {}
	var albedo_found := false
	var packed_found := false
	for node in nodes:
		var instance := node as MeshInstance3D
		if instance == null or instance.mesh == null or not instance.is_visible_in_tree():
			continue
		var mesh := instance.mesh as ArrayMesh
		if mesh == null or mesh.get_surface_count() == 0:
			continue
		var world_bounds := instance.global_transform * instance.get_aabb()
		bounds = world_bounds if surfaces.is_empty() else bounds.merge(world_bounds)
		for surface in mesh.get_surface_count():
			var key := "%s:%d" % [scene.get_path_to(instance), surface]
			var row := {"vertices": mesh.surface_get_array_len(surface), "indices": mesh.surface_get_array_index_len(surface),
				"primitive": mesh.surface_get_primitive_type(surface), "material": null}
			var active := instance.get_active_material(surface)
			if active == null:
				surfaces[key] = row
				continue
			var material := active as StandardMaterial3D
			if material == null:
				return {"error": "Expected glTF StandardMaterial3D at " + key}
			var bindings := {}
			for role in TEXTURE_SLOTS:
				var texture := material.get_texture(TEXTURE_SLOTS[role])
				if texture == null:
					continue
				var rid := texture.get_rid()
				if not texture_ids.has(rid):
					texture_ids[rid] = textures.size()
					textures.append(texture)
				bindings[role] = texture_ids[rid]
			var packed: bool = bindings.has("metallic") and bindings.has("roughness") and bindings["metallic"] == bindings["roughness"]
			if packed and (material.metallic_texture_channel != BaseMaterial3D.TEXTURE_CHANNEL_BLUE or material.roughness_texture_channel != BaseMaterial3D.TEXTURE_CHANNEL_GREEN):
				return {"error": "Packed glTF metallic/roughness channels must be blue/green at " + key}
			albedo_found = albedo_found or bindings.has("albedo")
			packed_found = packed_found or packed
			row["material"] = {
				"name": material.resource_name,
				"bindings": bindings,
				"packedMetallicRoughness": packed,
				"albedoFactor": _rgba(material.albedo_color),
				"metallicFactor": material.metallic,
				"metallicChannel": CHANNEL_NAMES[material.metallic_texture_channel],
				"roughnessFactor": material.roughness,
				"roughnessChannel": CHANNEL_NAMES[material.roughness_texture_channel],
				"normalEnabled": material.normal_enabled,
				"normalScale": material.normal_scale,
				"ambientOcclusionEnabled": material.ao_enabled,
				"ambientOcclusionChannel": CHANNEL_NAMES[material.ao_texture_channel],
				"emissionEnabled": material.emission_enabled,
				"emissionFactor": _rgba(material.emission),
				"emissionEnergyMultiplier": material.emission_energy_multiplier,
				"specular": material.metallic_specular,
				"textureFilter": material.texture_filter,
				"textureRepeat": material.texture_repeat,
				"uv1Offset": _xyz(material.uv1_offset), "uv1Scale": _xyz(material.uv1_scale),
				"uv2Offset": _xyz(material.uv2_offset), "uv2Scale": _xyz(material.uv2_scale),
				"transparency": material.transparency,
				"alphaScissorThreshold": material.alpha_scissor_threshold,
				"cullMode": material.cull_mode,
				"shadingMode": material.shading_mode,
			}
			surfaces[key] = row
	if not albedo_found or not packed_found:
		return {"error": "Expected visible material bindings for albedo and glTF packed metallic/roughness."}
	if not bounds.is_finite() or bounds.size.length() <= 0.0:
		return {"error": "No finite, nonempty mesh bounds for the comparison."}
	return {"bounds": bounds, "surfaces": surfaces, "textures": textures}

func _describe_textures(textures: Array[Texture2D], variant: String) -> Dictionary:
	var entries: Array[Dictionary] = []
	var bytes_by_path := {}
	var readback_bytes := 0
	var all_artifacts_known := true
	var format_names := {}
	for name in ClassDB.class_get_enum_constants(&"Image", &"Format"):
		format_names[ClassDB.class_get_integer_constant(&"Image", name)] = name
	for texture in textures:
		var path := texture.resource_path
		var imported := texture as CompressedTexture2D
		if imported == null:
			return {"error": "Expected an extracted, Godot-imported .ctex material texture: " + path}
		var image := texture.get_image()
		if image == null or image.is_empty():
			return {"error": "Cannot read a material texture from RenderingServer: " + path}
		if image.get_size() != Vector2i(texture.get_size()) or not image.has_mipmaps():
			return {"error": "Expected the full-size texture and mipmaps in RenderingServer image readback: " + path}
		var format := image.get_format()
		if variant == "vram" and (not image.is_compressed() or not DESKTOP_FORMATS.has(format)):
			return {"error": "No desktop BC compression in RenderingServer image readback for %s (format %s)." % [path, format_names[format]]}
		if variant == "lossless" and image.is_compressed():
			return {"error": "Lossless import must be uncompressed in RenderingServer image readback: " + path}
		var config := ConfigFile.new()
		var mode: Variant = null
		if config.load(path + ".import") == OK:
			mode = config.get_value("params", "compress/mode", -1)
			if mode != (2 if variant == "vram" else 0) or not config.get_value("params", "mipmaps/generate", false):
				return {"error": "Unexpected compress/mode or mipmaps/generate in " + path + ".import"}
		var load_path := imported.get_load_path()
		var artifact: Variant = null
		if not load_path.is_empty():
			var file := FileAccess.open(load_path, FileAccess.READ)
			if file != null:
				var bytes := file.get_length()
				bytes_by_path[load_path] = bytes
				artifact = {"path": load_path, "bytes": bytes}
		all_artifacts_known = all_artifacts_known and artifact != null
		var image_bytes := image.get_data_size()
		readback_bytes += image_bytes
		entries.append({
			"id": entries.size(), "resourcePath": path, "resourceClass": texture.get_class(),
			"importCompressionMode": mode, "artifact": artifact,
			"format": format_names[format], "formatId": format, "desktopFormat": DESKTOP_FORMATS.get(format),
			"compressed": image.is_compressed(), "size": [image.get_width(), image.get_height()],
			"hasMipmaps": image.has_mipmaps(), "mipLevelsIncludingBase": image.get_mipmap_count() + 1,
			"readbackImageBytes": image_bytes,
		})
	var artifact_bytes := 0
	for bytes in bytes_by_path.values():
		artifact_bytes += int(bytes)
	return {"entries": entries, "readbackImageBytes": readback_bytes,
		"importedTextureArtifactBytes": artifact_bytes if all_artifacts_known else null}

func _counters() -> Dictionary:
	for frame in SETTLE_FRAMES:
		await RenderingServer.frame_post_draw
	var texture_bytes: Array[int] = []
	var buffer_bytes: Array[int] = []
	var video_bytes: Array[int] = []
	for sample in COUNTER_SAMPLES:
		await RenderingServer.frame_post_draw
		texture_bytes.append(RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TEXTURE_MEM_USED))
		buffer_bytes.append(RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_BUFFER_MEM_USED))
		video_bytes.append(RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_VIDEO_MEM_USED))
	texture_bytes.sort()
	buffer_bytes.sort()
	video_bytes.sort()
	var middle := COUNTER_SAMPLES >> 1
	return {"textureBytes": texture_bytes[middle], "bufferBytes": buffer_bytes[middle], "videoBytes": video_bytes[middle]}

func _delta(left: Dictionary, right: Dictionary) -> Dictionary:
	var delta := {}
	for key in left:
		delta[key] = int(left[key]) - int(right[key])
	return delta

func _compare(lossless_path: String, vram_path: String) -> Dictionary:
	var lossless: Variant = JSON.parse_string(FileAccess.get_file_as_string(lossless_path))
	var vram: Variant = JSON.parse_string(FileAccess.get_file_as_string(vram_path))
	if not lossless is Dictionary or not vram is Dictionary or lossless.get("variant") != "lossless" or vram.get("variant") != "vram":
		return {"error": "Compare requires the lossless and VRAM sample JSON reports, in that order."}
	if lossless["processId"] == vram["processId"]:
		return {"error": "Variants must be measured in separate fresh Godot processes."}
	if lossless["source"]["sha256"] != vram["source"]["sha256"]:
		return {"error": "The paired scenes were not imported from the same GLB bytes."}
	for key in ["engine", "camera", "pose"]:
		if lossless[key] != vram[key]:
			return {"error": "Paired sample mismatch: " + key}
	if lossless["surfaces"] != vram["surfaces"]:
		return {"error": "Mesh surfaces, material coefficients, texture assignments or channel keys differ between variants."}
	var before_textures: Array = lossless["textures"]
	var after_textures: Array = vram["textures"]
	if before_textures.size() != after_textures.size():
		return {"error": "Paired texture inventories differ."}
	for i in before_textures.size():
		var before: Dictionary = before_textures[i]
		var after: Dictionary = after_textures[i]
		if before["id"] != after["id"] or before["size"] != after["size"] or before["mipLevelsIncludingBase"] != after["mipLevelsIncludingBase"]:
			return {"error": "Texture dimensions or mip counts differ for texture %d." % i}
	var pixels := _compare_pixels(lossless["capture"], vram["capture"])
	if pixels.has("error"):
		return pixels
	return {
		"engine": lossless["engine"], "sourceSha256": lossless["source"]["sha256"],
		"materialCoefficientsAndChannelKeysMatch": true,
		"texturesWithMatchingSizeAndMips": before_textures.size(),
		"frames": {"lossless": lossless["capture"]["file"], "vram": vram["capture"]["file"]},
		"pixels": pixels,
		"allocation": {
			"method": "One fresh graphical Godot process per variant. Each counter is the median of %d post-draw samples after %d settling frames in the same stage, before and after loading and rendering the scene. Deltas are Godot-tracked allocations, not physical GPU memory measurements." % [COUNTER_SAMPLES, SETTLE_FRAMES],
			"losslessAssetDelta": lossless["allocation"]["assetDelta"],
			"vramAssetDelta": vram["allocation"]["assetDelta"],
			"savedBytes": _delta(lossless["allocation"]["assetDelta"], vram["allocation"]["assetDelta"]),
		},
		"readbackImageBytes": {"lossless": lossless["readbackImageBytes"], "vram": vram["readbackImageBytes"]},
		"importedTextureArtifactBytes": {
			"scope": "Unique loaded .ctex files only. Excludes GLB, extracted sources, scene imports, sidecars and exported packs.",
			"lossless": lossless["importedTextureArtifactBytes"], "vram": vram["importedTextureArtifactBytes"],
		},
	}

func _compare_pixels(first: Dictionary, second: Dictionary) -> Dictionary:
	var a := _open_capture(first)
	var b := _open_capture(second)
	if a == null or b == null or a.get_size() != b.get_size():
		return {"error": "Capture hashes or recorded dimensions do not match the paired PNG files."}
	a.convert(Image.FORMAT_RGB8)
	b.convert(Image.FORMAT_RGB8)
	var reference := a.get_data()
	var compressed := b.get_data()
	var reference_foreground := 0
	var compressed_foreground := 0
	var foreground := 0
	var changed := 0
	var summed_abs_error := 0
	var summed_squared_error := 0
	var largest_error := 0
	for i in range(0, reference.size(), 3):
		var visible_a := reference[i] != reference[0] or reference[i + 1] != reference[1] or reference[i + 2] != reference[2]
		var visible_b := compressed[i] != compressed[0] or compressed[i + 1] != compressed[1] or compressed[i + 2] != compressed[2]
		reference_foreground += int(visible_a)
		compressed_foreground += int(visible_b)
		if not visible_a and not visible_b:
			continue
		foreground += 1
		var r := absi(reference[i] - compressed[i])
		var g := absi(reference[i + 1] - compressed[i + 1])
		var blue := absi(reference[i + 2] - compressed[i + 2])
		changed += int((r | g | blue) != 0)
		summed_abs_error += r + g + blue
		summed_squared_error += r * r + g * g + blue * blue
		largest_error = maxi(largest_error, maxi(r, maxi(g, blue)))
	if reference_foreground == 0 or compressed_foreground == 0:
		return {"error": "A paired PNG is blank; neither input may be an empty-stage capture."}
	var channel_count := 3.0 * foreground
	var mse := summed_squared_error / channel_count
	return {"scope": "8-bit RGB on the union of pixels differing from each capture's top-left background color; alpha excluded.",
		"foregroundPixels": foreground, "losslessForegroundPixels": reference_foreground, "vramForegroundPixels": compressed_foreground,
		"changedPixels": changed, "changedRatio": changed / float(foreground), "meanAbsoluteError": summed_abs_error / channel_count,
		"rootMeanSquareError": sqrt(mse), "maximumAbsoluteError": largest_error,
		"psnrDb": 10.0 * log(255.0 * 255.0 / mse) / log(10.0) if mse > 0.0 else null,
	}

func _open_capture(entry: Dictionary) -> Image:
	var path: String = entry["path"]
	if entry["sha256"].is_empty() or FileAccess.get_sha256(path) != entry["sha256"]:
		return null
	var image := Image.load_from_file(path)
	if image == null or image.is_empty() or image.get_size() != Vector2i(int(entry["size"][0]), int(entry["size"][1])):
		return null
	return image

func _xyz(vector: Vector3) -> Array[float]:
	return [vector.x, vector.y, vector.z]

func _rgba(color: Color) -> Array[float]:
	return [color.r, color.g, color.b, color.a]
