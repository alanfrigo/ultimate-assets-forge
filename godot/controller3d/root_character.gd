extends CharacterBody3D

const RootDriver = preload("res://root_driver.gd")
const BLEND_SECONDS := 0.16

var gait := ""
var skeleton: Skeleton3D
var root_bone := -1
var _player: AnimationPlayer
var _driver := RootDriver.new()
var _from_pose: Array[Transform3D] = []
var _blend_elapsed := 0.0


func mount_avatar(scene: PackedScene) -> String:
	var avatar := scene.instantiate()
	add_child(avatar)
	var rigs := avatar.find_children("*", "Skeleton3D", true, false)
	var players := avatar.find_children("*", "AnimationPlayer", true, false)
	if rigs.size() != 1 or players.size() != 1:
		return "O GLB precisa de um Skeleton3D e um AnimationPlayer."
	skeleton = rigs[0] as Skeleton3D
	_player = players[0] as AnimationPlayer
	_player.callback_mode_process = AnimationMixer.ANIMATION_CALLBACK_MODE_PROCESS_MANUAL
	root_bone = skeleton.find_bone("root")
	return set_gait("idle")


func set_gait(next: String) -> String:
	if next == gait:
		return ""
	var clip := "%s-loop" % next
	# Godot's glTF importer may consume the -loop naming suffix.
	if not _player.has_animation(clip):
		clip = next
	if not _player.has_animation(clip) or _player.get_animation(clip).loop_mode != Animation.LOOP_LINEAR:
		return "O GLB não contém o ciclo linear %s. Clipes importados: %s." % [next, _player.get_animation_list()]
	_from_pose.clear()
	if not gait.is_empty():
		for bone in skeleton.get_bone_count():
			_from_pose.append(skeleton.get_bone_pose(bone))
		_blend_elapsed = 0.0
	_driver.stop()
	_player.stop(true)
	skeleton.reset_bone_poses()
	if next == "idle":
		_player.play(clip)
		_player.advance(0.0)
	else:
		var error: String = _driver.configure(self, _player, skeleton, "root", clip)
		if not error.is_empty():
			return error
	gait = next
	_blend_pose(0.0)
	return ""


func physics_step(delta: float) -> Vector3:
	# Reset channels absent from the new animation; yesterday's blended pose is not input.
	skeleton.reset_bone_poses()
	var step := Vector3.ZERO
	if gait == "idle":
		_player.advance(delta)
	else:
		step = _driver.advance(delta, false)
	_blend_pose(delta)
	# The controller consumes only this tick's horizontal delta. The physics solver
	# owns position and gravity; any motion rejected by a collider is discarded.
	velocity.x = step.x / delta
	velocity.z = step.z / delta
	velocity.y += get_gravity().y * delta
	move_and_slide()
	return step


func _blend_pose(delta: float) -> void:
	if _from_pose.is_empty():
		return
	_blend_elapsed += delta
	if _blend_elapsed >= BLEND_SECONDS:
		_from_pose.clear()
		return
	var weight := smoothstep(0.0, BLEND_SECONDS, _blend_elapsed)
	for bone in _from_pose.size():
		skeleton.set_bone_pose(bone, _from_pose[bone].interpolate_with(skeleton.get_bone_pose(bone), weight))
