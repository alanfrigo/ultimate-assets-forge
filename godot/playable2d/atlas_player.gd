extends Sprite2D

signal frame_entered(clip: StringName, frame: int)
signal marker_reached(event_name: String, frame: int, time_ms: int)
signal playback_finished

var clip_name: StringName
var frame_index := 0
var running := false
var playback_id := 0
var _clips: Dictionary = {}
var _clip: Dictionary
var _frame_ms := 0.0


static func read_json(path: String) -> Dictionary:
	return JSON.parse_string(FileAccess.get_file_as_string(path))


func add_clip(id: StringName, folder: String, looped: bool) -> Dictionary:
	var atlas := read_json(folder.path_join("atlas.json"))
	var source: Texture2D = load(folder.path_join(atlas.image))
	var frames: Array[AtlasTexture] = []
	var frame_events: Dictionary = {}
	for frame in atlas.frames:
		var cell := AtlasTexture.new()
		cell.atlas = source
		cell.region = Rect2(frame.x, frame.y, frame.width, frame.height)
		cell.filter_clip = true
		frames.append(cell)
	for event in atlas.events:
		var index := int(event.frame)
		if not frame_events.has(index):
			frame_events[index] = []
		frame_events[index].append(event)
	_clips[id] = {"metadata": atlas, "textures": frames, "events": frame_events, "looped": looped}
	return atlas


func play_clip(id: StringName) -> void:
	clip_name = id
	_clip = _clips[id]
	_frame_ms = 0.0
	playback_id += 1
	running = true
	visible = true
	centered = false
	offset = -Vector2(_clip.metadata.pivot.x, _clip.metadata.pivot.y)
	_enter_frame(0)


func advance(delta_ms: float) -> void:
	if not running:
		return
	_frame_ms += delta_ms
	var metadata: Dictionary = _clip.metadata
	while _frame_ms + 0.000001 >= float(metadata.frames[frame_index].durationMs):
		_frame_ms -= float(metadata.frames[frame_index].durationMs)
		var next := frame_index + 1
		if next == metadata.frames.size():
			if not _clip.looped:
				running = false
				playback_finished.emit()
				return
			next = 0
		_enter_frame(next)


func _enter_frame(index: int) -> void:
	frame_index = index
	texture = _clip.textures[index]
	frame_entered.emit(clip_name, index)
	if _clip.events.has(index):
		for event in _clip.events[index]:
			marker_reached.emit(event.name, index, int(event.timeMs))
