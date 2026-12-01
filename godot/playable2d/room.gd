extends Node2D

signal impact_dispatched(relay_id: String)

const Atlas = preload("res://atlas_player.gd")
const Smoke = preload("res://smoke.gd")
const ROOM_ORIGIN := Vector2(24, 100)
const VIEW_SIZE := Vector2(560, 416)
const SPEED := 96.0
const PLAYER_RADIUS := 5.0
const IMPACT_REACH := 25.0
const IMPACT_RADIUS := 15.0
const TEAL := Color("89e5db")
const GOLD := Color("ffd189")
const INK := Color("cee8f3")
const DIM := Color("729cb6")
const IMPACT_EVENT := "impacto"

var avatar := Atlas.new()
var impact := Atlas.new()
var player := CharacterBody2D.new()
var floor_tiles := TileMapLayer.new()
var music := AudioStreamPlayer.new()
var attack_audio := AudioStreamPlayer.new()
var atlases: Dictionary = {}
var layout: Dictionary
var map_data: Dictionary
var music_data: Dictionary
var impact_audio_data: Dictionary

var _markers := Node2D.new()
var _status: Label
var _instruction: Label
var _live_relays: Dictionary = {}
var _facing := 1.0
var _aim := Vector2.RIGHT
var _attack_requested := false
var _completed := false


func _ready() -> void:
	layout = Atlas.read_json("res://assets/room.json")
	map_data = Atlas.read_json("res://assets/tiles/map.json")
	_build_map()
	_build_avatar()
	_build_hud()
	_bind_controls()
	_build_audio()
	if "--capture" in OS.get_cmdline_user_args():
		_capture.call_deferred()
	else:
		music.play()


func _capture() -> void:
	await Smoke.run(self)


func _physics_process(delta: float) -> void:
	impact.advance(delta * 1000.0)
	var should_attack := _attack_requested or Input.is_action_just_pressed("attack")
	_attack_requested = false
	if avatar.clip_name == &"attack" and avatar.running:
		avatar.advance(delta * 1000.0)
		return
	if should_attack:
		player.velocity = Vector2.ZERO
		avatar.play_clip(&"attack")
		return
	var movement := Input.get_vector("move_left", "move_right", "move_up", "move_down")
	if movement != Vector2.ZERO:
		_aim = movement.normalized()
		if not is_zero_approx(movement.x):
			_facing = signf(movement.x)
			avatar.scale.x = _facing
	player.velocity = movement * SPEED
	player.move_and_slide()
	var clip: StringName = &"idle" if movement == Vector2.ZERO else &"walk"
	if avatar.clip_name == clip:
		avatar.advance(delta * 1000.0)
	else:
		avatar.play_clip(clip)
	if not _completed and _live_relays.size() == layout.relays.size() and player.position.distance_to(cell_center(layout.exit)) <= 10.0:
		_completed = true
		_markers.queue_redraw()
		_update_objective()


func _unhandled_input(event: InputEvent) -> void:
	if event.is_action_pressed("ui_cancel"):
		get_tree().quit()


func cell_center(cell: Array) -> Vector2:
	return floor_tiles.position + floor_tiles.map_to_local(Vector2i(int(cell[0]), int(cell[1])))


func _build_map() -> void:
	var sheet: Dictionary = map_data.tilesets[0]
	var size := Vector2i(int(sheet.tilewidth), int(sheet.tileheight))
	var source := TileSetAtlasSource.new()
	source.texture = load("res://assets/tiles/" + String(sheet.image))
	source.texture_region_size = size
	var tiles := TileSet.new()
	tiles.tile_size = size
	tiles.add_physics_layer()
	tiles.set_physics_layer_collision_layer(0, 1)
	tiles.set_physics_layer_collision_mask(0, 0)
	var sheet_id := tiles.add_source(source)
	for index in range(int(sheet.tilecount)):
		var coords := _atlas_coords(index, int(sheet.columns))
		source.create_tile(coords)
		var gid := str(index + int(sheet.firstgid))
		if layout.collision.has(gid):
			var points := PackedVector2Array()
			for point in layout.collision[gid]:
				points.append(Vector2(point[0], point[1]))
			var tile := source.get_tile_data(coords, 0)
			tile.add_collision_polygon(0)
			tile.set_collision_polygon_points(0, 0, points)
	floor_tiles.name = "ForgeTiles"
	floor_tiles.position = ROOM_ORIGIN
	floor_tiles.tile_set = tiles
	add_child(floor_tiles)
	var base: Dictionary = map_data.layers[0]
	for index in range(base.data.size()):
		var gid := int(base.data[index])
		if gid != 0:
			floor_tiles.set_cell(_atlas_coords(index, int(base.width)), sheet_id, _atlas_coords(gid - int(sheet.firstgid), int(sheet.columns)))
	_markers.z_index = 1
	_markers.draw.connect(_draw_markers)
	add_child(_markers)


