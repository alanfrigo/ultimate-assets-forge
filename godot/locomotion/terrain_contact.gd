extends RefCounted

const RAY_ABOVE := 0.75
const RAY_BELOW := 1.50
const WALKABLE_UP := 0.6691306064 # cos(48 degrees)
const CONTACT_EPS := 0.002
const LOOK_DISTANCE := 0.20
const EDGE_REFINEMENTS := 7


## Cast downward from a ground-height hint. An empty result is not support.
static func ray(space: PhysicsDirectSpaceState3D, world_position: Vector3,
		mask: int = 8, exclude: Array[RID] = []) -> Dictionary:
	var hit := _cast(space, _query(mask, exclude), world_position)
	return hit if _walkable(hit) else {}


## Heel and toe are the positive reaches behind and in front of the ankle.
## `planted` is the gait phase; `grounded` additionally requires center contact.
static func sample(space: PhysicsDirectSpaceState3D, gait: Dictionary, sole_height: float,
		half_width: float, heel: float, toe: float, forward: Vector3, mask: int = 8,
		exclude: Array[RID] = []) -> Dictionary:
	var query := _query(mask, exclude)
	var start: Vector3 = gait.start_anchor
	var heading := Vector3(forward.x, 0.0, forward.z).normalized()
	var midpoint := (toe - heel) * 0.5
	var takeoff := _landing(space, query, start, heading, sole_height, half_width, heel, midpoint, toe)
	if gait.planted:
		return _result(start, takeoff, sole_height, midpoint, takeoff.height, true)

	var finish: Vector3 = gait.end_anchor
	var progress: float = gait.progress
	var touchdown := _landing(space, query, finish, heading, sole_height, half_width, heel, midpoint, toe)
	var from_frame: Basis = takeoff.frame
	var to_frame: Basis = touchdown.frame
	var frame := _frame(heading, from_frame.y.lerp(to_frame.y, progress).normalized())
	var anchor := start.lerp(finish, progress)
	var center := -frame.y * sole_height + frame.z * midpoint
	var center_hit := _cast(space, query, anchor + center)
	var fit := _footprint(space, query, anchor, frame, sole_height, half_width, heel, midpoint, toe, center_hit)
	var height := maxf(lerpf(takeoff.height, touchdown.height, progress) + gait.lift, fit.height)
	var travel := Vector3(finish.x - start.x, 0.0, finish.z - start.z)
	# Fade the look range at liftoff and touchdown so neither pose departs from its anchor fit.
	var reach := minf(LOOK_DISTANCE, travel.length() * minf(progress, 1.0 - progress))
	if reach > 0.0:
		var direction := travel.normalized()
		var along_heading := direction.dot(heading) >= 0.0
		var front := toe if along_heading else -heel
		var back := -heel if along_heading else toe
		var sole := -frame.y * sole_height
		for side in range(-1, 2):
			var strip := sole + frame.x * (half_width * side)
			height = _edge_clearance(space, query, anchor, strip + frame.z * front, direction, reach, height)
			height = _edge_clearance(space, query, anchor, strip + frame.z * back, -direction, reach, height)
	return _result(anchor, fit, sole_height, midpoint, height, false)


static func _query(mask: int, exclude: Array[RID]) -> PhysicsRayQueryParameters3D:
	var query := PhysicsRayQueryParameters3D.new()
	query.collision_mask = mask
	query.exclude = exclude
	query.hit_back_faces = false
	return query


static func _cast(space: PhysicsDirectSpaceState3D, query: PhysicsRayQueryParameters3D,
		at: Vector3) -> Dictionary:
	query.from = at + Vector3.UP * RAY_ABOVE
	query.to = at - Vector3.UP * RAY_BELOW
	return space.intersect_ray(query)


static func _walkable(hit: Dictionary) -> bool:
	return not hit.is_empty() and hit.normal.y >= WALKABLE_UP


static func _frame(heading: Vector3, up: Vector3) -> Basis:
	var tangent := (heading - up * heading.dot(up)).normalized()
	return Basis(up.cross(tangent), up, tangent)


