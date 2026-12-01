extends SceneTree

const SAMPLE_LIMIT := 256
const WEIGHT_TOLERANCE := 0.001
const MIN_BLEND_WEIGHT := 0.01
const MIN_MOTION := 0.0001
const ENDPOINT_TOLERANCE := 0.005
const WRAP_TOLERANCE := 0.0001
const CLIPS := ["idle-loop", "walk-loop", "run-loop"]

class BlendSample:
	var bones := PackedInt32Array()
	var bound_points := PackedVector3Array()
	var weights := PackedFloat32Array()

func _initialize() -> void:
	_run.call_deferred()

func _run() -> void:
	var report := _verify()
	if report.is_empty():
		quit(1)
		return
	print("FORGE_GODOT_REPORT ", JSON.stringify(report))
	quit()

func _reject(message: String) -> Dictionary:
	printerr("Forge GLB verification: ", message)
	return {}

func _verify() -> Dictionary:
	var labels := ["character", "mesh"]
	if OS.get_cmdline_user_args().has("--textured"):
		labels.append("textured")
	var report := {
		"godot_version": Engine.get_version_info()["string"],
		"thresholds": {
			"max_sampled_vertices_per_surface": SAMPLE_LIMIT,
			"weight_sum_error": WEIGHT_TOLERANCE,
			"min_blend_weight": MIN_BLEND_WEIGHT,
			"min_bone_pose_and_vertex_motion": MIN_MOTION,
			"max_endpoint_pose_error": ENDPOINT_TOLERANCE,
			"max_wrap_time_error_seconds": WRAP_TOLERANCE,
			"max_wrap_pose_and_vertex_error": WRAP_TOLERANCE,
		},
	}
	for label in labels:
		var path := "res://assets/%s.glb" % label
		var packed := ResourceLoader.load(path, "PackedScene") as PackedScene
		if packed == null or not packed.can_instantiate():
			return _reject("%s did not import as an instantiable PackedScene" % path)
		var scene := packed.instantiate()
		root.add_child(scene)
		var meshes := _nodes(scene, "MeshInstance3D")
		var stats := _geometry(meshes, label)
		if not stats.is_empty() and label == "character":
			var rig := _character(scene, meshes)
			if rig.is_empty():
				stats.clear()
			else:
				stats.merge(rig)
		scene.free()
		if stats.is_empty():
			return {}
		report[label] = stats
	return report

func _nodes(scene: Node, type: String) -> Array[Node]:
	var nodes := scene.find_children("*", type, true, false)
	if scene.is_class(type):
		nodes.push_front(scene)
	return nodes

func _geometry(meshes: Array[Node], label: String) -> Dictionary:
	var triangles := 0
	var surfaces := 0
	var textures: Array[Dictionary] = []
	for node in meshes:
		var instance := node as MeshInstance3D
		var mesh := instance.mesh as ArrayMesh
		if mesh == null or mesh.get_surface_count() == 0:
			return _reject("%s: %s has no ArrayMesh surfaces" % [label, node.name])
		for surface in mesh.get_surface_count():
			if mesh.surface_get_primitive_type(surface) != Mesh.PRIMITIVE_TRIANGLES:
				return _reject("%s: %s surface %d is not triangles" % [label, node.name, surface])
			var elements := mesh.surface_get_array_index_len(surface)
			if elements <= 0:
				elements = mesh.surface_get_array_len(surface)
			if elements <= 0 or elements % 3 != 0:
				return _reject("%s: %s surface %d has invalid triangle count" % [label, node.name, surface])
			triangles += int(elements / 3.0)
			surfaces += 1
			if label == "textured":
				var material := instance.get_active_material(surface) as StandardMaterial3D
				if material != null and material.albedo_texture != null:
					var size := material.albedo_texture.get_size()
					if size.x <= 0 or size.y <= 0:
						return _reject("textured: %s surface %d has an empty albedo texture" % [node.name, surface])
					if not (mesh.surface_get_format(surface) & Mesh.ARRAY_FORMAT_TEX_UV):
						return _reject("textured: %s surface %d has albedo but no UV0" % [node.name, surface])
					textures.append({"mesh": String(node.name), "surface": surface, "width": int(size.x), "height": int(size.y),
						"has_metallic_texture": material.metallic_texture != null,
						"has_roughness_texture": material.roughness_texture != null})
	if triangles == 0:
		return _reject("%s imported no triangles" % label)
	var stats := {"mesh_instances": meshes.size(), "surfaces": surfaces, "triangles": triangles}
	if label == "textured":
		if textures.is_empty():
			return _reject("textured: no StandardMaterial3D albedo textures imported")
		stats["albedo_textures"] = textures
	return stats