func _atlas_coords(index: int, columns: int) -> Vector2i:
	@warning_ignore("integer_division")
	return Vector2i(index % columns, index / columns)


func _build_avatar() -> void:
	player.name = "Pilot"
	player.motion_mode = CharacterBody2D.MOTION_MODE_FLOATING
	player.position = cell_center(layout.spawn)
	player.collision_layer = 2
	player.collision_mask = 1
	var body := CircleShape2D.new()
	body.radius = PLAYER_RADIUS
	var collider := CollisionShape2D.new()
	collider.shape = body
	player.add_child(collider)
	avatar.name = "PilotAtlas"
	avatar.z_index = 2
	player.add_child(avatar)
	add_child(player)
	for clip: StringName in [&"idle", &"walk", &"attack"]:
		atlases[clip] = avatar.add_clip(clip, "res://assets/" + String(clip), clip != &"attack")
	avatar.marker_reached.connect(_on_marker)
	avatar.play_clip(&"idle")
	impact.name = "ImpactAtlas"
	impact.z_index = 3
	atlases[&"impact"] = impact.add_clip(&"impact", "res://assets/impact", false)
	impact.playback_finished.connect(impact.hide)
	impact.hide()
	add_child(impact)


func _build_audio() -> void:
	music_data = Atlas.read_json("res://assets/music/audio.json")
	impact_audio_data = Atlas.read_json("res://assets/impact-audio/audio.json")
	var stream: AudioStreamWAV = load("res://assets/music/audio.wav")
	stream.loop_mode = AudioStreamWAV.LOOP_FORWARD
	stream.loop_begin = int(music_data.loop.startFrame)
	stream.loop_end = int(music_data.loop.endFrame)
	music.name = "StationMusic"
	music.stream = stream
	music.volume_db = -17.0
	add_child(music)
	attack_audio.name = "PulseImpact"
	attack_audio.stream = load("res://assets/impact-audio/audio.wav")
	attack_audio.volume_db = -7.0
	add_child(attack_audio)


func _build_hud() -> void:
	var canvas := CanvasLayer.new()
	var hud := Sprite2D.new()
	var skin := Atlas.read_json("res://assets/hud/hud.json")
	hud.texture = load("res://assets/hud/" + String(skin.image))
	hud.texture_filter = CanvasItem.TEXTURE_FILTER_NEAREST
	hud.centered = false
	hud.offset = -Vector2(skin.pivot.x, skin.pivot.y)
	hud.position = Vector2(397, 23)
	canvas.add_child(hud)
	for region in skin.regions:
		if region.get("action") != "ativar_impulso":
			continue
		var button := Button.new()
		button.position = hud.position + hud.offset + Vector2(region.x, region.y)
		button.size = Vector2(region.width, region.height)
		button.flat = true
		button.focus_mode = Control.FOCUS_NONE
		button.mouse_default_cursor_shape = Control.CURSOR_POINTING_HAND
		button.tooltip_text = "Disparar pulso"
		button.pressed.connect(func() -> void: _attack_requested = true)
		canvas.add_child(button)
	_label(canvas, "F O R G E   /   C A L I B R A Ç Ã O   D E   C A M P O", Vector2(25, 21), 10, TEAL)
	_label(canvas, "Estação 02", Vector2(22, 33), 34, INK)
	_label(canvas, "01   /   SALA DE RELÉS", Vector2(25, 79), 11, DIM)
	_label(canvas, "SISTEMAS DA UNIDADE", Vector2(403, 15), 10, DIM)
	_instruction = _label(canvas, "", Vector2(24, 368), 13, INK)
	_status = _label(canvas, "", Vector2(400, 368), 13, GOLD)
	_label(canvas, "WASD / SETAS   mover     ·     ESPAÇO / ÍCONE   pulso     ·     ESC   sair", Vector2(24, 391), 11, DIM)
	add_child(canvas)
	_update_objective()


