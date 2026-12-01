extends Node3D

const LegIK = preload("res://leg_ik.gd")
const RootDriver = preload("res://root_driver.gd")
const Gait = preload("res://gait.gd")
const TerrainContact = preload("res://terrain_contact.gd")
const TerrainCourse = preload("res://terrain_course.gd")
const TerrainAudit = preload("res://terrain_audit.gd")
const FORWARD := Vector3.BACK # The authored GLBs face +Z.
const STEP := 1.0 / 60.0
const CONTACT_TOLERANCE := 0.002
const ROOT_TOLERANCE := 0.006
const TERRAIN_MASK := TerrainCourse.COURSE_LAYER
const SOLE_TOLERANCE := 0.006
const LABELS := ["A   FK original", "B   Mesmo rig + IK", "C   Scout · retarget + IK"]
const COLORS := [Color("80a9c3"), Color("5eead4"), Color("eac373")]
const FOOT_COLORS := [Color("58f8cf"), Color("ffae57")]

var _data: Dictionary
var _actors: Array[Dictionary] = []
var _subjects := Node3D.new()
var _stage := Node3D.new()
var _camera := Camera3D.new()
var _status: Label
var _clip := "walk"
var _paused := false
var _markers := true
var _capture_mode := false
var _terrain_mode := false
var _error := ""
var _time := 0.0

func _ready() -> void:
	_capture_mode = "--capture" in OS.get_cmdline_user_args()
	_terrain_mode = "--terrain" in OS.get_cmdline_user_args()
	_build_stage()
	_build_hud()
	var values: Variant = JSON.parse_string(FileAccess.get_file_as_string("res://sources/preview.json"))
	if not values is Dictionary:
		_fail("Dados da prévia ausentes. Gere o projeto com preview:locomotion.")
		return
	_data = values
	await get_tree().physics_frame
	if not _start("walk"):
		return
	if _capture_mode:
		_capture.call_deferred()

func _fail(message: String) -> void:
	if not _error.is_empty():
		return
	_error = message
	push_error(message)
	get_tree().quit(1)

func _physics_process(delta: float) -> void:
	if not _paused and not _capture_mode and _error.is_empty() and not _actors.is_empty():
		_tick(minf(delta, 0.05))

func _unhandled_key_input(event: InputEvent) -> void:
	if _capture_mode or not event is InputEventKey or not event.pressed or event.echo:
		return
	var clip_request := ""
	match event.keycode:
		KEY_1: clip_request = "walk"
		KEY_2: clip_request = "run"
		KEY_SPACE:
			_paused = not _paused
			_update_view()
		KEY_R: clip_request = _clip
		KEY_M:
			_markers = not _markers
			_update_view()
		KEY_ESCAPE: get_tree().quit()
	if not clip_request.is_empty():
		await get_tree().physics_frame
		_start(clip_request)

func _material(color: Color, glow := false) -> StandardMaterial3D:
	var material := StandardMaterial3D.new()
	material.albedo_color = color
	material.roughness = 0.75
	if glow:
		material.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	return material

func _box(parent: Node3D, size: Vector3, center: Vector3, material: Material) -> MeshInstance3D:
	var mesh := BoxMesh.new()
	mesh.size = size
	var instance := MeshInstance3D.new()
	instance.mesh = mesh
	instance.material_override = material
	parent.add_child(instance)
	instance.position = center
	return instance

