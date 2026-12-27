// ignore_for_file: prefer_initializing_formals
import 'dart:async';
import 'dart:collection';
import 'dart:math' as math;
import 'dart:typed_data';

import 'errors.dart';

/// Wire version of the framed binary data plane.
const int mioDataVersion = 1;
const int mioDataHeaderBytes = 16;
const int mioDataMaxFrameBytes = 64 * 1024;
const int mioDataDefaultWindowBytes = 256 * 1024;

const int _frameData = 1;
const int _frameEnd = 2;

const List<int> _magic = <int>[0x4d, 0x49, 0x4f, 0x31]; // "MIO1"
const Set<String> _allowedLanes = <String>{'interactive', 'bulk'};

/// A decoded binary data-plane frame.
class MioDataFrame {
  const MioDataFrame({
    required this.type,
    required this.channelId,
    required this.payload,
  });

  final int type;
  final int channelId;
  final Uint8List payload;

  bool get isData => type == _frameData;
  bool get isEnd => type == _frameEnd;
}

/// Encodes one DATA or END frame.
///
/// Header layout (little-endian):
///   0..3  magic `MIO1`; 4 version; 5 type; 6..7 flags;
///   8..11 channel id; 12..15 payload length.
Uint8List encodeMioDataFrame(int type, int channelId, List<int> payload) {
  if (channelId <= 0 || channelId > 0xffffffff) {
    throw ArgumentError.value(channelId, 'channelId');
  }
  if (payload.length > mioDataMaxFrameBytes) {
    throw ArgumentError.value(payload.length, 'payload', 'frame is too large');
  }
  if (type == _frameEnd && payload.isNotEmpty) {
    throw ArgumentError('END frames carry no payload');
  }
  final bytes = Uint8List(mioDataHeaderBytes + payload.length);
  final view = ByteData.sublistView(bytes);
  bytes.setRange(0, 4, _magic);
  view.setUint8(4, mioDataVersion);
  view.setUint8(5, type);
  view.setUint16(6, 0, Endian.little);
  view.setUint32(8, channelId, Endian.little);
  view.setUint32(12, payload.length, Endian.little);
  bytes.setRange(mioDataHeaderBytes, bytes.length, payload);
  return bytes;
}

/// Decodes and validates a frame received from the data WebSocket.
MioDataFrame decodeMioDataFrame(
  Object? raw, {
  int maxFrameBytes = mioDataMaxFrameBytes,
}) {
  final Uint8List bytes;
  if (raw is Uint8List) {
    bytes = raw;
  } else if (raw is List<int>) {
    bytes = Uint8List.fromList(raw);
  } else {
    throw const FormatException('Data frames must be binary');
  }
  if (bytes.length < mioDataHeaderBytes) {
    throw const FormatException('Data frame is shorter than its header');
  }
  for (var index = 0; index < _magic.length; index++) {
    if (bytes[index] != _magic[index]) {
      throw const FormatException('Bad data frame magic');
    }
  }
  final view = ByteData.sublistView(bytes);
  final version = view.getUint8(4);
  if (version != mioDataVersion) {
    throw FormatException('Unsupported data frame version: $version');
  }
  final type = view.getUint8(5);
  final id = view.getUint32(8, Endian.little);
  final length = view.getUint32(12, Endian.little);
  if (id == 0) throw const FormatException('Channel id must be non-zero');
  if (length != bytes.length - mioDataHeaderBytes) {
    throw const FormatException('Data frame length does not match its payload');
  }
  if (length > maxFrameBytes) {
    throw FormatException('Data frame exceeds $maxFrameBytes bytes');
  }
  if (type != _frameData && type != _frameEnd) {
    throw FormatException('Unknown data frame type: $type');
  }
  if (type == _frameEnd && length != 0) {
    throw const FormatException('END frames carry no payload');
  }
  return MioDataFrame(
    type: type,
    channelId: id,
    payload: Uint8List.sublistView(bytes, mioDataHeaderBytes),
  );
}

typedef MioDataNotifier = void Function(
  String method,
  Map<String, Object?> params,
);
typedef MioDataSend = void Function(List<int> bytes);
typedef MioDataConsumer = FutureOr<void> Function(Uint8List bytes);
typedef MioDataCallback = FutureOr<void> Function();

/// A single send window attached to a data WebSocket.
class MioDataLaneHandle {
  MioDataLaneHandle._(this._owner, this.lane, this._send);

  final MioDataPlane _owner;
  final String lane;
  final MioDataSend _send;
  bool _active = true;

  bool get isActive => _active;