static func _landing(space: PhysicsDirectSpaceState3D, query: PhysicsRayQueryParameters3D,
		anchor: Vector3, heading: Vector3, sole_height: float, half_width: float, heel: float,
		midpoint: float, toe: float) -> Dictionary:
	# Only the center chooses tilt, not the corners that may straddle a ledge.
	var center_hit := _cast(space, query, anchor + heading * midpoint)
	var up: Vector3 = center_hit.normal if _walkable(center_hit) else Vector3.UP
	var frame := _frame(heading, up)
	if up != Vector3.UP:
		center_hit = _cast(space, query, anchor - up * sole_height + frame.z * midpoint)
	var fit := _footprint(space, query, anchor, frame, sole_height, half_width, heel, midpoint, toe, center_hit)
	if fit.height == -INF:
		fit.height = anchor.y + up.y * sole_height - frame.z.y * midpoint
	return fit


static func _footprint(space: PhysicsDirectSpaceState3D, query: PhysicsRayQueryParameters3D,
		anchor: Vector3, frame: Basis, sole_height: float, half_width: float, heel: float,
		midpoint: float, toe: float, center_hit: Dictionary) -> Dictionary:
	var sole := -frame.y * sole_height
	var center := sole + frame.z * midpoint
	var center_walkable := _walkable(center_hit)
	var center_height := -INF
	if not center_hit.is_empty() and center_hit.normal.y > 0.0:
		center_height = center_hit.position.y - center.y
	var height := center_height
	var edge_height := -INF
	var edge_hit: Dictionary = {}
	for row in range(-1, 2):
		var length := -heel if row < 0 else (toe if row > 0 else midpoint)
		var line := sole + frame.z * length
		for side in range(-1, 2):
			if row == 0 and side == 0:
				continue
			var offset := line + frame.x * (half_width * side)
			var hit := _cast(space, query, anchor + offset)
			if hit.is_empty() or hit.normal.y <= 0.0:
				continue
			# Translate each measured surface height back to its required ankle height.
			var required: float = hit.position.y - offset.y
			height = maxf(height, required)
			if not center_walkable and required > edge_height and _walkable(hit):
				edge_height = required
				edge_hit = hit
	return {
		"frame": frame,
		"height": height,
		"support": center_hit if center_walkable else edge_hit,
		"grounded": center_walkable and height - center_height <= CONTACT_EPS,
	}


static func _edge_clearance(space: PhysicsDirectSpaceState3D, query: PhysicsRayQueryParameters3D,
		anchor: Vector3, offset: Vector3, direction: Vector3, reach: float, height: float) -> float:
	var center := anchor + offset
	var ahead := _cast(space, query, center + direction * reach)
	if not _walkable(ahead):
		return height
	var normal: Vector3 = ahead.normal
	var slope := -normal.dot(direction) / normal.y
	var plane_here: float = ahead.position.y - slope * reach
	var required := plane_here - offset.y
	if required <= height:
		return height
	# Find where the neighboring surface begins. Using its plane instead of its
	# measured height avoids anticipating an ordinary continuation of a slope.
	var near := 0.0
	var far := reach
	for _step in EDGE_REFINEMENTS:
		var distance := (near + far) * 0.5
		var hit := _cast(space, query, center + direction * distance)
		if not hit.is_empty() and hit.position.y >= plane_here + slope * distance - CONTACT_EPS:
			far = distance
		else:
			near = distance
	return lerpf(required, height, smoothstep(0.0, reach, near))


static func _result(anchor: Vector3, fit: Dictionary, sole_height: float, midpoint: float,
		height: float, planted: bool) -> Dictionary:
	var frame: Basis = fit.frame
	var ankle := Vector3(anchor.x, height, anchor.z)
	var support: Dictionary = fit.support
	var hit := not support.is_empty()
	var point := ankle - frame.y * sole_height + frame.z * midpoint
	var ground := anchor.y
	var tag := ""
	if hit:
		point = support.position
		ground = point.y
		var collider: Object = support.collider
		tag = str(collider.get_meta(&"terrain_kind", "terrain"))
	return {
		"ankle": ankle,
		"up": frame.y,
		"planted": planted,
		"grounded": planted and fit.grounded,
		"ground": ground,
		"hit": hit,
		"point": point,
		"tag": tag,
	}
