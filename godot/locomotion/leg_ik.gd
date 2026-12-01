extends RefCounted

const LENGTH_EPS := 1.0e-8
const PLANE_EPS := 1.0e-4
const SCALE_EPS := 1.0e-4
# Forge GLB characters face +Z in the rest ground frame.
const REST_FORWARD := Vector3.BACK

var _skeleton: Skeleton3D
var _thigh := -1
var _shin := -1
var _foot := -1
var _parent := -1
var _rest_reach := 0.0
var _rest_aim := Vector3.DOWN
var _rest_normal := Vector3.RIGHT
var _last_normal := Vector3.RIGHT
var _thigh_normal := Vector3.RIGHT
var _shin_normal := Vector3.RIGHT
var _rest_foot := Basis.IDENTITY


func configure(skeleton: Skeleton3D, thigh: String, shin: String, foot: String) -> String:
	_skeleton = null
	if not is_instance_valid(skeleton):
		return "Leg IK requires a Skeleton3D."
	var thigh_idx := skeleton.find_bone(thigh)
	var shin_idx := skeleton.find_bone(shin)
	var foot_idx := skeleton.find_bone(foot)
	if mini(thigh_idx, mini(shin_idx, foot_idx)) < 0:
		return "Leg IK could not find all bones: %s, %s, %s." % [thigh, shin, foot]
	if skeleton.get_bone_parent(shin_idx) != thigh_idx or skeleton.get_bone_parent(foot_idx) != shin_idx:
		return "Leg IK needs a direct thigh → shin → foot chain."

	var parent_idx := skeleton.get_bone_parent(thigh_idx)
	var parent_rest := skeleton.get_bone_global_rest(parent_idx).basis if parent_idx >= 0 else Basis.IDENTITY
	var thigh_rest := skeleton.get_bone_global_rest(thigh_idx)
	var shin_rest := skeleton.get_bone_global_rest(shin_idx)
	var foot_rest := skeleton.get_bone_global_rest(foot_idx)
	var upper := shin_rest.origin - thigh_rest.origin
	var lower := foot_rest.origin - shin_rest.origin
	var upper_len := upper.length()
	var lower_len := lower.length()
	if not is_finite(upper_len + lower_len) or minf(upper_len, lower_len) <= LENGTH_EPS:
		return "Leg IK rest segments must have positive, finite lengths."
	if not (_is_uniform_basis(parent_rest) and _is_uniform_basis(thigh_rest.basis)
			and _is_uniform_basis(shin_rest.basis) and _is_uniform_basis(foot_rest.basis)):
		return "Leg IK requires rest transforms with positive uniform scale."

	var rest_aim := upper + lower
	if rest_aim.length_squared() <= LENGTH_EPS * LENGTH_EPS:
		rest_aim = upper
	rest_aim = rest_aim.normalized()
	var normal := rest_aim.cross(upper / upper_len)
	if normal.length_squared() <= PLANE_EPS * PLANE_EPS:
		normal = rest_aim.cross(REST_FORWARD)
	if normal.length_squared() <= PLANE_EPS * PLANE_EPS:
		normal = _orthogonal(rest_aim)
	normal = normal.normalized()
	var to_parent := parent_rest.orthonormalized().transposed()
	_rest_aim = to_parent * rest_aim
	_rest_normal = to_parent * normal
	_last_normal = _rest_normal
	_thigh_normal = thigh_rest.basis.orthonormalized().transposed() * normal
	_shin_normal = shin_rest.basis.orthonormalized().transposed() * normal
	_rest_foot = foot_rest.basis.orthonormalized()
	_rest_reach = upper_len + lower_len
	_skeleton = skeleton
	_thigh = thigh_idx
	_shin = shin_idx
	_foot = foot_idx
	_parent = parent_idx
	return ""


func ankle_global() -> Vector3:
	if not is_instance_valid(_skeleton) or not _skeleton.is_inside_tree():
		return Vector3.ZERO
	return _skeleton.global_transform * _skeleton.get_bone_global_pose(_foot).origin


func rest_length() -> float:
	if not is_instance_valid(_skeleton):
		return 0.0
	var basis := _skeleton.global_basis if _skeleton.is_inside_tree() else _skeleton.basis
	return _rest_reach * basis.x.length()