func _build_stage() -> void:
	add_child(_stage)
	add_child(_subjects)
	var environment := Environment.new()
	environment.background_mode = Environment.BG_COLOR
	environment.background_color = Color("151e30")
	environment.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	environment.ambient_light_color = Color("dce7ff")
	environment.ambient_light_energy = 0.62
	var world := WorldEnvironment.new()
	world.environment = environment
	add_child(world)
	var key := DirectionalLight3D.new()
	key.rotation_degrees = Vector3(-54, -29, 0)
	key.light_color = Color("fff0dc")
	key.light_energy = 2.05
	key.shadow_enabled = true
	add_child(key)
	var fill := DirectionalLight3D.new()
	fill.rotation_degrees = Vector3(-25, 152, 0)
	fill.light_color = Color("89b9ff")
	fill.light_energy = 0.64
	add_child(fill)
	if _terrain_mode:
		TerrainCourse.build(_stage)
	else:
		_box(_stage, Vector3(180, 0.14, 100), Vector3(0, -0.08, 0), _material(Color("252f43")))
		var lane_material := _material(Color("303e54"))
		for lane in 3:
			var x := (lane - 1) * 2.45
			_box(_stage, Vector3(2.18, 0.01, 36), Vector3(x, -0.005, 0), lane_material)
			var stripe := _material(COLORS[lane].darkened(0.50), true)
			for rail in [-1.06, 1.06]:
				_box(_stage, Vector3(0.016, 0.003, 36), Vector3(x + rail, 0.0015, 0), stripe)
			for tick in range(-32, 33):
				var width := 0.42 if tick % 4 == 0 else 0.23
				_box(_stage, Vector3(width, 0.003, 0.014), Vector3(x - 0.78 + width * 0.5, 0.0015, tick * 0.5), stripe)
	_camera.projection = Camera3D.PROJECTION_ORTHOGONAL
	_camera.size = 5.45
	add_child(_camera)
	_camera.current = true

func _build_hud() -> void:
	var hud := CanvasLayer.new()
	add_child(hud)
	var panel := ColorRect.new()
	panel.color = Color("10182b")
	panel.set_anchors_and_offsets_preset(Control.PRESET_TOP_WIDE)
	panel.offset_bottom = 115
	hud.add_child(panel)
	_hud_label(hud, "ULTIMATE ASSETS FORGE  /  LABORATÓRIO DE LOCOMOÇÃO", Vector2(32, 17), 25, Color("f0f6ff"))
	_hud_label(hud, "1  Marcha     2  Corrida     Espaço  Pausar     M  Marcadores     R  Reiniciar", Vector2(32, 56), 16, Color("a8bbca"))
	_status = _hud_label(hud, "", Vector2(32, 83), 16, Color("6fe9d7"))
	var footer := ColorRect.new()
	footer.color = Color("10182b")
	footer.set_anchors_and_offsets_preset(Control.PRESET_BOTTOM_WIDE)
	footer.offset_top = -36
	hud.add_child(footer)
	var legend := "Terreno com colisão: círculos indicam apoios; a inclinação mostra a normal da superfície." if _terrain_mode \
		else "Marcadores: círculo = apoio fixo  ·  ponto alto = balanço  |  Todas as faixas usam root motion."
	var help := _hud_label(hud, legend, Vector2(32, -29), 15, Color("b9c7d9"))
	help.anchor_top = 1.0
	help.anchor_bottom = 1.0

func _hud_label(parent: CanvasLayer, text: String, position_px: Vector2, size: int, color: Color) -> Label:
	var label := Label.new()
	label.text = text
	label.position = position_px
	label.add_theme_font_size_override("font_size", size)
	label.add_theme_color_override("font_color", color)
	parent.add_child(label)
	return label

func _part_label(parent: Node3D, text: String, height: float, color: Color) -> void:
	var title := Label3D.new()
	title.text = text
	title.font_size = 42
	title.outline_size = 10
	title.pixel_size = 0.00335
	title.modulate = color
	title.outline_modulate = Color("131b30")
	title.billboard = BaseMaterial3D.BILLBOARD_ENABLED
	title.no_depth_test = true
	parent.add_child(title)
	title.position = Vector3(0, height, 0)

func _marker(leg: int) -> MeshInstance3D:
	var ring := TorusMesh.new()
	ring.inner_radius = 0.204
	ring.outer_radius = 0.228
	ring.rings = 24
	ring.ring_segments = 8
	var marker := MeshInstance3D.new()
	marker.mesh = ring
	marker.material_override = _material(FOOT_COLORS[leg], true)
	marker.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	_subjects.add_child(marker)
	return marker