  void send(List<int> bytes) {
    if (_active) _send(bytes);
  }

  void detach() => _owner.detachLane(this);
}

/// One logical channel endpoint in the shell.
///
/// A channel is an ordered byte stream with a credit window in each direction.
/// Data frames travel on a data WebSocket; window updates, resets and successful
/// completion travel on the control WebSocket. Keeping control signals off the
/// data lane is important: a lane paused by backpressure must never be able to
/// hold back the acknowledgement that would unpause it.
class MioDataChannel {
  MioDataChannel._(
    this._owner, {
    required this.id,
    required this.lane,
    required this.kind,
    required this.inbound,
    required this.outbound,
    MioDataConsumer? onData,
    MioDataCallback? onFinish,
    MioDataCallback? onReset,
  })  : _onData = onData,
        _onFinish = onFinish,
        _onReset = onReset,
        _remoteFinished = !inbound,
        _localFinished = !outbound;

  final MioDataPlane _owner;
  final int id;
  final String lane;
  final String kind;
  final bool inbound;
  final bool outbound;
  final MioDataConsumer? _onData;
  final MioDataCallback? _onFinish;
  final MioDataCallback? _onReset;

  final Queue<Uint8List> _incoming = Queue<Uint8List>();
  Future<void>? _pumping;
  Future<void> _operations = Future<void>.value();

  bool _remoteFinished;
  bool _localFinished;
  bool _remoteReady = false;
  bool _closed = false;
  bool _pumpingNow = false;
  int _remoteWindow = 0;
  int _localWindow = 0;
  int _windowBytes = 0;
  int _pendingCredit = 0;
  Timer? _creditTimer;
  Completer<void>? _sendSignal;

  bool get isClosed => _closed;
  bool get isReady => _remoteReady;
  int get localWindow => _localWindow;
  int get remoteWindow => _remoteWindow;
  int get pendingCredit => _pendingCredit;
  int get bufferedIncomingBytes =>
      _incoming.fold<int>(0, (sum, chunk) => sum + chunk.length);

  /// Queues bytes for this channel. Operations are serialized, so calling
  /// `write()` and `finish()` without awaiting still preserves byte order.
  Future<void> write(List<int> bytes) {
    if (!outbound) {
      return Future<void>.error(
        StateError('Channel $id is not writable'),
      );
    }
    if (bytes.isEmpty) return Future<void>.value();
    final copy = bytes is Uint8List ? bytes : Uint8List.fromList(bytes);
    return _serial(() => _writeNow(copy));
  }

  Future<void> _writeNow(Uint8List data) async {
    var offset = 0;
    while (offset < data.length) {
      await _waitForSendWindow();
      if (_closed) throw StateError('Channel $id closed while writing');
      final handle = _owner._lanes[lane];
      if (handle == null || !handle.isActive) continue;
      final available = math.min(_remoteWindow, data.length - offset);
      if (available <= 0) continue;
      final length = math.min(available, _owner.maxFrameBytes);
      final chunk = Uint8List.sublistView(data, offset, offset + length);
      _remoteWindow -= length;
      handle.send(encodeMioDataFrame(_frameData, id, chunk));
      offset += length;
    }
  }

  Future<void> _waitForSendWindow() async {
    while (!_closed && !_localFinished) {
      final handle = _owner._lanes[lane];
      if (handle != null &&
          handle.isActive &&
          _remoteReady &&
          _remoteWindow > 0) {
        return;
      }
      final signal = _sendSignal ??= Completer<void>();
      await signal.future;
    }
    throw StateError('Channel $id is closed');
  }

  /// Sends END after all queued writes. For an inbound (page -> shell) channel
  /// the completion signal is sent by the shell once its consumer finishes.
  Future<void> finish() {
    if (!outbound) return Future<void>.value();
    return _serial(_finishNow);
  }

  Future<void> _finishNow() async {
    if (_closed || _localFinished) return;
    while (!_closed) {
      final handle = _owner._lanes[lane];
      if (handle != null && handle.isActive && _remoteReady) {
        handle.send(encodeMioDataFrame(_frameEnd, id, const <int>[]));
        _localFinished = true;
        await _maybeFinish();
        return;
      }
      final signal = _sendSignal ??= Completer<void>();
      await signal.future;
    }
  }

  /// Resets the channel and tells the page why. Safe to call from cleanup code
  /// and from inside an `onData` / `onFinish` callback.
  Future<void> abort([String reason = 'cancelled']) {
    return _abortFromLocal(reason, notifyPeer: true);
  }