# Inputs are a world ankle point, a world knee pole point, and two world directions.
# error_m is ankle-to-request; residual_m is ankle-to-feasible-target.
func solve(target_global: Vector3, pole_global: Vector3, sole_up: Vector3 = Vector3.UP,
		forward: Vector3 = Vector3.FORWARD) -> Dictionary:
	if not is_instance_valid(_skeleton) or not _skeleton.is_inside_tree():
		return {"error": "Leg IK requires a configured skeleton in the scene tree."}
	if not (target_global.is_finite() and pole_global.is_finite() and sole_up.is_finite() and forward.is_finite()):
		return {"error": "Leg IK inputs must be finite."}
	if _skeleton.show_rest_only or not (_skeleton.is_bone_enabled(_thigh)
			and _skeleton.is_bone_enabled(_shin) and _skeleton.is_bone_enabled(_foot)):
		return {"error": "Leg IK requires enabled pose bones."}

	# Solve in the thigh parent's frame. Sampled translations/scales stay untouched.
	var world_from_skeleton := _skeleton.global_transform
	var world_from_parent := world_from_skeleton
	if _parent >= 0:
		world_from_parent *= _skeleton.get_bone_global_pose(_parent)
	var thigh_scale := _skeleton.get_bone_pose_scale(_thigh)
	var shin_scale := _skeleton.get_bone_pose_scale(_shin)
	if not (_is_uniform_basis(world_from_parent.basis) and _is_uniform_scale(thigh_scale) and _is_uniform_scale(shin_scale)):
		return {"error": "Leg IK requires positive uniform scale along the chain."}

	var upper_offset := _skeleton.get_bone_pose_position(_shin)
	var lower_offset := _skeleton.get_bone_pose_position(_foot)
	var a := upper_offset.length() * thigh_scale.x
	var b := lower_offset.length() * thigh_scale.x * shin_scale.x
	var reach := a + b
	if not is_finite(reach) or minf(a, b) <= LENGTH_EPS:
		return {"error": "Leg IK pose segments must have positive, finite lengths."}
	var hip_global := world_from_parent * _skeleton.get_bone_pose_position(_thigh)
	var to_parent := world_from_parent.basis.inverse()
	var offset := to_parent * (target_global - hip_global)
	var requested := offset.length()
	if not is_finite(requested):
		return {"error": "Leg IK target is outside finite pose coordinates."}
	var aim := offset / requested if requested > 0.0 else _rest_aim
	var near := absf(a - b)
	var distance := clampf(requested, near, reach)
	var clamped := requested != distance

	var pole := to_parent * (pole_global - hip_global)
	var normal := aim.cross(pole)
	var pole_threshold := PLANE_EPS * maxf(reach, pole.length())
	if normal.length_squared() > pole_threshold * pole_threshold:
		normal = normal.normalized()
		_last_normal = normal
	else:
		normal = _project(_last_normal, aim)
		if normal.length_squared() <= PLANE_EPS * PLANE_EPS:
			normal = _project(_rest_normal, aim)
		if normal.length_squared() <= PLANE_EPS * PLANE_EPS:
			normal = _orthogonal(aim)
		normal = normal.normalized()
	var bend := normal.cross(aim)

	# At an exact equal-length fold the hip and ankle coincide; the pole chooses
	# the knee position. Otherwise factor the triangle height to stay stable at
	# both exact reach boundaries, avoiding subtraction of squared lengths.
	var upper_dir := bend
	var lower_dir := -bend
	if distance > 0.0:
		var difference := (a - b) / distance
		var across := 0.5 * sqrt(maxf(0.0, (reach - distance) * (reach + distance) * (1.0 - absf(difference)) * (1.0 + absf(difference))))
		var along := 0.5 * (distance + difference * reach)
		upper_dir = aim * along + bend * across
		lower_dir = aim * (distance - along) - bend * across

	var thigh_basis := _segment_frame(upper_dir, normal) * _segment_frame(upper_offset, _thigh_normal).transposed()
	var shin_basis := _segment_frame(lower_dir, normal) * _segment_frame(lower_offset, _shin_normal).transposed()
	var up := (to_parent * sole_up).normalized() if sole_up != Vector3.ZERO else (to_parent * Vector3.UP).normalized()
	var heading := _project((to_parent * forward).normalized(), up)
	if heading.length_squared() <= PLANE_EPS * PLANE_EPS:
		heading = _project((to_parent * (world_from_skeleton.basis * REST_FORWARD)).normalized(), up)
	if heading.length_squared() <= PLANE_EPS * PLANE_EPS:
		heading = _orthogonal(up)
	heading = heading.normalized()
	var foot_basis := Basis(up.cross(heading), up, heading) * _rest_foot

	_skeleton.set_bone_pose_rotation(_thigh, thigh_basis.get_rotation_quaternion())
	_skeleton.set_bone_pose_rotation(_shin, (thigh_basis.transposed() * shin_basis).get_rotation_quaternion())
	_skeleton.set_bone_pose_rotation(_foot, (shin_basis.transposed() * foot_basis).get_rotation_quaternion())
	_skeleton.force_update_bone_child_transform(_thigh)

	var ankle := world_from_skeleton * _skeleton.get_bone_global_pose(_foot).origin
	var feasible := hip_global + world_from_parent.basis * (aim * distance) if clamped else target_global
	return {
		"ankle_global": ankle,
		"knee_global": world_from_skeleton * _skeleton.get_bone_global_pose(_shin).origin,
		"feasible_target_global": feasible,
		"error_m": ankle.distance_to(target_global),
		"residual_m": ankle.distance_to(feasible),
		"clamped": clamped,
	}


func _project(direction: Vector3, normal: Vector3) -> Vector3:
	return direction - normal * direction.dot(normal)


func _orthogonal(axis: Vector3) -> Vector3:
	return axis.cross(Vector3.UP if absf(axis.y) < 0.9 else Vector3.RIGHT)


func _segment_frame(direction: Vector3, plane_normal: Vector3) -> Basis:
	var x := direction.normalized()
	var y := plane_normal.cross(x)
	if y.length_squared() <= PLANE_EPS * PLANE_EPS:
		y = _orthogonal(x)
	y = y.normalized()
	return Basis(x, y, x.cross(y))


func _is_uniform_scale(scale: Vector3) -> bool:
	var tolerance := scale.x * SCALE_EPS
	return scale.is_finite() and scale.x > 0.0 and absf(scale.y - scale.x) <= tolerance and absf(scale.z - scale.x) <= tolerance


func _is_uniform_basis(basis: Basis) -> bool:
	var scale := basis.x.length()
	if not is_finite(scale) or scale <= 0.0:
		return false
	var x := basis.x / scale
	var y := basis.y / scale
	var z := basis.z / scale
	return (absf(y.length_squared() - 1.0) <= SCALE_EPS and absf(z.length_squared() - 1.0) <= SCALE_EPS
		and absf(x.dot(y)) <= SCALE_EPS and absf(x.dot(z)) <= SCALE_EPS and absf(y.dot(z)) <= SCALE_EPS
		and x.cross(y).dot(z) > 0.0)
