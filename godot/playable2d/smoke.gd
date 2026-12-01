extends RefCounted

const FOLDER := "res://captures/"


static func run(room) -> void:
	var tree: SceneTree = room.get_tree()
	var pictures: Dictionary = {}
	var frames: Dictionary = {"idle": [], "walk": [], "attack": [], "impact": []}
	var markers: Array[Dictionary] = []
	var dispatches: Array[Dictionary] = []
	room.avatar.frame_entered.connect(func(clip: StringName, frame: int) -> void:
		frames[String(clip)].append(_frame(room.avatar, frame)))
	room.impact.frame_entered.connect(func(_clip: StringName, frame: int) -> void:
		frames.impact.append(_frame(room.impact, frame)))
	room.avatar.marker_reached.connect(func(event_name: String, frame: int, time_ms: int) -> void:
		markers.append({"event": event_name, "index": frame, "authored_ms": time_ms, "tick": Engine.get_physics_frames()}))
	room.impact_dispatched.connect(func(relay_id: String) -> void:
		dispatches.append({"tick": Engine.get_physics_frames(), "relay": relay_id,
			"vfx_visible": room.impact.visible, "sfx_playing": room.attack_audio.playing,
			"sfx_has_playback": room.attack_audio.get_stream_playback() != null}))

	var recorder := AudioEffectCapture.new()
	var bus := AudioServer.bus_count
	AudioServer.add_bus()
	AudioServer.set_bus_name(bus, "SmokePulse")
	AudioServer.add_bus_effect(bus, recorder)
	room.attack_audio.bus = "SmokePulse"
	var audio := {"sfx_peak_before": 0.0, "sfx_peak_after": 0.0, "sfx_max_position": 0.0,
		"music_max_position": 0.0, "music_position": 0.0, "music_wraps": []}
	var measure := func() -> void: _measure_audio(room, recorder, audio, not dispatches.is_empty())
	tree.physics_frame.connect(measure)
	room.music.play()

	var start: Vector2 = room.player.position
	var idle_image: Image = await _photo(tree, pictures, "idle")
	var first_frame: int = room.avatar.frame_index
	for i in range(24):
		await tree.physics_frame
		if room.avatar.frame_index != first_frame:
			break
	var idle_alternate: Image = await _photo(tree, pictures, "idle-alternate")
	var idle_stayed: bool = room.player.position == start
	var idle_atlas: Dictionary = room.atlases[&"idle"]
	var pivot := Vector2(idle_atlas.pivot.x, idle_atlas.pivot.y)
	var sprite_size := Vector2(idle_atlas.frameWidth, idle_atlas.frameHeight)
	var idle_pixels := _changed_pixels(idle_image, idle_alternate, Rect2(start - pivot, sprite_size), Vector2(tree.root.content_scale_size))
	await _ticks(tree, 66)

	Input.action_press("move_right")
	await _ticks(tree, 18)
	var walking: bool = Input.get_action_strength("move_right") > 0.0 and room.player.velocity.x > 0.0
	await _photo(tree, pictures, "walk")
	await _ticks(tree, 14)
	Input.action_release("move_right")
	await _ticks(tree, 3)
	var after_walk: Vector2 = room.player.position

	var silence: bool = not room.attack_audio.playing and not room.impact.visible
	Input.action_press("attack")
	for i in range(36):
		await tree.physics_frame
		if not dispatches.is_empty():
			break
	await _ticks(tree, 5)
	await _photo(tree, pictures, "impact")
	await _ticks(tree, 55) # Hold through the entire clip and aftermath; it must not retrigger.
	Input.action_release("attack")
	var stopped_after_impact: bool = not room.attack_audio.playing and not room.impact.visible and room.avatar.clip_name == &"idle"

	Input.action_press("move_left")
	await _ticks(tree, 99)
	var wall_stop: Vector2 = room.player.position
	var wall_collision: KinematicCollision2D = room.player.get_last_slide_collision()
	var hits_tiles: bool = wall_collision != null and wall_collision.get_collider() == room.floor_tiles \
		and wall_collision.get_normal().dot(Vector2.RIGHT) > 0.95
	var wall_cell := [0, room.layout.spawn[1]]
	var radius: float = room.player.get_child(0).shape.radius
	var goal_x: float = room.cell_center(wall_cell).x + float(room.map_data.tilewidth) / 2.0 + radius
	await _ticks(tree, 12)
	var pressed_against_wall: bool = room.player.position.distance_to(wall_stop) < 0.2
	var collision_image: Image = await _photo(tree, pictures, "collision")
	Input.action_release("move_left")

	for i in range(120):
		if not audio.music_wraps.is_empty():
			break
		await tree.physics_frame
	tree.physics_frame.disconnect(measure)

	var music_stream: AudioStreamWAV = room.music.stream
	var sound_stream: AudioStreamWAV = room.attack_audio.stream
	var loop: Dictionary = room.music_data.loop
	var source_rate: float = room.music_data.sampleRate
	var start_seconds: float = float(loop.startFrame) / source_rate
	var end_seconds: float = float(loop.endFrame) / source_rate
	var wrap_observed := false
	for sample in audio.music_wraps:
		if absf(float(sample.from) - end_seconds) < 0.2 and absf(float(sample.to) - start_seconds) < 0.2:
			wrap_observed = true
	var tiles := _tile_evidence(room)
	var timing: Dictionary = {}
	for clip in ["idle", "walk", "attack", "impact"]:
		timing[clip] = _timing(frames[clip], room.atlases[StringName(clip)])
	var event := _event_evidence(room, room.layout.relays[0].id, markers.duplicate(), dispatches.duplicate(), frames)
	var checks := {
		"native_viewport": DisplayServer.get_name() != "headless" and pictures.size() == 5,
		"authored_tile_polygons": tiles.mismatches == 0 and tiles.solid_cells > 0 and tiles.open_cells > 0,
		"tile_collision": hits_tiles and pressed_against_wall and absf(wall_stop.x - goal_x) < 0.25 and absf(wall_stop.y - start.y) < 0.2,
		"input_locomotion": walking and after_walk.x - start.x > 35.0 and absf(after_walk.y - start.y) < 0.2,
		"atlas_pixels_change_at_rest": idle_stayed and idle_pixels > 15,
		"atlas_pivots_and_variable_timing": timing.idle.passed and timing.walk.passed and timing.attack.passed and timing.impact.passed,
		"one_authored_impact": event.passed and silence and stopped_after_impact,
		"impact_player_mixes_audio": audio.sfx_peak_before < 0.0001 and audio.sfx_peak_after > 0.001 and audio.sfx_max_position > 0.05 \
			and sound_stream.mix_rate == int(room.impact_audio_data.sampleRate) and sound_stream.loop_mode == AudioStreamWAV.LOOP_DISABLED,
		"music_loop_points_and_playback": _sample_range_matches(room.layout.marker, loop, music_stream, int(source_rate)) \
			and room.music.playing and room.music.get_stream_playback() != null and wrap_observed,
	}
	var baseline_passed := not checks.values().has(false)
	var objective: Dictionary = await _complete_objective(room, tree, pictures, collision_image, markers, dispatches, frames)
	var passed: bool = baseline_passed and objective.passed
	var report := {"passed": passed, "baseline_passed": baseline_passed, "checks": checks,
		"objective": objective, "screenshots": pictures, "tiles": tiles,
		"movement": {"start": [start.x, start.y], "after_walk": [after_walk.x, after_walk.y],
			"wall_stop": [wall_stop.x, wall_stop.y], "wall_expected_x": goal_x, "tile_body_contact": hits_tiles,
			"pressed_against_wall": pressed_against_wall},
		"animation": {"changed_idle_pixels": idle_pixels, "observations": timing}, "impact": event,
		"audio": {"driver": AudioServer.get_driver_name(), "observed": audio, "music_marker": loop,
			"wav_marker": room.layout.marker, "native_loop_begin": music_stream.loop_begin, "native_loop_end": music_stream.loop_end,
			"native_loop_mode": music_stream.loop_mode, "native_mix_rate": music_stream.mix_rate},
		"godot_version": Engine.get_version_info().string, "physics_hz": Engine.physics_ticks_per_second,
		"renderer": RenderingServer.get_current_rendering_method(), "display": DisplayServer.get_name()}
	var file := FileAccess.open(FOLDER + "playable-report.json", FileAccess.WRITE)
	if file == null:
		push_error("Não foi possível gravar o relatório da sala.")
		tree.quit(1)
		return
	file.store_string(JSON.stringify(report, "  ") + "\n")
	file.close()
	if not passed:
		push_error("A captura da sala falhou: %s" % JSON.stringify({"baseline": checks, "objective": objective.checks}))
	tree.quit(0 if passed else 1)