  Future<T> _serial<T>(Future<T> Function() action) {
    final result = Completer<T>();
    _operations = _operations.then((_) async {
      try {
        result.complete(await action());
      } on Object catch (error, stack) {
        result.completeError(error, stack);
      }
    });
    return result.future;
  }

  void _wakeSenders() {
    final signal = _sendSignal;
    _sendSignal = null;
    if (signal != null && !signal.isCompleted) signal.complete();
  }

  /// Called by `channel.ready` from the page. Windows are counted from here,
  /// so no producer can put bytes on a lane before the page has registered the
  /// channel and supplied its receive window.
  Map<String, Object?> _ready(int windowBytes) {
    if (_closed) {
      throw MioApiException('CHANNEL_NOT_FOUND', 'Channel $id is closed');
    }
    if (_remoteReady) {
      throw MioApiException('BAD_REQUEST', 'Channel $id is already ready');
    }
    _windowBytes = windowBytes;
    _remoteReady = true;
    _remoteWindow = outbound ? windowBytes : 0;
    _localWindow = inbound ? windowBytes : 0;
    _wakeSenders();
    return <String, Object?>{'credit': _localWindow};
  }

  void _addRemoteCredit(int bytes) {
    if (_closed || !outbound) return;
    final next = _remoteWindow + bytes;
    if (next > _owner.maxWindowBytes) {
      throw MioApiException('BAD_REQUEST', 'Channel credit window overflow');
    }
    _remoteWindow = next;
    _wakeSenders();
  }

  void _receive(Uint8List payload) {
    if (_closed) return;
    if (!inbound || _remoteFinished) {
      unawaited(_abortFromLocal('unexpected data', notifyPeer: true));
      return;
    }
    if (payload.isEmpty) return;
    if (payload.length > _localWindow) {
      unawaited(_abortFromLocal('data exceeded the credit window', notifyPeer: true));
      return;
    }
    _localWindow -= payload.length;
    _incoming.add(payload);
    unawaited(_pump());
  }

  void _receiveEnd() {
    if (_closed) return;
    if (!inbound || _remoteFinished) {
      unawaited(_abortFromLocal('unexpected END frame', notifyPeer: true));
      return;
    }
    _remoteFinished = true;
    unawaited(_pump());
  }

  Future<void> _pump() {
    final running = _pumping;
    if (running != null) return running;
    final future = _pumpLoop();
    _pumping = future;
    return future.whenComplete(() {
      if (identical(_pumping, future)) _pumping = null;
      if (!_closed) {
        if (_incoming.isNotEmpty) {
          unawaited(_pump());
        } else {
          unawaited(_maybeFinish());
        }
      }
    });
  }

  Future<void> _pumpLoop() async {
    if (_pumpingNow) return;
    _pumpingNow = true;
    try {
      while (_incoming.isNotEmpty && !_closed) {
        final chunk = _incoming.removeFirst();
        try {
          await _onData?.call(chunk);
        } on Object {
          await _abortFromLocal('channel consumer failed', notifyPeer: true);
          return;
        }
        if (_closed) return;
        _queueCredit(chunk.length);
      }
      if (!_closed && _incoming.isEmpty && _remoteFinished) {
        _creditTimer?.cancel();
        _creditTimer = null;
        _pendingCredit = 0;
        try {
          await _onFinish?.call();
        } on Object {
          await _abortFromLocal('channel finish failed', notifyPeer: true);
          return;
        }
        await _maybeFinish();
      }
    } finally {
      _pumpingNow = false;
    }
  }

  void _queueCredit(int bytes) {
    if (_closed || !inbound) return;
    _pendingCredit += bytes;
    final threshold = math.max(1024, _windowBytes ~/ 4);
    if (_pendingCredit >= threshold) {
      _flushCredit();
      return;
    }
    _creditTimer ??= Timer(_owner.creditDelay, _flushCredit);
  }

  void _flushCredit() {
    _creditTimer?.cancel();
    _creditTimer = null;
    final bytes = _pendingCredit;
    if (bytes <= 0 || _closed) return;
    _pendingCredit = 0;
    _localWindow += bytes;
    _owner._sendNotification(
      'channel.credit',
      <String, Object?>{'id': id, 'bytes': bytes},
    );
  }

  Future<void> _maybeFinish() async {
    if (_closed || !_localFinished || !_remoteFinished) return;
    if (_incoming.isNotEmpty || _pumpingNow) return;
    _closed = true;
    _creditTimer?.cancel();
    _creditTimer = null;
    _sendSignal = null;
    _owner._channels.remove(id);
    _wakeSenders();
    if (inbound) {
      _owner._sendNotification('channel.done', <String, Object?>{'id': id});
    }
  }