func _canonical(name: String) -> String:
	return name.to_lower().replace("-", "").replace("_", "").replace(" ", "")

func _character(scene: Node, meshes: Array[Node]) -> Dictionary:
	var skeletons := _nodes(scene, "Skeleton3D")
	if skeletons.size() != 1:
		return _reject("character: expected one Skeleton3D, got %d" % skeletons.size())
	var skeleton := skeletons[0] as Skeleton3D
	var required := {"hips": -1, "thighl": -1, "shinl": -1}
	for bone in skeleton.get_bone_count():
		var key := _canonical(skeleton.get_bone_name(bone))
		if required.has(key):
			if required[key] != -1:
				return _reject("character: ambiguous bone name %s" % key)
			required[key] = bone
	var hips: int = required["hips"]
	var thigh: int = required["thighl"]
	var shin: int = required["shinl"]
	if mini(hips, mini(thigh, shin)) < 0 or skeleton.get_bone_parent(shin) != thigh:
		return _reject("character: expected hips and shin-l parented to thigh-l")
	var ancestor := skeleton.get_bone_parent(thigh)
	while ancestor >= 0 and ancestor != hips:
		ancestor = skeleton.get_bone_parent(ancestor)
	if ancestor != hips:
		return _reject("character: thigh-l is not a descendant of hips")

	var blends: Array[BlendSample] = []
	var stats := _sample_weights(meshes, skeleton, blends)
	if stats.is_empty():
		return {}
	var players := _nodes(scene, "AnimationPlayer")
	if players.size() != 1:
		return _reject("character: expected one AnimationPlayer, got %d" % players.size())
	var player := players[0] as AnimationPlayer
	var clips := {}
	for clip in CLIPS:
		var imported := ""
		for candidate in player.get_animation_list():
			var key := _canonical(candidate.get_file())
			# The editor may consume the -loop import suffix from the name.
			if key == _canonical(clip) or key == clip.trim_suffix("-loop"):
				if not imported.is_empty():
					return _reject("character: ambiguous imported animation for %s" % clip)
				imported = candidate
		if imported.is_empty():
			return _reject("character: missing %s among %s" % [clip, str(player.get_animation_list())])
		var result := _play_clip(player, skeleton, blends, imported, clip != "idle-loop")
		if result.is_empty():
			return {}
		clips[clip] = result
	stats["bones"] = skeleton.get_bone_count()
	var hierarchy := {}
	for bone in [hips, thigh, shin]:
		var parent := skeleton.get_bone_parent(bone)
		hierarchy[skeleton.get_bone_name(bone)] = skeleton.get_bone_name(parent) if parent >= 0 else null
	stats["hierarchy"] = hierarchy
	stats["clips"] = clips
	return stats

