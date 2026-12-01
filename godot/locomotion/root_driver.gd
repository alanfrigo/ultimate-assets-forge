extends RefCounted

var _tree: AnimationTree
var _body: Node3D
var _skeleton: Skeleton3D
var _bone_index: int
var _has_root_scale := false
var _elapsed := 0.0
var _duration := 0.0


func configure(body: Node3D, player: AnimationPlayer, skeleton: Skeleton3D, root_joint: String, clip: String) -> String:
	if not body.is_inside_tree() or not player.is_inside_tree() or not skeleton.is_inside_tree():
		return "Root motion needs a body, player and skeleton in the scene tree."
	if body != skeleton and not body.is_ancestor_of(skeleton):
		return "The root motion body must contain the skeleton."
	var bone := skeleton.find_bone(root_joint)
	if bone < 0 or skeleton.get_bone_parent(bone) != -1:
		return "Root motion joint '%s' is not a parentless bone." % root_joint
	if not player.has_animation(clip):
		return "Root motion clip '%s' is missing." % clip
	var animation := player.get_animation(clip)
	if animation.loop_mode != Animation.LOOP_LINEAR or animation.length <= 0.0:
		return "Root motion clip '%s' must have a positive duration and a linear loop." % clip
	var animation_root := player.get_node_or_null(player.root_node)
	if animation_root == null:
		return "The animation player's track root could not be resolved."
	var position_track := NodePath()
	for index in animation.get_track_count():
		if not animation.track_is_enabled(index) or animation.track_get_type(index) != Animation.TYPE_POSITION_3D:
			continue
		var path := animation.track_get_path(index)
		if path.get_subname_count() != 1 or path.get_subname(0) != root_joint:
			continue
		var target := animation_root
		if path.get_name_count() > 0:
			target = animation_root.get_node_or_null(NodePath(path.get_concatenated_names()))
		if target != skeleton:
			continue
		if not position_track.is_empty():
			return "Root motion clip '%s' has multiple position tracks for '%s'." % [clip, root_joint]
		if animation.track_get_key_count(index) < 2:
			return "Root motion clip '%s' needs at least two root position keys." % clip
		position_track = path
	if position_track.is_empty():
		return "Root motion clip '%s' has no position track targeting '%s'." % [clip, root_joint]

	stop()
	_body = body
	_skeleton = skeleton
	_bone_index = bone
	var scale_track := animation.find_track(position_track, Animation.TYPE_SCALE_3D)
	_has_root_scale = scale_track >= 0 and animation.track_is_enabled(scale_track)
	_elapsed = 0.0
	_duration = animation.length
	player.stop(true)
	# The tree suppresses the tracked bone's pose channels rather than resetting them.
	skeleton.reset_bone_pose(bone)
	var node := AnimationNodeAnimation.new()
	node.animation = clip
	_tree = AnimationTree.new()
	_tree.active = false
	_tree.callback_mode_process = AnimationMixer.ANIMATION_CALLBACK_MODE_PROCESS_MANUAL
	_tree.tree_root = node
	_tree.anim_player = NodePath("..")
	_tree.root_motion_track = position_track
	# The position keys are in the root bone's parent space, not its rotated axes.
	_tree.root_motion_local = false
	player.add_child(_tree)
	_tree.active = true
	_tree.advance(0.0)
	_apply_root_scale()
	return ""


func advance(seconds: float, apply_to_body := true) -> Vector3:
	# Physics-controlled callers consume the world delta via their own movement solver.
	if not is_instance_valid(_tree) or not is_finite(seconds) or seconds < 0.0:
		return Vector3.ZERO
	if seconds == 0.0:
		_tree.advance(0.0)
		_apply_root_scale()
		return Vector3.ZERO
	var movement := Vector3.ZERO
	var remaining := seconds
	# Native extraction handles a loop seam, but a step spanning whole cycles
	# could otherwise alias the wrapped start and end times to the same point.
	var max_step := _duration * 0.5
	while remaining > 0.0:
		var step := minf(remaining, max_step)
		_tree.advance(step)
		movement += _skeleton.global_basis * _tree.get_root_motion_position()
		remaining -= step
	_apply_root_scale()
	if apply_to_body:
		_body.global_position += movement
	_elapsed += seconds
	return movement


func stop() -> void:
	if is_instance_valid(_tree):
		_tree.free()
	_tree = null
	_body = null
	_skeleton = null
	_elapsed = 0.0
	_duration = 0.0


func time_seconds() -> float:
	return _elapsed


func duration_seconds() -> float:
	return _duration


func _apply_root_scale() -> void:
	# Godot extracts every transform component at root_motion_track. A scale
	# channel is still a pose channel, so apply the sampled scale, not its delta.
	if _has_root_scale:
		_skeleton.set_bone_pose_scale(_bone_index, _tree.get_root_motion_scale_accumulator())