static func _complete_objective(room, tree: SceneTree, pictures: Dictionary, collision_image: Image,
		markers: Array, dispatches: Array, frames: Dictionary) -> Dictionary:
	var relays: Array = room.layout.relays
	var approaches := [1.0, -1.0] # B from the south, C from the north; both approaches are on open floor.
	var aim_distance := float(room.map_data.tileheight) * 1.5
	var walk: Array[Dictionary] = []
	var pulses: Array[Dictionary] = []
	for i in range(1, relays.size()):
		var target: Vector2 = room.cell_center(relays[i].cell)
		walk.append(await _drive_axis(room, tree, 0, target.x))
		walk.append(await _drive_axis(room, tree, 1, target.y + approaches[i - 1] * aim_distance))
		pulses.append(await _pulse_relay(room, tree, relays[i].id, markers, dispatches, frames))

	var reached_before_exit: bool = room._completed
	var exit_center: Vector2 = room.cell_center(room.layout.exit)
	walk.append(await _drive_axis(room, tree, 0, exit_center.x))
	walk.append(await _drive_axis(room, tree, 1, exit_center.y))
	var at: Vector2 = room.player.position
	var victory: Image = await _photo(tree, pictures, "victory")
	var hud_region: Rect2 = room._instruction.get_rect().merge(room._status.get_rect())
	var hud_pixels := _changed_pixels(collision_image, victory, hud_region, Vector2(tree.root.content_scale_size))
	var relay_hits: Dictionary = {}
	for dispatch in dispatches:
		relay_hits[dispatch.relay] = int(relay_hits.get(dispatch.relay, 0)) + 1
	var total_relays: int = relays.size()
	var single_hit_each := relay_hits.size() == total_relays and dispatches.size() == total_relays and markers.size() == total_relays
	for relay in relays:
		single_hit_each = single_hit_each and relay_hits.get(relay.id, 0) == 1
	var status: String = room._status.text
	var instruction: String = room._instruction.text
	var checks := {
		"relay_and_exit_paths": walk.all(func(leg: Dictionary) -> bool: return leg.passed),
		"one_discrete_pulse_per_relay": single_hit_each and pulses.all(func(pulse: Dictionary) -> bool: return pulse.passed),
		"entered_unlocked_exit": not reached_before_exit and room._completed and at.distance_to(exit_center) < 2.5,
		"win_hud_rendered": pictures.has("victory") and hud_pixels > 15 and room._status.is_visible_in_tree() \
			and room._instruction.is_visible_in_tree() and status == "%02d / %02d RELÉS" % [total_relays, total_relays] \
			and instruction == "Calibração concluída. Estação operacional.",
	}
	return {"passed": not checks.values().has(false), "checks": checks, "walk": walk, "pulses_after_first": pulses,
		"relay_hits": relay_hits, "exit": [exit_center.x, exit_center.y], "player_at_finish": [at.x, at.y],
		"hud": {"status": status, "message": instruction, "changed_pixels": hud_pixels}}