func _sample_weights(meshes: Array[Node], skeleton: Skeleton3D, blends: Array[BlendSample]) -> Dictionary:
	var skinned_meshes := 0
	var sampled := 0
	var worst_sum_error := 0.0
	var max_influences := 0
	var max_bind_error := 0.0
	for node in meshes:
		var instance := node as MeshInstance3D
		var skin := instance.skin
		if skin == null:
			return _reject("character: expected a Skin on %s" % node.name)
		if instance.skeleton.is_empty() or instance.get_node_or_null(instance.skeleton) != skeleton:
			return _reject("character: skin on %s is not bound to the biped Skeleton3D" % node.name)
		if skin.get_bind_count() == 0:
			return _reject("character: empty Skin on %s" % node.name)
		skinned_meshes += 1
		var bind_bones := PackedInt32Array()
		for bind in skin.get_bind_count():
			var name := skin.get_bind_name(bind)
			var bone := skin.get_bind_bone(bind) if name.is_empty() else skeleton.find_bone(name)
			if bone < 0 or bone >= skeleton.get_bone_count() or not skin.get_bind_pose(bind).is_finite():
				return _reject("character: invalid bind %d on %s" % [bind, node.name])
			var rest_product := skeleton.get_bone_global_rest(bone) * skin.get_bind_pose(bind)
			var bind_error := rest_product.origin.length()
			for axis in 3:
				bind_error = maxf(bind_error, rest_product.basis[axis].distance_to(Basis.IDENTITY[axis]))
			max_bind_error = maxf(max_bind_error, bind_error)
			if not is_finite(bind_error) or bind_error > WEIGHT_TOLERANCE:
				return _reject("character: inverse bind %d on %s does not restore the rest pose (error %s)" % [bind, node.name, bind_error])
			bind_bones.append(bone)

		var mesh := instance.mesh as ArrayMesh
		for surface in mesh.get_surface_count():
			var arrays := mesh.surface_get_arrays(surface)
			if arrays.size() != Mesh.ARRAY_MAX or not arrays[Mesh.ARRAY_BONES] is PackedInt32Array or not arrays[Mesh.ARRAY_WEIGHTS] is PackedFloat32Array:
				return _reject("character: %s surface %d has no JOINTS/WEIGHTS arrays" % [node.name, surface])
			var positions: PackedVector3Array = arrays[Mesh.ARRAY_VERTEX]
			var joints: PackedInt32Array = arrays[Mesh.ARRAY_BONES]
			var weights: PackedFloat32Array = arrays[Mesh.ARRAY_WEIGHTS]
			var stride := 8 if mesh.surface_get_format(surface) & Mesh.ARRAY_FLAG_USE_8_BONE_WEIGHTS else 4
			if positions.is_empty() or joints.size() != positions.size() * stride or joints.size() != weights.size():
				return _reject("character: %s surface %d has mismatched skin arrays" % [node.name, surface])
			var count := mini(SAMPLE_LIMIT, positions.size())
			for sample_index in count:
				var vertex := floori(float(sample_index) * (positions.size() - 1) / maxi(1, count - 1))
				var first_bone := -1
				var blended := false
				var total := 0.0
				var influences := 0
				var start := vertex * stride
				for slot in range(start, start + stride):
					var weight := weights[slot]
					var joint := joints[slot]
					if not is_finite(weight) or weight < 0.0 or joint < 0 or joint >= bind_bones.size():
						return _reject("character: invalid joint/weight on %s surface %d vertex %d" % [node.name, surface, vertex])
					total += weight
					influences += int(weight > 0.0)
					if weight >= MIN_BLEND_WEIGHT:
						if first_bone < 0:
							first_bone = bind_bones[joint]
						elif first_bone != bind_bones[joint]:
							blended = true
				var error := absf(total - 1.0)
				if error > WEIGHT_TOLERANCE:
					return _reject("character: weights sum to %f on %s surface %d vertex %d" % [total, node.name, surface, vertex])
				if influences > 4:
					return _reject("character: %s surface %d vertex %d has %d influences" % [node.name, surface, vertex, influences])
				max_influences = maxi(max_influences, influences)
				sampled += 1
				worst_sum_error = maxf(worst_sum_error, error)
				if blended:
					var sample := BlendSample.new()
					for slot in range(start, start + stride):
						if weights[slot] > 0.0:
							var joint := joints[slot]
							sample.bones.append(bind_bones[joint])
							sample.bound_points.append(skin.get_bind_pose(joint) * positions[vertex])
							sample.weights.append(weights[slot])
					blends.append(sample)
	if skinned_meshes == 0 or blends.is_empty():
		return _reject("character: expected a biped skin with multi-bone weights; sampled %d vertices" % sampled)
	return {"skinned_meshes": skinned_meshes, "sampled_weight_rows": sampled,
		"blended_weight_rows": blends.size(), "max_weight_sum_error": worst_sum_error,
		"max_influences": max_influences, "max_inverse_bind_error": max_bind_error}

func _pose(skeleton: Skeleton3D) -> Array[Transform3D]:
	var transforms: Array[Transform3D] = []
	for bone in skeleton.get_bone_count():
		transforms.append(skeleton.get_bone_pose(bone))
	return transforms

func _pose_error(a: Array[Transform3D], b: Array[Transform3D]) -> float:
	var error := 0.0
	for bone in a.size():
		if not a[bone].is_finite() or not b[bone].is_finite():
			return INF
		error = maxf(error, a[bone].origin.distance_to(b[bone].origin))
		for axis in 3:
			error = maxf(error, a[bone].basis[axis].distance_to(b[bone].basis[axis]))
	return error

