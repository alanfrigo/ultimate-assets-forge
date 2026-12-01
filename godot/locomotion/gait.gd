extends RefCounted

const WALK_STANCE := 0.58
const RUN_STANCE := 0.40
const WALK_CLEARANCE := 0.10
const RUN_CLEARANCE := 0.17


## `elapsed` is unwrapped time since `origin`; `distance` is root travel per clip cycle.
## `rest` is the ankle offset in the +Z-facing rest pose, with Y measured from the sole.
## Positive `side` touches down at cycle start; negative `side` starts half a cycle later.
## Anchors are the current and next touchdown at `origin.y`; flat ankle height is relative to Y=0.
static func sample(
	origin: Vector3,
	forward: Vector3,
	elapsed: float,
	duration: float,
	distance: float,
	side: int,
	rest: Vector3,
	run: bool,
) -> Dictionary:
	var heading := Vector3(forward.x, 0.0, forward.z).normalized()
	var lane := origin + Vector3.UP.cross(heading) * rest.x + heading * rest.z
	var start_anchor := lane
	var end_anchor := lane
	var planted := true
	var stance_fraction := 1.0
	var progress := 0.0
	var lift := 0.0
	if duration > 0.0 and distance != 0.0:
		stance_fraction = RUN_STANCE if run else WALK_STANCE
		var offset := 0.0 if side > 0 else 0.5
		var cycles := elapsed / duration - offset
		# Keep the previous touchdown when the first scheduled touchdown is still ahead.
		var cycle := floorf(cycles)
		var phase := cycles - cycle
		# Touchdown position plus half the stance travel, centering the reach around the hip.
		var touchdown := cycle + offset
		var lead := 0.5 * stance_fraction
		start_anchor = lane + heading * (distance * (touchdown + lead))
		end_anchor = lane + heading * (distance * (touchdown + 1.0 + lead))
		planted = phase < stance_fraction
		if not planted:
			var swing := (phase - stance_fraction) / (1.0 - stance_fraction)
			progress = smoothstep(0.0, 1.0, swing)
			var arc := 4.0 * swing * (1.0 - swing)
			# Rise noticeably during the run's brief aerial phase without a velocity jump at contact.
			var envelope := arc * arc * (3.0 - 2.0 * arc) if run else arc * arc
			lift = (RUN_CLEARANCE if run else WALK_CLEARANCE) * envelope

	var ankle := start_anchor if planted else start_anchor.lerp(end_anchor, progress)
	ankle.y = rest.y + lift
	return {
		"ankle": ankle,
		"up": Vector3.UP,
		"planted": planted,
		"ground": 0.0,
		"stance_fraction": stance_fraction,
		"start_anchor": start_anchor,
		"end_anchor": end_anchor,
		"progress": progress,
		"lift": lift,
	}