func _start(clip: String) -> bool:
	for child in _subjects.get_children():
		_subjects.remove_child(child)
		child.queue_free()
	_actors.clear()
	_clip = clip
	_time = 0.0
	for lane in 3:
		var asset := "scout" if lane == 2 else "biped"
		var scene := load("res://assets/%s.glb" % asset) as PackedScene
		if scene == null:
			_fail("GLB %s não importado." % asset)
			return false
		var body := Node3D.new()
		_subjects.add_child(body)
		body.position.x = (lane - 1) * 2.45
		var instance := scene.instantiate()
		body.add_child(instance)
		var bones := instance.find_children("*", "Skeleton3D", true, false)
		var players := instance.find_children("*", "AnimationPlayer", true, false)
		if bones.size() != 1 or players.size() != 1:
			_fail("%s precisa de um Skeleton3D e um AnimationPlayer." % asset)
			return false
		var rig := bones[0] as Skeleton3D
		var player := players[0] as AnimationPlayer
		var mapping: Dictionary = _data.joints if lane == 2 else {}
		var driver := RootDriver.new()
		var error: String = driver.configure(body, player, rig, mapping.get("root", "root"), clip)
		if not error.is_empty():
			_fail(error)
			return false
		var data: Dictionary = _data[asset]
		var travel := 0.0
		for entry in data.clips:
			if entry.name == "%s-loop" % clip:
				travel = float(entry.rootMotion.displacement[2])
		if travel <= 0.0:
			_fail("Distância de root motion inválida para %s/%s." % [asset, clip])
			return false
		var hips := rig.find_bone(mapping.get("hips", "hips"))
		var head := rig.find_bone(mapping.get("head", "head"))
		if mini(hips, head) < 0:
			_fail("Mapeamento de quadril ou cabeça ausente para %s." % asset)
			return false
		_part_label(body, LABELS[lane], rig.get_bone_global_rest(head).origin.y + 0.89, COLORS[lane])
		var legs: Array[Dictionary] = []
		for side in [1, -1]:
			var suffix := "-l" if side == 1 else "-r"
			var thigh: String = mapping.get("thigh" + suffix, "thigh" + suffix)
			var shin: String = mapping.get("shin" + suffix, "shin" + suffix)
			var foot: String = mapping.get("foot" + suffix, "foot" + suffix)
			var ik := LegIK.new()
			error = ik.configure(rig, thigh, shin, foot)
			if not error.is_empty():
				_fail(error)
				return false
			var foot_index := rig.find_bone(foot)
			var rest := rig.to_global(rig.get_bone_global_rest(foot_index).origin) - body.global_position
			var sole := Vector3(0.092, 0.081, 0.222) if asset == "scout" else Vector3(0.134, 0.094, 0.249)
			var marker: MeshInstance3D = _marker(legs.size()) if lane > 0 else null
			legs.append({"side": side, "solver": ik, "thigh": rig.find_bone(thigh), "foot": foot_index,
				"rest": rest, "sole": sole, "marker": marker,
				"previous_planted": false, "previous_target": Vector3.ZERO, "previous_ankle": Vector3.ZERO})
		_actors.append({"asset": asset, "body": body, "origin": body.global_position, "rig": rig, "hip": hips, "driver": driver,
			"root": rig.find_bone(mapping.get("root", "root")), "max_skeletal_root_error": 0.0,
			"duration": driver.duration_seconds(), "travel": travel, "legs": legs, "ik": lane > 0,
			"max_root_error": 0.0, "max_root_step_error": 0.0, "max_contact_error": 0.0, "max_contact_drift": 0.0,
			"terrain_height": 0.0, "surface_hits": {}, "grounded_samples": 0, "missing_supports": 0,
			"max_surface_tilt": 0.0, "max_sole_tilt_error": 0.0, "max_penetration": 0.0,
			"max_support_gap": 0.0, "sole_samples": 0,
			"max_ik_residual": 0.0, "max_pelvis_adjustment": 0.0, "planted_samples": 0, "clamped_contacts": 0, "flight_frames": 0})
	_tick(0.0)
	return _error.is_empty()

