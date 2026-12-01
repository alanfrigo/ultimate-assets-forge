extends Node3D

const RootCharacter = preload("res://root_character.gd")
const EPS_M := 0.002
const PHASES := [
	["idle_start", "idle", 36, false],
	["walk_clear", "walk", 72, false],
	["run_into_wall", "run", 120, false],
	["run_after_turn", "run", 48, true],
	["idle_after_run", "idle", 36, false],
	["walk_after_idle", "walk", 36, false],
]

@onready var _body: RootCharacter = $Character
@onready var _wall: StaticBody3D = $Wall
@onready var _camera: Camera3D = $Camera3D
var _status: Label
var _capture := false
var _ready_to_step := false
var _requested_gait := "idle"
var _turn := 0.0
var _speeds := {"idle": 0.0}
var _source: Dictionary
var _phase_index := 0
var _phase: Dictionary
var _completed: Array[Dictionary] = []
var _screenshots: Array[String] = []
var _previous_pose: Array[Transform3D] = []
var _phase_origin: Vector3
var _phase_forward: Vector3
var _wall_limit_z: float
var _hips: int
var _thigh: int


func _ready() -> void:
	_capture = "--capture" in OS.get_cmdline_user_args()
	var asset := load("res://assets/biped.glb") as PackedScene
	if asset == null:
		_fail("GLB do bípede não importado. Prepare o projeto com controller3d.mjs.")
		return
	var error := _body.mount_avatar(asset)
	if not error.is_empty():
		_fail(error)
		return
	var rig := _body.skeleton
	_hips = rig.find_bone("hips")
	_thigh = rig.find_bone("thigh-l")
	if mini(_body.root_bone, mini(_hips, _thigh)) < 0:
		_fail("O rig precisa das juntas root, hips e thigh-l.")
		return
	var wall_shape := $Wall/CollisionShape3D.shape as BoxShape3D
	var capsule := $Character/CollisionShape3D.shape as CapsuleShape3D
	_wall_limit_z = _wall.position.z - wall_shape.size.z * 0.5 - capsule.radius
	_camera.position = Vector3(3.5, 2.6, -5.2)
	_camera.look_at(Vector3(0.45, 0.65, 0.62))
	_build_hud()
	if _capture:
		if DisplayServer.get_name() == "headless":
			_fail("A captura precisa de uma janela nativa do Godot.")
			return
		var parsed: Variant = JSON.parse_string(FileAccess.get_file_as_string("res://sources/controller3d.json"))
		if not parsed is Dictionary:
			_fail("Metadados do GLB ausentes.")
			return
		_source = parsed
		for clip in _source.clips:
			if clip.name in ["walk-loop", "run-loop"]:
				_speeds[clip.name.trim_suffix("-loop")] = float(clip.rootMotion.displacement[2]) / float(clip.duration)
		if not _speeds.has("walk") or not _speeds.has("run"):
			_fail("Metadados de marcha e corrida ausentes.")
			return
		_previous_pose.resize(rig.get_bone_count())
	_ready_to_step = true


func _physics_process(delta: float) -> void:
	if not _ready_to_step:
		return
	if _capture and _phase.is_empty():
		if not _begin_phase():
			return
	elif not _capture:
		_body.rotate_y(_turn)
		_turn = 0.0
		var error := _body.set_gait(_requested_gait)
		if not error.is_empty():
			_fail(error)
			return
	var origin := _body.global_position
	var wanted := _body.physics_step(delta)
	var travel := _horizontal(_body.global_position - origin)
	_status.text = "%s   ·   X %.2f m / Z %.2f m   ·   %s" % [
		_body.gait.to_upper(), _body.position.x, _body.position.z,
		"PAREDE + PISO" if _body.is_on_wall() else ("PISO" if _body.is_on_floor() else "NO AR")]
	if _capture:
		_measure(delta, wanted, travel)
		if _phase.ticks == int(PHASES[_phase_index][2]):
			_close_phase()


func _unhandled_key_input(event: InputEvent) -> void:
	if _capture or not event is InputEventKey or not event.pressed or event.echo:
		return
	match event.keycode:
		KEY_1: _requested_gait = "idle"
		KEY_2: _requested_gait = "walk"
		KEY_3: _requested_gait = "run"
		KEY_Q: _turn += PI / 2.0
		KEY_E: _turn -= PI / 2.0
		KEY_ESCAPE: get_tree().quit()