  Future<void> _abortFromLocal(
    String reason, {
    required bool notifyPeer,
  }) async {
    if (_closed) return;
    _closed = true;
    _creditTimer?.cancel();
    _creditTimer = null;
    _sendSignal = null;
    _owner._channels.remove(id);
    _wakeSenders();
    if (notifyPeer) {
      _owner._sendNotification('channel.reset', <String, Object?>{
        'id': id,
        'reason': reason.length > 200 ? reason.substring(0, 200) : reason,
      });
    }
    try {
      await _onReset?.call();
    } on Object {
      // Cleanup must not turn a reset into a second failure.
    }
  }

  Future<void> _handlePeerReset(String reason) async {
    if (_closed) return;
    _closed = true;
    _creditTimer?.cancel();
    _creditTimer = null;
    _owner._channels.remove(id);
    _wakeSenders();
    try {
      await _onReset?.call();
    } on Object {
      // The peer already closed the channel.
    }
  }
}

/// Shell-side owner of the binary data plane.
///
/// Channels are created by domain modules (process, HTTP, fs). The server only
/// binds the WebSocket send functions and the control-plane notifier, so the
/// domain modules and transport framing stay independent of each other.
class MioDataPlane {
  MioDataPlane({
    this.defaultWindowBytes = mioDataDefaultWindowBytes,
    this.maxFrameBytes = mioDataMaxFrameBytes,
    this.maxWindowBytes = 16 * 1024 * 1024,
    this.creditDelay = const Duration(milliseconds: 16),
  });

  final int defaultWindowBytes;
  final int maxFrameBytes;
  final int maxWindowBytes;
  final Duration creditDelay;

  final Map<int, MioDataChannel> _channels = <int, MioDataChannel>{};
  final Map<String, MioDataLaneHandle> _lanes = <String, MioDataLaneHandle>{};
  MioDataNotifier? _notifier;
  String Function(String lane)? _urlFactory;
  int _nextChannelId = 1;
  bool _disposed = false;

  int get channelCount => _channels.length;
  bool get isDisposed => _disposed;
  Map<int, MioDataChannel> get channels =>
      Map<int, MioDataChannel>.unmodifiable(_channels);

  void bindNotifier(MioDataNotifier? notifier) => _notifier = notifier;

  void bindUrlFactory(String Function(String lane)? factory) =>
      _urlFactory = factory;

  void _sendNotification(String method, Map<String, Object?> params) {
    try {
      _notifier?.call(method, params);
    } on Object {
      // The control socket may already be closing.
    }
  }

  /// Control-plane `data.connect`: issues one single-use URL for a lane.
  Map<String, Object?> connectInfo(Map<String, dynamic> params) {
    if (_disposed) {
      throw MioApiException('UNSUPPORTED', 'The data plane is shut down');
    }
    final lane = _lane(params['lane']);
    final factory = _urlFactory;
    if (factory == null) {
      throw MioApiException('UNSUPPORTED', 'The local server is not ready');
    }
    return <String, Object?>{
      'url': factory(lane),
      'version': mioDataVersion,
      'maxFrameBytes': maxFrameBytes,
      'defaultWindowBytes': defaultWindowBytes,
    };
  }

  /// Control-plane `channel.ready`.
  Map<String, Object?> ready(Map<String, dynamic> params) {
    final channel = _requireChannel(params['id']);
    final window = _window(bytes: params['windowBytes']);
    return channel._ready(window);
  }

  /// Control-plane `channel.credit` notification.
  Object? credit(Map<String, dynamic> params) {
    final id = _channelId(params['id']);
    final bytes = params['bytes'];
    if (bytes is! num || bytes <= 0 || bytes.toInt() != bytes) {
      throw MioApiException('BAD_REQUEST', 'credit.bytes must be a positive integer');
    }
    final channel = _channels[id];
    channel?._addRemoteCredit(bytes.toInt());
    return null;
  }

  /// Control-plane `channel.reset` notification.
  Future<Object?> reset(Map<String, dynamic> params) async {
    final id = _channelId(params['id']);
    final channel = _channels[id];
    if (channel != null) {
      final reason = params['reason'];
      await channel._handlePeerReset(reason is String ? reason : 'peer reset');
    }
    return null;
  }

  /// Opens a shell -> page stream. Consumers receive bytes via a data lane.
  MioDataChannel openOutbound({
    required String lane,
    required String kind,
  }) {
    return _create(
      lane: lane,
      kind: kind,
      inbound: false,
      outbound: true,
      onData: null,
      onFinish: null,
      onReset: null,
    );
  }