func _pelvis(actor: Dictionary, contacts: Array[Dictionary], elevation: float, solve_reach: bool) -> float:
	var rig: Skeleton3D = actor.rig
	var low := -INF
	var high := INF
	if not solve_reach:
		low = elevation
		high = elevation
	for i in range(contacts.size() if solve_reach else 0):
		var leg: Dictionary = actor.legs[i]
		var hip := rig.to_global(rig.get_bone_global_pose(leg.thigh).origin)
		var ankle: Vector3 = contacts[i].ankle
		var diff := ankle - hip
		var reach: float = leg.solver.rest_length() - 0.018
		var vertical := sqrt(maxf(0.0, reach * reach - diff.x * diff.x - diff.z * diff.z))
		low = maxf(low, diff.y - vertical)
		high = minf(high, diff.y + vertical)
	var correction := clampf(elevation, low, high) if low <= high else (low + high) / 2.0
	if absf(correction) > 0.00001:
		var parent_bone := rig.get_bone_parent(actor.hip)
		var parent_basis := rig.global_basis * rig.get_bone_global_pose(parent_bone).basis
		var shift := parent_basis.inverse() * (Vector3.UP * correction)
		rig.set_bone_pose_position(actor.hip, rig.get_bone_pose_position(actor.hip) + shift)
		rig.force_update_all_bone_transforms()
	return correction

func _tick(delta: float) -> void:
	_time += delta
	var space: PhysicsDirectSpaceState3D = get_world_3d().direct_space_state if _terrain_mode else null
	for actor in _actors:
		var rig: Skeleton3D = actor.rig
		var body: Node3D = actor.body
		var previous := body.global_position
		rig.reset_bone_poses()
		actor.driver.advance(delta)
		rig.force_update_all_bone_transforms()
		actor.max_skeletal_root_error = maxf(actor.max_skeletal_root_error,
			rig.get_bone_pose_position(actor.root).distance_to(rig.get_bone_rest(actor.root).origin))
		var speed: float = actor.travel / actor.duration
		actor.max_root_step_error = maxf(actor.max_root_step_error, (body.global_position - previous - FORWARD * speed * delta).length())
		actor.max_root_error = maxf(actor.max_root_error, body.global_position.distance_to(actor.origin + FORWARD * speed * _time))
		var contacts: Array[Dictionary] = []
		for leg in actor.legs:
			var gait := Gait.sample(actor.origin, FORWARD, _time, actor.duration, actor.travel, leg.side, leg.rest, _clip == "run")
			if space != null and actor.ik:
				var sole: Vector3 = leg.sole
				gait = TerrainContact.sample(space, gait, leg.rest.y, sole.x, sole.y, sole.z, FORWARD, TERRAIN_MASK)
			contacts.append(gait)
		if not contacts[0].planted and not contacts[1].planted:
			actor.flight_frames += 1
		if space != null:
			var hit := TerrainContact.ray(space, body.global_position, TERRAIN_MASK)
			if not hit.is_empty():
				var position: Vector3 = hit.position
				actor.terrain_height = lerpf(actor.terrain_height, position.y, 1.0 - exp(-12.0 * delta))
		if actor.ik or space != null:
			var correction := _pelvis(actor, contacts, actor.terrain_height, actor.ik)
			actor.max_pelvis_adjustment = maxf(actor.max_pelvis_adjustment, absf(correction))
		for i in contacts.size():
			var leg: Dictionary = actor.legs[i]
			var target: Dictionary = contacts[i]
			if actor.ik:
				var hip := rig.to_global(rig.get_bone_global_pose(leg.thigh).origin)
				var solved: Dictionary = leg.solver.solve(target.ankle, hip + FORWARD, target.up, FORWARD)
				if solved.has("error"):
					_fail(str(solved.error))
					return
				actor.max_ik_residual = maxf(actor.max_ik_residual, solved.residual_m)
				if target.planted and solved.clamped:
					actor.clamped_contacts += 1
				var marker: MeshInstance3D = leg.marker
				var ankle_target: Vector3 = target.ankle
				if space != null and target.planted and target.hit:
					var up: Vector3 = target.up
					var heading := FORWARD.slide(up).normalized()
					marker.global_position = target.point + up * 0.026
					marker.global_basis = Basis(up.cross(heading), up, heading)
				elif target.planted:
					marker.global_position = Vector3(ankle_target.x, target.ground + 0.021, ankle_target.z + 0.077)
					marker.scale = Vector3.ONE
				else:
					marker.global_position = ankle_target + Vector3.RIGHT * (leg.side * 0.18)
					marker.scale = Vector3.ONE * 0.23
			var ankle: Vector3 = leg.solver.ankle_global()
			if _capture_mode and space != null and actor.ik:
				_audit_sole(space, actor, leg, target, ankle)
			if target.planted:
				actor.planted_samples += 1
				actor.max_contact_error = maxf(actor.max_contact_error, ankle.distance_to(target.ankle))
				if leg.previous_planted and target.ankle.distance_to(leg.previous_target) < 0.00001:
					actor.max_contact_drift = maxf(actor.max_contact_drift, ankle.distance_to(leg.previous_ankle))
			leg.previous_ankle = ankle
			leg.previous_target = target.ankle
			leg.previous_planted = target.planted
	_update_view()