static func _drive_axis(room, tree: SceneTree, axis: int, goal: float) -> Dictionary:
	var from: float = room.player.position[axis]
	var action: String
	if axis == 0:
		action = "move_right" if goal > from else "move_left"
	else:
		action = "move_down" if goal > from else "move_up"
	var position := from
	var stalled := 0
	Input.action_press(action)
	for i in range(320):
		await tree.physics_frame
		var next: float = room.player.position[axis]
		stalled = stalled + 1 if is_equal_approx(position, next) else 0
		position = next
		if absf(position - goal) < 1.7 or stalled >= 12:
			break
	Input.action_release(action)
	await _ticks(tree, 2)
	return {"action": action, "from": from, "to": position, "goal": goal,
		"passed": absf(position - goal) < 1.7 and absf(position - from) > 5.0}


static func _pulse_relay(room, tree: SceneTree, relay_id: String, markers: Array, dispatches: Array, frames: Dictionary) -> Dictionary:
	var marker_start := markers.size()
	var dispatch_start := dispatches.size()
	var phase_start := [frames.attack.size(), frames.impact.size()]
	var start_tick := Engine.get_physics_frames()
	Input.action_press("attack")
	await _ticks(tree, 67)
	var held := Input.is_action_pressed("attack")
	var held_ticks := Engine.get_physics_frames() - start_tick
	var settled: bool = not room.attack_audio.playing and not room.impact.visible and room.avatar.clip_name == &"idle"
	Input.action_release("attack")
	await _ticks(tree, 2)
	var proof := _event_evidence(room, relay_id, markers.slice(marker_start), dispatches.slice(dispatch_start),
		{"attack": frames.attack.slice(phase_start[0]), "impact": frames.impact.slice(phase_start[1])})
	proof["relay"] = relay_id
	proof["held_ticks"] = held_ticks
	proof["settled_while_held"] = held and settled
	proof.passed = proof.passed and proof.settled_while_held and held_ticks >= 67
	return proof


