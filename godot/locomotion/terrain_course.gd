extends RefCounted

const COURSE_LAYER := 1 << 3
const LANE_CENTERS := [-2.45, 0.0, 2.45]
const LANE_WIDTH := 2.18
const BED_BOTTOM := -0.12
const LANE_PAINT := [Color("62869b"), Color("56958b"), Color("a0895f")]
# Clockwise when viewed from outside the wedge.
const WEDGE_FACES := [[0, 1, 5, 4], [3, 7, 6, 2], [0, 4, 7, 3], [1, 2, 6, 5], [3, 2, 1, 0], [4, 5, 6, 7]]

static func build(parent: Node3D) -> void:
	var stage := BoxMesh.new()
	stage.size = Vector3(58.0, 0.24, 62.0)
	_display(parent, stage, _material(Color("252f43")), Vector3(0.0, -0.21, 8.0))

	var stripes: Array[StandardMaterial3D] = []
	for color in LANE_PAINT:
		stripes.append(_material(color, true))
	var flat := _material(Color("34445a"))
	_segment(parent, "Approach", "flat", -6.0, 0.38, 0.0, 0.0, flat, stripes)
	_segment(parent, "Ascent", "ramp", 0.38, 1.42, 0.0, 0.20, _material(Color("3e626e")), stripes)
	_segment(parent, "Landing", "landing", 1.42, 1.72, 0.20, 0.20, _material(Color("485b75")), stripes)
	_segment(parent, "RaisedDeck", "step", 1.72, 4.35, 0.34, 0.34, _material(Color("695849")), stripes)
	_segment(parent, "Descent", "ramp", 4.35, 6.20, 0.34, 0.0, _material(Color("405866")), stripes)
	_segment(parent, "Runout", "flat", 6.20, 24.0, 0.0, 0.0, flat, stripes)

static func _segment(parent: Node3D, label: String, kind: String, z0: float, z1: float,
		y0: float, y1: float, material: Material, stripes: Array[StandardMaterial3D]) -> void:
	var length := z1 - z0
	var half_length := length * 0.5
	var center_y := 0.0
	var mesh: Mesh
	var shape: Shape3D
	if y0 == y1:
		var size := Vector3(LANE_WIDTH, y0 - BED_BOTTOM, length)
		var box := BoxMesh.new()
		box.size = size
		mesh = box
		var bounds := BoxShape3D.new()
		bounds.size = size
		shape = bounds
		center_y = (y0 + BED_BOTTOM) * 0.5
	else:
		var half_width := LANE_WIDTH * 0.5
		var points := PackedVector3Array([
			Vector3(-half_width, BED_BOTTOM, -half_length), Vector3(half_width, BED_BOTTOM, -half_length),
			Vector3(half_width, BED_BOTTOM, half_length), Vector3(-half_width, BED_BOTTOM, half_length),
			Vector3(-half_width, y0, -half_length), Vector3(half_width, y0, -half_length),
			Vector3(half_width, y1, half_length), Vector3(-half_width, y1, half_length),
		])
		mesh = _wedge_mesh(points)
		var hull := ConvexPolygonShape3D.new()
		hull.points = points
		shape = hull

	var rise := y1 - y0
	var paint := BoxMesh.new()
	paint.size = Vector3(0.026, 0.002, Vector2(length, rise).length())
	var tilt := -atan2(rise, length)
	var lip: BoxMesh
	var lip_material: StandardMaterial3D
	if kind == "step":
		lip = BoxMesh.new()
		lip.size = Vector3(LANE_WIDTH - 0.18, 0.002, 0.032)
		lip_material = _material(Color("d9b58c"), true)

	for lane in LANE_CENTERS.size():
		var body := StaticBody3D.new()
		body.name = "%s_%d" % [label, lane + 1]
		body.position = Vector3(LANE_CENTERS[lane], 0.0, z0 + half_length)
		body.collision_layer = COURSE_LAYER
		body.collision_mask = 0
		body.set_meta(&"terrain_kind", kind)
		var collision := CollisionShape3D.new()
		collision.shape = shape
		collision.position.y = center_y
		body.add_child(collision)
		_display(body, mesh, material, Vector3(0.0, center_y, 0.0))

		for edge_x in [-1.025, 1.025]:
			var stripe := _display(body, paint, stripes[lane], Vector3(edge_x, (y0 + y1) * 0.5 + 0.004, 0.0))
			stripe.rotation.x = tilt
			stripe.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		if lip != null:
			var marker := _display(body, lip, lip_material, Vector3(0.0, y0 + 0.004, -half_length + 0.04))
			marker.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		parent.add_child(body)

static func _wedge_mesh(points: PackedVector3Array) -> ArrayMesh:
	var surface := SurfaceTool.new()
	surface.begin(Mesh.PRIMITIVE_TRIANGLES)
	for face in WEDGE_FACES:
		var a := points[face[0]]
		var b := points[face[1]]
		var c := points[face[2]]
		var d := points[face[3]]
		surface.set_normal((c - a).cross(b - a).normalized())
		surface.add_vertex(a)
		surface.add_vertex(b)
		surface.add_vertex(c)
		surface.add_vertex(a)
		surface.add_vertex(c)
		surface.add_vertex(d)
	return surface.commit()

static func _material(color: Color, unshaded := false) -> StandardMaterial3D:
	var material := StandardMaterial3D.new()
	material.albedo_color = color
	material.roughness = 0.8
	if unshaded:
		material.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	return material

static func _display(parent: Node3D, mesh: Mesh, material: Material, center: Vector3) -> MeshInstance3D:
	var instance := MeshInstance3D.new()
	instance.mesh = mesh
	instance.material_override = material
	instance.position = center
	parent.add_child(instance)
	return instance