func _audit_sole(space: PhysicsDirectSpaceState3D, actor: Dictionary, leg: Dictionary, target: Dictionary, ankle: Vector3) -> void:
	if target.planted and not target.hit:
		actor.missing_supports += 1
	var up := TerrainAudit.foot_up(actor.rig, leg.foot)
	var sole: Vector3 = leg.sole
	var audit := TerrainAudit.measure(space, ankle, up, FORWARD, leg.rest.y, sole.x, sole.y, sole.z, TERRAIN_MASK)
	actor.sole_samples += int(audit.samples)
	actor.max_penetration = maxf(actor.max_penetration, audit.max_penetration_m)
	if target.planted and target.hit:
		var tag: String = target.tag
		if tag == "ramp":
			var normal: Vector3 = target.up
			tag = "ascent" if normal.dot(FORWARD) < 0.0 else "descent"
		actor.surface_hits[tag] = actor.surface_hits.get(tag, 0) + 1
		actor.max_surface_tilt = maxf(actor.max_surface_tilt, rad_to_deg(Vector3.UP.angle_to(target.up)))
		actor.max_sole_tilt_error = maxf(actor.max_sole_tilt_error, rad_to_deg(up.angle_to(target.up)))
		if target.grounded and int(audit.samples) > 0:
			actor.grounded_samples += 1
			actor.max_support_gap = maxf(actor.max_support_gap, audit.min_gap_m)

func _update_view() -> void:
	if _actors.is_empty():
		return
	for actor in _actors:
		for leg in actor.legs:
			if leg.marker != null:
				leg.marker.visible = _markers
	var a: Node3D = _actors[0].body
	var c: Node3D = _actors[2].body
	var center := (a.position.z + c.position.z) * 0.5
	if not _terrain_mode:
		_stage.position.z = floorf(center / 4.0) * 4.0
	var focus := Vector3(0, 1.28, center)
	_camera.position = focus + Vector3(3.25 if _terrain_mode else 2.25, 2.6, 7.15)
	_camera.look_at(focus)
	_status.text = "%s  ·  %s  ·  %.2f s  ·  BÍPEDE %.2f m  /  SCOUT %.2f m %s" % [
		"TERRENO IRREGULAR" if _terrain_mode else "PISTA PLANA", "MARCHA" if _clip == "walk" else "CORRIDA",
		_time, a.position.z, c.position.z, "· PAUSADO" if _paused else ""]