func _build_hud() -> void:
	var overlay := CanvasLayer.new()
	add_child(overlay)
	var panel := PanelContainer.new()
	var background := StyleBoxFlat.new()
	background.bg_color = Color("152033")
	background.content_margin_left = 20
	background.content_margin_right = 20
	background.content_margin_top = 14
	background.content_margin_bottom = 14
	background.corner_radius_bottom_right = 12
	panel.add_theme_stylebox_override("panel", background)
	overlay.add_child(panel)
	var lines := VBoxContainer.new()
	panel.add_child(lines)
	var title := Label.new()
	title.text = "FORGE / CONTROLADOR 3D"
	title.add_theme_font_size_override("font_size", 25)
	lines.add_child(title)
	var help := Label.new()
	help.text = "Prova nativa · 60 Hz · cápsula, piso e parede sólidos" if _capture else "1 Repouso   2 Marcha   3 Corrida   Q/E Virar 90°   Esc Sair"
	help.add_theme_color_override("font_color", Color("a9bed9"))
	lines.add_child(help)
	_status = Label.new()
	_status.add_theme_color_override("font_color", Color("79e8cb"))
	lines.add_child(_status)


func _begin_phase() -> bool:
	var spec: Array = PHASES[_phase_index]
	var rig := _body.skeleton
	_phase_origin = _body.global_position
	for bone in rig.get_bone_count():
		_previous_pose[bone] = rig.get_bone_pose(bone)
	if spec[3]:
		_body.rotate_y(PI / 2.0)
	_phase_forward = _body.global_basis.z
	var error := _body.set_gait(spec[1])
	if not error.is_empty():
		_fail(error)
		return false
	var pose_jump := 0.0
	for bone in rig.get_bone_count():
		pose_jump = maxf(pose_jump, _pose_error(_previous_pose[bone], rig.get_bone_pose(bone)))
	_phase = {"name": spec[0], "gait": spec[1], "yaw_degrees": _body.rotation_degrees.y,
		"ticks": 0, "seconds": 0.0, "floor_ticks": 0, "wall_ticks": 0, "held_ticks": 0,
		"held_run_ticks": 0, "max_consecutive_held_ticks": 0, "discarded_m": 0.0,
		"requested_m": 0.0, "distance_m": 0.0, "max_unblocked_error_m": 0.0, "max_root_step_error_m": 0.0,
		"max_root_pose_error": 0.0, "max_wall_penetration_m": 0.0, "max_floor_height_error_m": 0.0,
		"first_actual_m": 0.0, "first_requested_m": 0.0, "max_idle_thigh_error": 0.0,
		"max_hip_step_pose_error": 0.0, "max_thigh_step_pose_error": 0.0,
		"hip_pose_change": 0.0, "thigh_pose_change": 0.0, "transition_pose_jump": pose_jump,
		"transition_body_jump_m": _body.global_position.distance_to(_phase_origin)}
	return true


func _measure(delta: float, wanted: Vector3, travel: Vector3) -> void:
	var rig := _body.skeleton
	var expected := _phase_forward * float(_speeds[_body.gait]) * delta
	var wall_hit := false
	for index in _body.get_slide_collision_count():
		var hit := _body.get_slide_collision(index)
		for contact in hit.get_collision_count():
			if hit.get_collider(contact) == _wall and hit.get_normal(contact).dot(Vector3.FORWARD) > 0.99:
				wall_hit = true
	var held := wall_hit and wanted.z > 0.0 and travel.length() <= EPS_M * 0.25
	_phase.ticks += 1
	_phase.seconds += delta
	_phase.floor_ticks += int(_body.is_on_floor())
	_phase.wall_ticks += int(wall_hit)
	_phase.held_ticks += int(held)
	_phase.held_run_ticks = int(_phase.held_run_ticks) + 1 if held else 0
	_phase.max_consecutive_held_ticks = maxi(_phase.max_consecutive_held_ticks, _phase.held_run_ticks)
	_phase.requested_m += wanted.length()
	_phase.distance_m += travel.length()
	if wall_hit:
		_phase.discarded_m += maxf(wanted.z - travel.z, 0.0)
	else:
		_phase.max_unblocked_error_m = maxf(_phase.max_unblocked_error_m, travel.distance_to(expected))
	if _phase.ticks == 1:
		_phase.first_actual_m = travel.length()
		_phase.first_requested_m = wanted.length()
	_phase.max_root_step_error_m = maxf(_phase.max_root_step_error_m, wanted.distance_to(expected))
	_phase.max_wall_penetration_m = maxf(_phase.max_wall_penetration_m, _body.global_position.z - _wall_limit_z)
	_phase.max_floor_height_error_m = maxf(_phase.max_floor_height_error_m, absf(_body.global_position.y))
	_phase.max_root_pose_error = maxf(_phase.max_root_pose_error,
		_pose_error(rig.get_bone_pose(_body.root_bone), rig.get_bone_rest(_body.root_bone)))
	var hip_step := _pose_error(_previous_pose[_hips], rig.get_bone_pose(_hips))
	var thigh_step := _pose_error(_previous_pose[_thigh], rig.get_bone_pose(_thigh))
	_phase.max_hip_step_pose_error = maxf(_phase.max_hip_step_pose_error, hip_step)
	_phase.max_thigh_step_pose_error = maxf(_phase.max_thigh_step_pose_error, thigh_step)
	_phase.hip_pose_change += hip_step
	_phase.thigh_pose_change += thigh_step
	_previous_pose[_hips] = rig.get_bone_pose(_hips)
	_previous_pose[_thigh] = rig.get_bone_pose(_thigh)
	if _body.gait == "idle" and float(_phase.seconds) > RootCharacter.BLEND_SECONDS:
		_phase.max_idle_thigh_error = maxf(_phase.max_idle_thigh_error,
			_pose_error(rig.get_bone_pose(_thigh), rig.get_bone_rest(_thigh)))


