extends RefCounted

# Both ends extend beyond the course geometry for the expected stance and swing
# heights. Starting above the sole also detects points already below the surface.
const PROBE_REACH := Vector3.UP * 2.0


# Godot's global bone poses and rests are in skeleton space. The GLB sole is
# Y-up in the rest skeleton frame, not necessarily in the foot bone's local frame.
static func foot_up(rig: Skeleton3D, foot: int) -> Vector3:
	var pose := rig.get_bone_global_pose(foot).basis
	var rest := rig.get_bone_global_rest(foot).basis
	return (rig.global_basis * (pose * (rest.inverse() * Vector3.UP))).normalized()


# Supply realized world pose and dimensions in meters; heel and toe are positive
# distances behind and ahead of the ankle. samples is the number of collision hits
# out of five. No surface hit leaves min_gap_m at INF (no observed support).
static func measure(space: PhysicsDirectSpaceState3D, ankle: Vector3, up: Vector3,
		forward: Vector3, sole_height: float, half_width: float, heel: float,
		toe: float, mask: int = 8) -> Dictionary:
	var normal := up.normalized()
	var right := normal.cross(forward).normalized()
	var heading := right.cross(normal)
	var sole := ankle - normal * sole_height
	var front := sole + heading * toe
	var back := sole - heading * heel
	var side := right * half_width
	var query := PhysicsRayQueryParameters3D.new()
	query.collision_mask = mask
	var min_gap := INF
	var samples := 0
	for i in 5:
		var point: Vector3
		if i == 4:
			point = (front + back) * 0.5
		else:
			var edge := front if i < 2 else back
			point = edge + (side if i % 2 == 0 else -side)
		query.from = point + PROBE_REACH
		query.to = point - PROBE_REACH
		var hit := space.intersect_ray(query)
		if not hit.is_empty():
			var surface: Vector3 = hit.position
			min_gap = minf(min_gap, point.y - surface.y)
			samples += 1
	return {"max_penetration_m": maxf(0.0, -min_gap), "min_gap_m": min_gap, "samples": samples}