func _ik_edge_cases() -> bool:
	var actor := _actors[1]
	var rig: Skeleton3D = actor.rig
	var leg: Dictionary = actor.legs[0]
	var hip := rig.to_global(rig.get_bone_global_pose(leg.thigh).origin)
	for target in [hip + Vector3.DOWN * 3.0, hip]:
		var solved: Dictionary = leg.solver.solve(target, hip + FORWARD, Vector3.UP, FORWARD)
		if solved.has("error") or not is_finite(solved.residual_m) or solved.residual_m > CONTACT_TOLERANCE:
			_fail("IK não resolveu um alvo fora do alcance ou singular.")
			return false
		if target != hip and not solved.clamped:
			_fail("IK não limitou a extensão de um alvo inalcançável.")
			return false
	return true

func _root_edge_case() -> bool:
	var actor := _actors[0]
	var body: Node3D = actor.body
	body.rotate_y(PI / 2.0)
	var seconds: float = actor.duration * 2.25
	var applied: Vector3 = actor.driver.advance(seconds)
	var expected := Vector3.RIGHT * float(actor.travel) * 2.25
	var start: Vector3 = actor.origin
	if applied.distance_to(expected) > ROOT_TOLERANCE or body.global_position.distance_to(start + expected) > ROOT_TOLERANCE:
		_fail("Root motion avançou incorretamente ao atravessar duas voltas num corpo girado.")
		return false
	return true

func _terrain_edge_cases() -> bool:
	var space := get_world_3d().direct_space_state
	var outside := Vector3(1000.0, 0.0, 0.0)
	var gait := Gait.sample(outside, FORWARD, 0.0, 1.2, 0.60, 1, Vector3(0.195, 0.115, 0.0), false)
	var missing := TerrainContact.sample(space, gait, 0.115, 0.134, 0.094, 0.249, FORWARD, TERRAIN_MASK)
	var floor_hit := TerrainContact.ray(space, Vector3(0, 0, -0.5), TERRAIN_MASK)
	var under := TerrainAudit.measure(space, Vector3(0, 0.065, -0.5), Vector3.UP, FORWARD, 0.115, 0.134, 0.094, 0.249, TERRAIN_MASK)
	if missing.hit or missing.grounded or not (missing.ankle as Vector3).is_finite() or floor_hit.is_empty() \
		or not TerrainContact.ray(space, Vector3(0, 0, -0.5), 1).is_empty() \
		or int(under.samples) < 1 or float(under.max_penetration_m) < 0.03:
		_fail("A prova de colisão não detectou lacuna, máscara ou penetração intencional.")
		return false
	for expected in [[0.92, 0.104, "ramp"], [1.54, 0.20, "landing"], [1.87, 0.34, "step"], [5.10, 0.202, "ramp"]]:
		var hit := TerrainContact.ray(space, Vector3(0, 0, expected[0]), TERRAIN_MASK)
		if hit.is_empty() or absf(hit.position.y - float(expected[1])) > SOLE_TOLERANCE \
			or hit.collider.get_meta("terrain_kind", "") != expected[2]:
			_fail("Colisor %s não corresponde à geometria da pista." % expected[2])
			return false
	return true