func _label(parent: Node, text: String, at: Vector2, size: int, color: Color) -> Label:
	var label := Label.new()
	label.text = text
	label.position = at
	label.mouse_filter = Control.MOUSE_FILTER_IGNORE
	label.add_theme_font_size_override("font_size", size)
	label.add_theme_color_override("font_color", color)
	parent.add_child(label)
	return label


func _bind_controls() -> void:
	var keys := {"move_left": [KEY_A, KEY_LEFT], "move_right": [KEY_D, KEY_RIGHT],
		"move_up": [KEY_W, KEY_UP], "move_down": [KEY_S, KEY_DOWN], "attack": [KEY_SPACE]}
	for action in keys:
		InputMap.add_action(action)
		for key in keys[action]:
			var event := InputEventKey.new()
			event.physical_keycode = key
			InputMap.action_add_event(action, event)


func _on_marker(event_name: String, _frame: int, _time_ms: int) -> void:
	if avatar.clip_name != &"attack" or event_name != IMPACT_EVENT:
		return
	var center := player.position + _aim * IMPACT_REACH
	impact.position = center + Vector2(0, -9)
	impact.play_clip(&"impact")
	attack_audio.play()
	var activated := ""
	var nearest := IMPACT_RADIUS
	for relay in layout.relays:
		var distance := center.distance_to(cell_center(relay.cell))
		if not _live_relays.has(relay.id) and distance <= nearest:
			nearest = distance
			activated = relay.id
	if not activated.is_empty():
		_live_relays[activated] = true
		_markers.queue_redraw()
		_update_objective()
	impact_dispatched.emit(activated)


func _update_objective() -> void:
	if _completed:
		_instruction.text = "Calibração concluída. Estação operacional."
	elif _live_relays.size() == layout.relays.size():
		_instruction.text = "Relés ativos. Alcance a saída ciano no lado leste."
	else:
		_instruction.text = "Use o pulso de perto para acionar os três relés."
	_status.text = "%02d / %02d RELÉS" % [_live_relays.size(), layout.relays.size()]
	if _live_relays.size() == layout.relays.size():
		_status.add_theme_color_override("font_color", TEAL)


func _draw() -> void:
	draw_rect(Rect2(Vector2.ZERO, VIEW_SIZE), Color("0a1426"))
	draw_rect(Rect2(20, 96, 520, 264), Color("1a344b"))
	draw_line(Vector2(24, 384), Vector2(536, 384), Color("223c53"))
	draw_line(Vector2(157, 86), Vector2(536, 86), Color("223c53"))


func _draw_markers() -> void:
	var font := ThemeDB.fallback_font
	for relay in layout.relays:
		var center := cell_center(relay.cell)
		var color := TEAL if _live_relays.has(relay.id) else GOLD
		_markers.draw_circle(center, 8.0, Color("18273d"))
		_markers.draw_arc(center, 7.0, 0.0, TAU, 24, color, 1.0)
		_markers.draw_string(font, center + Vector2(-3, 3), relay.id, HORIZONTAL_ALIGNMENT_LEFT, -1, 9, color)
	var goal := cell_center(layout.exit)
	var unlocked: bool = _live_relays.size() == layout.relays.size()
	var exit_color := TEAL if unlocked else DIM
	_markers.draw_rect(Rect2(goal - Vector2(7, 7), Vector2(14, 14)), Color("0b152a") if not _completed else Color("327177"))
	_markers.draw_rect(Rect2(goal - Vector2(7, 7), Vector2(14, 14)), exit_color, false, 1.0)
	_markers.draw_line(goal - Vector2(4, 0), goal + Vector2(4, 0), exit_color, 1.0)
	_markers.draw_line(goal + Vector2(1, -3), goal + Vector2(4, 0), exit_color, 1.0)
	_markers.draw_line(goal + Vector2(1, 3), goal + Vector2(4, 0), exit_color, 1.0)