func _close_phase() -> void:
	var settled := _horizontal(_body.global_position - _phase_origin)
	var expected_m := float(_speeds[_body.gait]) * float(_phase.seconds)
	_phase["actual_displacement_m"] = _vector(settled)
	_phase["expected_unblocked_m"] = expected_m
	var checks := {
		"grounded": _phase.floor_ticks == _phase.ticks and _phase.max_floor_height_error_m <= EPS_M,
		"wall_not_penetrated": _phase.max_wall_penetration_m <= EPS_M,
		"root_pose_preserved": _phase.max_root_pose_error <= EPS_M,
		"native_delta_matches_clip": _phase.max_root_step_error_m <= EPS_M * 0.1,
		"transition_continuous": _phase.transition_body_jump_m <= EPS_M
			and _phase.transition_pose_jump <= EPS_M and _phase.max_hip_step_pose_error <= 0.2
			and _phase.max_thigh_step_pose_error <= 0.25,
		"pose_animated": _phase.hip_pose_change > 0.01 and (
			_phase.max_idle_thigh_error <= EPS_M if _body.gait == "idle" else _phase.thigh_pose_change > 0.05),
		"unblocked_steps_match_clip": _phase.max_unblocked_error_m <= EPS_M,
	}
	match _phase.name:
		"run_into_wall":
			checks["solid_wall_holds_body"] = _phase.max_consecutive_held_ticks >= 45 and _phase.discarded_m >= 1.0 \
				and absf(_body.global_position.z - _wall_limit_z) <= 4.0 * _body.safe_margin and settled.z > 0.2
		"run_after_turn":
			checks["turn_leaves_no_motion_debt"] = settled.distance_to(Vector3.RIGHT * expected_m) <= EPS_M \
				and absf(_phase.first_actual_m - _phase.first_requested_m) <= EPS_M
		_:
			checks["expected_free_motion"] = settled.distance_to(_phase_forward * expected_m) <= EPS_M \
				and _phase.wall_ticks == 0
	_phase["checks"] = checks
	_phase["passed"] = not checks.values().has(false)
	_phase.erase("held_run_ticks")
	_completed.append(_phase)
	var shot := ""
	if _phase.name == "run_into_wall":
		shot = "controller3d.png"
	elif _phase.name == "run_after_turn":
		shot = "controller3d-turned.png"
	_phase = {}
	_phase_index += 1
	if not shot.is_empty():
		_ready_to_step = false
		_save_screenshot(shot)
	elif _phase_index == PHASES.size():
		_write_report()


func _save_screenshot(filename: String) -> void:
	await RenderingServer.frame_post_draw
	var image := get_viewport().get_texture().get_image()
	if image == null or image.is_empty() or image.save_png("res://captures/" + filename) != OK:
		_fail("Não foi possível salvar %s." % filename)
		return
	_screenshots.append(filename)
	_ready_to_step = true


func _write_report() -> void:
	_ready_to_step = false
	var passed := _screenshots.size() == 2
	for phase in _completed:
		passed = passed and phase.passed
	var report := {"passed": passed, "godot_version": Engine.get_version_info().string,
		"renderer": RenderingServer.get_current_rendering_method(), "physics_hz": Engine.physics_ticks_per_second,
		"wall_body_limit_z_m": _wall_limit_z, "asset_source": _source.asset_source,
		"asset_sha256": _source.asset_sha256, "screenshots": _screenshots, "phases": _completed}
	var file := FileAccess.open("res://captures/physics-report.json", FileAccess.WRITE)
	if file == null:
		_fail("Não foi possível salvar physics-report.json.")
		return
	file.store_string(JSON.stringify(report, "  ", true, true) + "\n")
	file.close()
	if passed:
		get_tree().quit()
	else:
		_fail("Falha na prova física. Consulte captures/physics-report.json.")


func _pose_error(a: Transform3D, b: Transform3D) -> float:
	return maxf(a.origin.distance_to(b.origin), maxf(a.basis.x.distance_to(b.basis.x),
		maxf(a.basis.y.distance_to(b.basis.y), a.basis.z.distance_to(b.basis.z))))


func _horizontal(v: Vector3) -> Vector3:
	return Vector3(v.x, 0.0, v.z)


func _vector(v: Vector3) -> Array[float]:
	return [v.x, v.y, v.z]


func _fail(message: String) -> void:
	_ready_to_step = false
	push_error(message)
	get_tree().quit(1)
