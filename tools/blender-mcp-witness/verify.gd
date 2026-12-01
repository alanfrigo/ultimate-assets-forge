extends SceneTree

const REPORT := "FORGE_MCP_GODOT "

func _initialize() -> void:
	call_deferred("measure")

func xyz(point: Vector3) -> Array:
	return [point.x, point.y, point.z]

func measure() -> void:
	var packed := ResourceLoader.load("res://asset.glb", "PackedScene") as PackedScene
	if packed == null:
		print(REPORT + JSON.stringify({"instantiated": false, "error": "Import did not load as a PackedScene."}))
		quit(2)
		return
	var instance := packed.instantiate() as Node3D
	if instance == null:
		print(REPORT + JSON.stringify({"instantiated": false, "error": "PackedScene did not instantiate as a Node3D."}))
		quit(2)
		return
	root.add_child(instance)
	await process_frame

	var mesh_instances := 0
	var surfaces := 0
	var triangles := 0
	var invalid_surfaces := 0
	var zero_area_triangles := 0
	var bounds_min := Vector3(INF, INF, INF)
	var bounds_max := Vector3(-INF, -INF, -INF)
	var camera_light_nodes := 0
	var queue: Array[Node] = [instance]
	while not queue.is_empty():
		var node: Node = queue.pop_back()
		queue.append_array(node.get_children())
		if node is Camera3D or node is Light3D:
			camera_light_nodes += 1
		if not node is MeshInstance3D:
			continue
		var mesh := node.mesh as ArrayMesh
		mesh_instances += 1
		if mesh == null:
			invalid_surfaces += 1
			continue
		var world_transform: Transform3D = node.global_transform
		for surface in range(mesh.get_surface_count()):
			surfaces += 1
			var data := mesh.surface_get_arrays(surface)
			var points: PackedVector3Array = data[Mesh.ARRAY_VERTEX]
			var invalid := points.is_empty()
			for point_index in range(points.size()):
				var world := world_transform * points[point_index]
				if not world.is_finite():
					invalid = true
					continue
				bounds_min = bounds_min.min(world)
				bounds_max = bounds_max.max(world)
			if mesh.surface_get_primitive_type(surface) == Mesh.PRIMITIVE_TRIANGLES:
				var indices: Variant = data[Mesh.ARRAY_INDEX]
				var indexed: bool = indices != null and not indices.is_empty()
				var count: int = indices.size() if indexed else points.size()
				var faces := floori(count / 3.0)
				triangles += faces
				invalid = invalid or count < 3 or count % 3 != 0
				for face in range(faces):
					var a := face * 3
					var b := a + 1
					var c := a + 2
					if indexed:
						a = indices[a]
						b = indices[b]
						c = indices[c]
					if mini(a, mini(b, c)) < 0 or maxi(a, maxi(b, c)) >= points.size():
						invalid = true
						continue
					# Subtract before the linear transform to avoid losing area to a large translation.
					var u := world_transform.basis * (points[b] - points[a])
					var v := world_transform.basis * (points[c] - points[a])
					var cross := u.cross(v)
					if not cross.is_finite():
						invalid = true
					elif cross == Vector3.ZERO:
						zero_area_triangles += 1
			if invalid:
				invalid_surfaces += 1

	var origin := instance.global_position
	var span := bounds_max - bounds_min
	var bottom := bounds_min + Vector3(span.x / 2.0, 0.0, span.z / 2.0)
	var has_bounds := span.is_finite() and bottom.is_finite()
	print(REPORT + JSON.stringify({
		"version": Engine.get_version_info().string,
		"instantiated": true,
		"triangles": triangles,
		"meshInstances": mesh_instances,
		"surfaces": surfaces,
		"invalidSurfaces": invalid_surfaces,
		"zeroAreaTriangles": zero_area_triangles,
		"cameraLightNodes": camera_light_nodes,
		"rootOrigin": xyz(origin) if origin.is_finite() else null,
		"boundsMin": xyz(bounds_min) if has_bounds else null,
		"boundsMax": xyz(bounds_max) if has_bounds else null,
		"height": span.y if has_bounds else null,
		"bottomCenter": xyz(bottom) if has_bounds else null,
	}, "", true, true))
	instance.queue_free()
	await process_frame
	quit()