func _deform(skeleton: Skeleton3D, blends: Array[BlendSample]) -> PackedVector3Array:
	# Headless uses dummy rendering; predict rather than claim rendered deformation.
	# Godot's skin matrix for each bind is the global bone pose times its inverse bind.
	var matrices: Array[Transform3D] = []
	for bone in skeleton.get_bone_count():
		matrices.append(skeleton.get_bone_global_pose(bone))
	var positions := PackedVector3Array()
	for sample in blends:
		var position := Vector3.ZERO
		for slot in sample.bones.size():
			position += (matrices[sample.bones[slot]] * sample.bound_points[slot]) * sample.weights[slot]
		positions.append(position)
	return positions

func _max_displacement(a: PackedVector3Array, b: PackedVector3Array) -> float:
	var distance := 0.0
	for i in a.size():
		if not a[i].is_finite() or not b[i].is_finite():
			return INF
		distance = maxf(distance, a[i].distance_to(b[i]))
	return distance

func _play_clip(player: AnimationPlayer, skeleton: Skeleton3D, blends: Array[BlendSample], name: String, locomotion: bool) -> Dictionary:
	var clip := player.get_animation(name)
	var duration := clip.length
	if clip.loop_mode != Animation.LOOP_LINEAR or not is_finite(duration) or duration <= 0.0:
		return _reject("character: %s must import with positive length and LOOP_LINEAR (got %s, mode %d)" % [name, duration, clip.loop_mode])
	player.stop()
	skeleton.reset_bone_poses()
	player.play(name, 0.0)
	player.advance(0.0)
	var start_pose := _pose(skeleton)
	var start_vertices := _deform(skeleton, blends)
	var motion := 0.0
	var deformation := 0.0
	var previous_time := 0.0
	for phase in [0.17, 0.39, 0.68]:
		var time := duration * float(phase)
		player.advance(time - previous_time)
		previous_time = time
		motion = maxf(motion, _pose_error(start_pose, _pose(skeleton)))
		deformation = maxf(deformation, _max_displacement(start_vertices, _deform(skeleton, blends)))
	if not is_finite(motion) or not is_finite(deformation) or (locomotion and minf(motion, deformation) <= MIN_MOTION):
		return _reject("character: %s did not drive finite bone and blended-vertex motion (pose %s, vertex %s)" % [name, motion, deformation])

	# Seeking to duration itself would wrap, so compare the left limit to the start.
	var end_time := duration - minf(0.00001, duration * 0.00001)
	player.seek(end_time, true)
	var endpoint_error := _pose_error(start_pose, _pose(skeleton))
	if player.current_animation_position < duration * 0.99 or endpoint_error > ENDPOINT_TOLERANCE:
		return _reject("character: %s endpoint does not match the initial bone pose (error %s)" % [name, endpoint_error])

	var overshoot := duration * 0.11
	player.seek(duration - overshoot, true)
	player.advance(2.0 * overshoot)
	if not player.is_playing() or player.current_animation != name:
		return _reject("character: %s stopped or changed during loop advance" % name)
	var wrapped_time := player.current_animation_position
	if absf(wrapped_time - overshoot) > WRAP_TOLERANCE:
		return _reject("character: %s advanced to %s instead of wrapping to %s" % [name, wrapped_time, overshoot])
	var wrapped_pose := _pose(skeleton)
	var wrapped_vertices := _deform(skeleton, blends)
	player.seek(overshoot, true)
	var wrap_pose_error := _pose_error(wrapped_pose, _pose(skeleton))
	var wrap_vertex_error := _max_displacement(wrapped_vertices, _deform(skeleton, blends))
	if maxf(wrap_pose_error, wrap_vertex_error) > WRAP_TOLERANCE:
		return _reject("character: %s wrapped pose disagrees with a direct sample (pose %s, vertex %s)" % [name, wrap_pose_error, wrap_vertex_error])
	return {"imported_name": name, "length_seconds": duration, "loop_mode": "linear",
		"max_bone_pose_delta": motion, "max_predicted_blended_vertex_displacement": deformation,
		"sampled_endpoint_seconds": end_time, "endpoint_pose_error": endpoint_error,
		"wrapped_time_seconds": wrapped_time, "expected_wrapped_time_seconds": overshoot,
		"wrap_pose_error": wrap_pose_error, "wrap_predicted_vertex_error": wrap_vertex_error}