  /// Opens a page -> shell stream. [onData] runs sequentially; credit is
  /// returned only after it completes, so a slow consumer pauses the sender.
  MioDataChannel openInbound({
    required String lane,
    required String kind,
    required MioDataConsumer onData,
    MioDataCallback? onFinish,
    MioDataCallback? onReset,
  }) {
    return _create(
      lane: lane,
      kind: kind,
      inbound: true,
      outbound: false,
      onData: onData,
      onFinish: onFinish,
      onReset: onReset,
    );
  }

  MioDataChannel _create({
    required String lane,
    required String kind,
    required bool inbound,
    required bool outbound,
    required MioDataConsumer? onData,
    required MioDataCallback? onFinish,
    required MioDataCallback? onReset,
  }) {
    if (_disposed) {
      throw MioApiException('UNSUPPORTED', 'The data plane is shut down');
    }
    if (!inbound && !outbound) {
      throw ArgumentError('A channel must have at least one direction');
    }
    final id = _nextChannelId++;
    final channel = MioDataChannel._(
      this,
      id: id,
      lane: _lane(lane),
      kind: kind,
      inbound: inbound,
      outbound: outbound,
      onData: onData,
      onFinish: onFinish,
      onReset: onReset,
    );
    _channels[id] = channel;
    return channel;
  }

  /// Binds a live data WebSocket to [lane]. Channels on an older socket for the
  /// same lane are reset: there is no transparent stream replay.
  MioDataLaneHandle attachLane(String lane, MioDataSend send) {
    final checked = _lane(lane);
    final previous = _lanes.remove(checked);
    if (previous != null) {
      previous._active = false;
      unawaited(_resetLaneChannels(checked, 'data lane replaced'));
    }
    final handle = MioDataLaneHandle._(this, checked, send);
    _lanes[checked] = handle;
    for (final channel in _channels.values.toList(growable: false)) {
      if (channel.lane == checked) channel._wakeSenders();
    }
    return handle;
  }

  void detachLane(MioDataLaneHandle handle) {
    if (!identical(_lanes[handle.lane], handle)) return;
    _lanes.remove(handle.lane);
    handle._active = false;
    unawaited(_resetLaneChannels(handle.lane, 'data connection closed'));
  }

  Future<void> _resetLaneChannels(String lane, String reason) async {
    final affected = _channels.values
        .where((channel) => channel.lane == lane)
        .toList(growable: false);
    for (final channel in affected) {
      await channel._abortFromLocal(reason, notifyPeer: true);
    }
  }

  /// Validates and dispatches one binary frame received from a lane.
  void handleFrame(String lane, Object? raw) {
    if (_disposed) return;
    final frame = decodeMioDataFrame(raw, maxFrameBytes: maxFrameBytes);
    final channel = _channels[frame.channelId];
    if (channel == null || channel.lane != lane) return;
    if (frame.isData) {
      channel._receive(frame.payload);
    } else if (frame.isEnd) {
      channel._receiveEnd();
    }
  }

  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;
    _urlFactory = null;
    _notifier = null;
    for (final handle in _lanes.values.toList(growable: false)) {
      handle._active = false;
    }
    _lanes.clear();
    for (final channel in _channels.values.toList(growable: false)) {
      await channel._abortFromLocal('data plane shut down', notifyPeer: false);
    }
  }

  MioDataChannel _requireChannel(Object? value) {
    final id = _channelId(value);
    final channel = _channels[id];
    if (channel == null) {
      throw MioApiException('CHANNEL_NOT_FOUND', 'Unknown data channel: $id');
    }
    return channel;
  }

  static int _channelId(Object? value) {
    if (value is! num || value <= 0 || value.toInt() != value) {
      throw MioApiException('BAD_REQUEST', 'channel id must be a positive integer');
    }
    return value.toInt();
  }

  int _window({required Object? bytes}) {
    final value = bytes ?? defaultWindowBytes;
    if (value is! num || value < 0 || value.toInt() != value) {
      throw MioApiException('BAD_REQUEST', 'windowBytes must be a non-negative integer');
    }
    if (value > maxWindowBytes) {
      throw MioApiException('BAD_REQUEST', 'windowBytes exceeds the session limit');
    }
    return value.toInt();
  }

  static String _lane(Object? value) {
    if (value is! String || !_allowedLanes.contains(value)) {
      throw MioApiException(
        'BAD_REQUEST',
        'Unknown data lane: $value (expected interactive or bulk)',
      );
    }
    return value;
  }
}