static func _frame(sprite, index: int) -> Dictionary:
	var texture: AtlasTexture = sprite.texture
	var region := texture.region
	return {"index": index, "tick": Engine.get_physics_frames(), "playback": sprite.playback_id, "offset": [sprite.offset.x, sprite.offset.y],
		"rect": [region.position.x, region.position.y, region.size.x, region.size.y]}


static func _timing(frames: Array, atlas: Dictionary) -> Dictionary:
	var durations: Array = []
	for frame in atlas.frames:
		durations.append(frame.durationMs)
	var intervals: Array = []
	var regions_match := true
	var max_error := 0.0
	var seen: Dictionary = {}
	var tick_ms := 1000.0 / float(Engine.physics_ticks_per_second)
	for index in range(frames.size()):
		var sample: Dictionary = frames[index]
		var authored: Dictionary = atlas.frames[sample.index]
		seen[sample.index] = true
		regions_match = regions_match and sample.offset == [-float(atlas.pivot.x), -float(atlas.pivot.y)] \
			and sample.rect == [float(authored.x), float(authored.y), float(authored.width), float(authored.height)]
		if index > 0 and frames[index - 1].playback == sample.playback \
			and (int(frames[index - 1].index) + 1) % atlas.frames.size() == int(sample.index):
			var previous: Dictionary = frames[index - 1]
			var ms := float(sample.tick - previous.tick) * tick_ms
			max_error = maxf(max_error, absf(ms - float(durations[previous.index])))
			intervals.append({"frame": previous.index, "observed_ms": ms})
	return {"passed": regions_match and seen.size() == durations.size() and intervals.size() >= durations.size() - 1 and max_error <= tick_ms + 0.01,
		"frame_ms": durations, "samples": intervals, "pivot": atlas.pivot, "atlas_rects_match": regions_match,
		"unique_frames": seen.size(), "max_timing_error_ms": max_error}

static func _event_evidence(room, relay_id: String, markers: Array, dispatches: Array, frames: Dictionary) -> Dictionary:
	var authored: Dictionary = room.atlases[&"attack"].events[0]
	var expected_tick_offset := ceili(float(authored.timeMs) * float(Engine.physics_ticks_per_second) / 1000.0)
	var starts := 0
	for frame in frames.attack:
		if frame.index == 0:
			starts += 1
	var vfx_starts: Array = []
	for frame in frames.impact:
		if frame.index == 0:
			vfx_starts.append(frame.tick)
	var valid := starts == 1 and markers.size() == 1 and dispatches.size() == 1 and vfx_starts.size() == 1
	if valid:
		var marker: Dictionary = markers[0]
		var dispatch: Dictionary = dispatches[0]
		valid = marker.event == authored.name and marker.index == int(authored.frame) and marker.authored_ms == int(authored.timeMs) \
			and marker.tick - frames.attack[0].tick == expected_tick_offset and marker.tick == dispatch.tick and marker.tick == vfx_starts[0] \
			and dispatch.vfx_visible and dispatch.sfx_playing and dispatch.sfx_has_playback and dispatch.relay == relay_id
	return {"passed": valid, "authored_event": authored, "expected_elapsed_ticks": expected_tick_offset,
		"attack_starts": starts, "events": markers, "vfx_start_ticks": vfx_starts, "dispatches": dispatches}