func _capture() -> void:
	await get_tree().physics_frame
	if _terrain_mode and not _terrain_edge_cases():
		return
	if not _ik_edge_cases() or not _root_edge_case():
		return
	var report := {"godot_version": Engine.get_version_info().string, "renderer": RenderingServer.get_current_rendering_method(),
		"retarget_translation_scale": _data.scout.translationScale, "fixed_step_hz": 60,
		"terrain": _terrain_mode, "collision_mask": TERRAIN_MASK if _terrain_mode else 0, "clips": {}, "passed": true}
	if absf(float(report.retarget_translation_scale) - 1.0) < 0.08:
		_fail("O bípede e o destino não têm escalas suficientemente diferentes para o teste.")
		return
	for clip in ["walk", "run"]:
		await get_tree().physics_frame
		if not _start(clip):
			return
		var duration: float = _actors[0].duration
		var cycles := (11.0 if clip == "walk" else 7.0) if _terrain_mode else 2.0
		var photos: Dictionary = {"walk-contact": 0.18, "walk-after-wrap": 1.30} if clip == "walk" else {"run-flight": 0.45, "run-after-wrap": 1.23}
		if _terrain_mode:
			photos = {"terrain-walk-ramp": 1.50, "terrain-walk-step": 3.18, "terrain-walk-descent": 8.24} if clip == "walk" \
				else {"terrain-run-ramp": 1.09, "terrain-run-step": 2.01, "terrain-run-descent": 5.39}
		for frame in range(1, int(round(duration * cycles / STEP)) + 1):
			await get_tree().physics_frame
			_tick(STEP)
			if not _error.is_empty():
				return
			for picture in photos:
				if frame == int(round(float(photos[picture]) * duration / STEP)):
					await get_tree().process_frame
					await RenderingServer.frame_post_draw
					var image := get_viewport().get_texture().get_image()
					if image == null or image.is_empty() or image.save_png("res://captures/%s.png" % picture) != OK:
						_fail("Não foi possível capturar o viewport nativo do Godot.")
						return
		var stats: Array[Dictionary] = []
		for actor in _actors:
			var body: Node3D = actor.body
			var row := {"asset": actor.asset, "ik": actor.ik, "distance_m": body.position.z, "expected_m": actor.travel * cycles,
				"max_root_error_m": actor.max_root_error, "max_root_step_error_m": actor.max_root_step_error,
				"max_skeletal_root_error_m": actor.max_skeletal_root_error,
				"planted_samples": actor.planted_samples, "max_contact_error_m": actor.max_contact_error,
				"max_contact_drift_m_per_frame": actor.max_contact_drift, "max_ik_residual_m": actor.max_ik_residual,
				"max_pelvis_adjustment_m": actor.max_pelvis_adjustment, "clamped_contacts": actor.clamped_contacts,
				"flight_frames": actor.flight_frames}
			stats.append(row)
			var valid: bool = row.max_root_error_m <= ROOT_TOLERANCE and row.max_root_step_error_m <= ROOT_TOLERANCE \
				and row.max_skeletal_root_error_m <= CONTACT_TOLERANCE \
				and absf(row.distance_m - row.expected_m) <= ROOT_TOLERANCE and row.planted_samples >= 50 \
				and ((row.flight_frames == 0) if clip == "walk" else (row.flight_frames > 8))
			if actor.ik:
				valid = valid and row.max_contact_error_m <= CONTACT_TOLERANCE and row.max_contact_drift_m_per_frame <= CONTACT_TOLERANCE \
					and row.max_ik_residual_m <= CONTACT_TOLERANCE and row.clamped_contacts == 0
				if _terrain_mode:
					row["terrain"] = {"surface_hits": actor.surface_hits, "grounded_samples": actor.grounded_samples,
						"missing_supports": actor.missing_supports, "max_surface_tilt_deg": actor.max_surface_tilt,
						"max_sole_tilt_error_deg": actor.max_sole_tilt_error, "max_penetration_m": actor.max_penetration,
						"max_support_gap_m": actor.max_support_gap, "sole_samples": actor.sole_samples}
					valid = valid and actor.missing_supports == 0 and actor.grounded_samples >= 20 \
						and actor.surface_hits.has("ascent") and actor.surface_hits.has("descent") \
						and actor.surface_hits.has("step") and actor.surface_hits.has("landing") \
						and actor.max_surface_tilt >= 5.0 and actor.max_sole_tilt_error < 0.2 \
						and actor.max_penetration <= SOLE_TOLERANCE and actor.max_support_gap <= SOLE_TOLERANCE
			report.passed = report.passed and valid
		report.clips[clip] = stats
	var file := FileAccess.open("res://captures/visual-report.json", FileAccess.WRITE)
	if file == null:
		_fail("Não foi possível gravar o relatório visual.")
		return
	file.store_string(JSON.stringify(report, "  ") + "\n")
	file.close()
	if not report.passed:
		_fail("Locomoção fora da tolerância; veja captures/visual-report.json.")
	else:
		get_tree().quit.call_deferred(0)