static func _tile_evidence(room) -> Dictionary:
	var base: Dictionary = room.map_data.layers[0]
	var width := int(base.width)
	var solid := 0
	var open := 0
	var mismatches := 0
	for index in range(base.data.size()):
		var gid := str(int(base.data[index]))
		@warning_ignore("integer_division")
		var tile: TileData = room.floor_tiles.get_cell_tile_data(Vector2i(index % width, index / width))
		var points := PackedVector2Array()
		if room.layout.collision.has(gid):
			solid += 1
			for point in room.layout.collision[gid]:
				points.append(Vector2(point[0], point[1]))
		else:
			open += 1
		if tile == null or tile.get_collision_polygons_count(0) != (0 if points.is_empty() else 1):
			mismatches += 1
		elif not points.is_empty() and points != tile.get_collision_polygon_points(0, 0):
			mismatches += 1
	return {"solid_cells": solid, "open_cells": open, "mismatches": mismatches}


static func _sample_range_matches(marker: Dictionary, loop: Dictionary, stream: AudioStreamWAV, rate: int) -> bool:
	return marker.startFrame == loop.startFrame and marker.endFrame == loop.endFrame and marker.cueId == loop.cueId \
		and stream.loop_mode == AudioStreamWAV.LOOP_FORWARD and stream.mix_rate == rate \
		and stream.loop_begin == int(loop.startFrame) and stream.loop_end == int(loop.endFrame) \
		and roundi(stream.get_length() * float(rate)) >= stream.loop_end


static func _measure_audio(room, recorder: AudioEffectCapture, audio: Dictionary, impact_seen: bool) -> void:
	var available := recorder.get_frames_available()
	if available > 0:
		var peak := 0.0
		for sample in recorder.get_buffer(available):
			peak = maxf(peak, maxf(absf(sample.x), absf(sample.y)))
		var key := "sfx_peak_after" if impact_seen else "sfx_peak_before"
		audio[key] = maxf(audio[key], peak)
	var sfx_pos: float = room.attack_audio.get_playback_position()
	audio.sfx_max_position = maxf(audio.sfx_max_position, sfx_pos)
	var music_pos: float = room.music.get_playback_position()
	if music_pos + 0.3 < float(audio.music_position):
		audio.music_wraps.append({"from": audio.music_position, "to": music_pos, "tick": Engine.get_physics_frames()})
	audio.music_position = music_pos
	audio.music_max_position = maxf(audio.music_max_position, music_pos)


static func _ticks(tree: SceneTree, count: int) -> void:
	for i in range(count):
		await tree.physics_frame


static func _photo(tree: SceneTree, pictures: Dictionary, name: String) -> Image:
	await tree.process_frame
	await RenderingServer.frame_post_draw
	var image := tree.root.get_texture().get_image()
	if image != null and not image.is_empty() and image.save_png(FOLDER + name + ".png") == OK:
		pictures[name] = {"file": name + ".png", "width": image.get_width(), "height": image.get_height()}
	return image


static func _changed_pixels(first: Image, second: Image, region: Rect2, logical_size: Vector2) -> int:
	if first == null or second == null or first.is_empty() or first.get_size() != second.get_size():
		return 0
	var scale := Vector2(first.get_size()) / logical_size
	var box := Rect2i(Vector2i(region.position * scale), Vector2i(region.size * scale))
	var changes := 0
	for y in range(box.position.y, box.end.y):
		for x in range(box.position.x, box.end.x):
			if first.get_pixel(x, y) != second.get_pixel(x, y):
				changes += 1
	return changes
