import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'errors.dart';

/// Raw TCP connections for the page.
///
/// The control plane (`tcp.connect`, options, close) runs over the JSON-RPC
/// bridge, but no payload byte ever does: every connection gets its own
/// WebSocket carrying binary frames. Base64 over JSON would double the memory
/// and put the JSON parser on the hot path of every chunk.
///
/// Data frames on the channel:
///   page -> shell  binary frame: bytes to write to the TCP socket
///   shell -> page  binary frame: bytes read from the TCP socket
///
/// Acknowledgements (`tcp.ack`) travel over the JSON-RPC bridge instead: the
/// shell pauses the channel when the TCP socket's write buffer is full, and an
/// ack queued behind paused data would deadlock both directions.
///
/// Flow control is explicit and bounded in both directions; nothing is dropped.
///
///   shell -> page  the shell only sends while fewer than `window` bytes are
///                  unacknowledged. The page calls `tcp.ack` once it received
///                  the bytes, so a slow page pauses the TCP socket instead of
///                  growing a buffer (the TCP socket stays paused, and the
///                  remote's window closes, until the acks arrive).
///   page -> shell  when the TCP socket's write buffer exceeds `window`, the
///                  WebSocket subscription is paused until `socket.flush`
///                  completes. Pausing the subscription stops reading the
///                  underlying socket, so the browser's `bufferedAmount` grows
///                  and the page can throttle its own sends.
class MioTcpApi {
  MioTcpApi({
    this.maxConnections = 64,
    this.defaultWindow = 256 * 1024,
    this.attachTimeout = const Duration(seconds: 15),
  });

  /// Concurrent connections allowed per app.
  final int maxConnections;

  /// Default bytes in flight before the source is paused; `tcp.connect` can
  /// override it per connection.
  final int defaultWindow;

  /// Closes a connection whose data channel never opened (the page forgot to
  /// connect the WebSocket).
  final Duration attachTimeout;

  String Function(String id)? _urlFactory;
  final Map<String, _TcpConnection> _connections = <String, _TcpConnection>{};
  final Random _random = Random.secure();

  /// The server knows its own origin and port, so the single-use URL for a
  /// connection's data channel is minted there rather than here.
  void bindUrlFactory(String Function(String id)? factory) {
    _urlFactory = factory;
  }

  Future<Object?> call(String method, Map<String, dynamic> params) async {
    switch (method) {
      case 'tcp.connect':
        return await _connect(params);
      case 'tcp.list':
        return _connections.values
            .map((connection) => connection.info)
            .toList(growable: false);
      case 'tcp.info':
        return _require(params).info;
      case 'tcp.close':
        return await _close(params);
      case 'tcp.finish':
        return await _finish(params);
      case 'tcp.pause':
        return _require(params).pause();
      case 'tcp.resume':
        return _require(params).resume();
      case 'tcp.setOption':
        return _require(params).setOption(params);
      case 'tcp.ack':
        return _ack(params);
      default:
        throw MioApiException(
          'METHOD_NOT_FOUND',
          'Unknown Mio API method: $method',
        );
    }
  }

  /// Binds a page's WebSocket to [id]; false when the connection is gone or
  /// already has a channel.
  bool attach(String id, WebSocket socket) {
    final connection = _connections[id];
    if (connection == null) return false;
    return connection.attach(socket);
  }

  Future<void> dispose() async {
    final all = _connections.values.toList(growable: false);
    await Future.wait(all.map(
      (connection) => connection.shutdown(
        code: 1000,
        reason: 'shutdown',
        notifyChannel: true,
      ),
    ));
  }

  Future<Object?> _connect(Map<String, dynamic> params) async {
    if (_connections.length >= maxConnections) {
      throw MioApiException(
        'TCP_LIMIT',
        'Too many open TCP connections (limit $maxConnections)',
      );
    }
    final urlFactory = _urlFactory;
    if (urlFactory == null) {
      throw MioApiException(
        'UNSUPPORTED',
        'TCP connections need the local shell server',
      );
    }

    final host = _requiredString(params, 'host');
    final port = _port(params, 'port');
    final timeoutMs = _int(params, 'timeoutMs') ?? 10000;
    final noDelay = params['noDelay'] is bool ? params['noDelay'] as bool : true;
    final localAddress = _string(params, 'localAddress');
    final localPort = _int(params, 'localPort') ?? 0;
    final idleTimeoutMs = _int(params, 'idleTimeoutMs') ?? 0;
    final windowBytes = _windowBytes(params);

    final Socket socket;
    try {
      socket = await Socket.connect(
        host,
        port,
        sourceAddress: localAddress,
        sourcePort: localPort,
        timeout: timeoutMs > 0 ? Duration(milliseconds: timeoutMs) : null,
      );
    } on SocketException catch (error) {
      throw MioApiException(
        _isTimeout(error) ? 'TCP_TIMEOUT' : 'TCP_CONNECT_FAILED',
        error.message.isEmpty ? error.toString() : error.message,
        {'host': host, 'port': port},
      );
    } on Object catch (error) {
      throw MioApiException(
        'TCP_CONNECT_FAILED',
        '$error',
        {'host': host, 'port': port},
      );
    }

    // Low-latency by default. Best effort: a platform that rejects the option
    // must not fail the connection.
    try {
      socket.setOption(SocketOption.tcpNoDelay, noDelay);
    } on Object {
      // Ignored: the connection works, it just keeps the OS default.
    }

    final id = _newId();
    String url;
    try {
      url = urlFactory(id);
    } on Object catch (error) {
      socket.destroy();
      throw MioApiException('TCP_ERROR', 'Could not mint a channel URL: $error');
    }

    final connection = _TcpConnection(
      id: id,
      host: host,
      port: port,
      socket: socket,
      window: windowBytes,
      attachTimeout: attachTimeout,
      idleTimeout: idleTimeoutMs > 0 ? Duration(milliseconds: idleTimeoutMs) : null,
      noDelay: noDelay,
      onClosed: _connections.remove,
    );
    _connections[id] = connection;
    connection.start();

    return <String, Object?>{
      ...connection.info,
      'url': url,
    };
  }

  /// Acknowledgements travel over the JSON-RPC bridge, not the data channel:
  /// the shell pauses that channel when the TCP socket's write buffer is full,
  /// and an ack queued behind paused data would deadlock both directions.
  Object? _ack(Map<String, dynamic> params) {
    final connection = _require(params);
    final bytes = _int(params, 'bytes');
    if (bytes == null || bytes < 0) {
      throw MioApiException('BAD_REQUEST', 'Missing integer parameter: bytes');
    }
    connection.acknowledge(bytes);
    return null;
  }

  Future<Object?> _close(Map<String, dynamic> params) async {
    final connection = _require(params);
    final force = params['force'] == true;
    await connection.shutdown(
      code: 1000,
      reason: force ? 'destroyed' : 'closed',
      notifyChannel: true,
      force: force,
    );
    return <String, Object?>{'closed': true};
  }

  Future<Object?> _finish(Map<String, dynamic> params) async {
    await _require(params).finish();
    return <String, Object?>{'finished': true};
  }

  _TcpConnection _require(Map<String, dynamic> params) {
    final id = _requiredString(params, 'id');
    final connection = _connections[id];
    if (connection == null) {
      throw MioApiException(
        'TCP_NOT_FOUND',
        'No such TCP connection: $id',
        {'id': id},
      );
    }
    return connection;
  }

  String _newId() {
    final bytes = List<int>.generate(12, (_) => _random.nextInt(256));
    return base64Url.encode(bytes).replaceAll('=', '');
  }

  int _windowBytes(Map<String, dynamic> params) {
    final value = _int(params, 'windowBytes');
    if (value == null) return defaultWindow;
    if (value < 1024 || value > 16 * 1024 * 1024) {
      throw MioApiException(
        'BAD_REQUEST',
        'windowBytes must be between 1024 and 16777216',
      );
    }
    return value;
  }

  static String _requiredString(Map<String, dynamic> params, String key) {
    final value = _string(params, key);
    if (value == null) {
      throw MioApiException('BAD_REQUEST', 'Missing string parameter: $key');
    }
    return value;
  }

  static String? _string(Map<String, dynamic> params, String key) {
    final value = params[key];
    return value is String && value.isNotEmpty ? value : null;
  }

  static int? _int(Map<String, dynamic> params, String key) {
    final value = params[key];
    if (value == null) return null;
    if (value is int) return value;
    if (value is num && value == value.roundToDouble()) return value.toInt();
    throw MioApiException('BAD_REQUEST', 'Expected an integer parameter: $key');
  }

  static int _port(Map<String, dynamic> params, String key) {
    final value = _int(params, key);
    if (value == null || value < 1 || value > 65535) {
      throw MioApiException(
        'BAD_REQUEST',
        'Invalid port for $key (expected 1..65535)',
      );
    }
    return value;
  }

  static bool _isTimeout(SocketException error) {
    final message = error.message.toLowerCase();
    if (message.contains('timed out') || message.contains('timeout')) return true;
    final code = error.osError?.errorCode;
    // ETIMEDOUT on Linux/macOS (110/60), WSAETIMEDOUT on Windows (10060).
    return code == 110 || code == 60 || code == 10060;
  }
}

/// One raw TCP connection and its optional WebSocket data channel.
class _TcpConnection {
  _TcpConnection({
    required this.id,
    required this.host,
    required this.port,
    required this.socket,
    required this.window,
    required this.attachTimeout,
    required this.onClosed,
    required this.noDelay,
    this.idleTimeout,
  }) : openedAt = DateTime.now().toUtc();

  final String id;
  final String host;
  final int port;
  final Socket socket;
  final int window;
  final Duration attachTimeout;
  final void Function(String id) onClosed;
  final Duration? idleTimeout;
  final DateTime openedAt;

  bool noDelay;

  WebSocket? _ws;
  StreamSubscription<Uint8List>? _tcpSub;
  StreamSubscription<dynamic>? _wsSub;

  /// Bytes the remote sent before the page's WebSocket attached.
  final BytesBuilder _early = BytesBuilder(copy: false);

  int bytesIn = 0;
  int bytesOut = 0;
  int _unacked = 0;
  bool _pagePaused = false;
  bool _tcpPaused = false;
  bool _wsPaused = false;
  bool _flushingIn = false;
  int _queuedIn = 0;
  bool _closed = false;
  bool _writeClosed = false;
  Timer? _attachTimer;
  Timer? _idleTimer;

  Map<String, Object?> get info => <String, Object?>{
        'id': id,
        'host': host,
        'port': port,
        'state': _closed ? 'closed' : 'open',
        'attached': _ws != null,
        'paused': _pagePaused,
        'writeClosed': _writeClosed,
        'bytesIn': bytesIn,
        'bytesOut': bytesOut,
        // Bytes the shell sent to the page that the page has not acknowledged.
        'inFlight': _unacked,
        'noDelay': noDelay,
        'window': window,
        'openedAt': openedAt.toIso8601String(),
      };

  void start() {
    _attachTimer = Timer(attachTimeout, () {
      _attachTimer = null;
      unawaited(shutdown(code: 1000, reason: 'no channel', notifyChannel: false));
    });
    _touchIdle();
    _tcpSub = socket.listen(
      _onTcpData,
      onError: (Object _) {
        unawaited(shutdown(code: 1011, reason: 'socket error', notifyChannel: true));
      },
      onDone: () {
        unawaited(shutdown(code: 1000, reason: 'remote closed', notifyChannel: true));
      },
      cancelOnError: true,
    );
  }

  bool attach(WebSocket ws) {
    if (_closed || _ws != null) return false;
    _attachTimer?.cancel();
    _attachTimer = null;
    _ws = ws;
    _wsSub = ws.listen(
      _onWsMessage,
      onError: (Object _) {
        unawaited(shutdown(code: 1011, reason: 'channel error', notifyChannel: false));
      },
      onDone: () {
        unawaited(shutdown(code: 1000, reason: 'page closed', notifyChannel: false));
      },
      cancelOnError: true,
    );
    if (_early.isNotEmpty) {
      final pending = _early.takeBytes();
      ws.add(pending);
      _unacked += pending.length;
    }
    _syncTcpFlow();
    return true;
  }

  Map<String, Object?> pause() {
    if (!_closed && !_pagePaused) {
      _pagePaused = true;
      _syncTcpFlow();
    }
    return info;
  }

  Map<String, Object?> resume() {
    if (!_closed && _pagePaused) {
      _pagePaused = false;
      _syncTcpFlow();
    }
    return info;
  }

  Map<String, Object?> setOption(Map<String, dynamic> params) {
    if (params['noDelay'] is bool) {
      noDelay = params['noDelay'] as bool;
      if (!_closed) {
        try {
          socket.setOption(SocketOption.tcpNoDelay, noDelay);
        } on Object {
          // Best effort, like the connect-time option.
        }
      }
    }
    return info;
  }

  /// Half-close: sends FIN once queued writes are flushed, but keeps reading.
  ///
  /// The WebSocket stays open so the page still receives what the remote sends
  /// after the FIN. Writing after this is a protocol error.
  Future<void> finish() async {
    if (_closed || _writeClosed) return;
    _writeClosed = true;
    try {
      await socket.close();
    } on Object {
      // The socket may already be gone; the channel close reports it.
    }
  }

  void _syncTcpFlow() {
    final sub = _tcpSub;
    if (sub == null || _closed) return;
    final pending = _ws == null ? _early.length : _unacked;
    final shouldPause = _pagePaused || pending >= window;
    if (shouldPause == _tcpPaused) return;
    _tcpPaused = shouldPause;
    if (shouldPause) {
      sub.pause();
    } else {
      sub.resume();
    }
  }

  void _onTcpData(Uint8List chunk) {
    if (_closed) return;
    bytesIn += chunk.length;
    _touchIdle();
    final ws = _ws;
    if (ws == null) {
      _early.add(chunk);
      _syncTcpFlow();
      return;
    }
    ws.add(chunk);
    _unacked += chunk.length;
    _syncTcpFlow();
  }

  void _onWsMessage(dynamic message) {
    if (_closed) return;
    if (message is! List<int>) {
      unawaited(shutdown(code: 1003, reason: 'binary frames only', notifyChannel: true));
      return;
    }
    if (_writeClosed) {
      unawaited(shutdown(code: 1008, reason: 'write after finish', notifyChannel: true));
      return;
    }
    bytesOut += message.length;
    _touchIdle();
    socket.add(message);
    _queuedIn += message.length;
    // Only flush after pausing the WebSocket: an IOSink rejects add() while
    // flush() is in flight ("StreamSink is bound to a stream"), so flushing on
    // every message loses whichever messages arrive during the wait.
    if (_queuedIn >= window && !_wsPaused) {
      _wsPaused = true;
      _wsSub?.pause();
      _flushIn();
    }
  }

  /// The page received [bytes] more of what the shell sent.
  void acknowledge(int bytes) {
    if (_closed) return;
    _unacked -= bytes;
    if (_unacked < 0) _unacked = 0;
    _syncTcpFlow();
  }

  void _flushIn() {
    if (_flushingIn || _closed) return;
    _flushingIn = true;
    socket.flush().then<void>((_) {
      _flushingIn = false;
      _queuedIn = 0;
      if (_wsPaused && !_closed) {
        _wsPaused = false;
        _wsSub?.resume();
      }
    }, onError: (Object _) {
      _flushingIn = false;
    });
  }

  void _touchIdle() {
    final timeout = idleTimeout;
    if (timeout == null || _closed) return;
    _idleTimer?.cancel();
    _idleTimer = Timer(timeout, () {
      unawaited(shutdown(code: 1000, reason: 'idle', notifyChannel: true));
    });
  }

  /// Releases everything. Runs once; further calls are no-ops.
  Future<void> shutdown({
    required int code,
    required String reason,
    required bool notifyChannel,
    bool force = false,
  }) async {
    if (_closed) return;
    _closed = true;
    _attachTimer?.cancel();
    _attachTimer = null;
    _idleTimer?.cancel();
    _idleTimer = null;
    final tcpSub = _tcpSub;
    _tcpSub = null;
    await tcpSub?.cancel();
    final wsSub = _wsSub;
    _wsSub = null;
    await wsSub?.cancel();
    final ws = _ws;
    if (notifyChannel && ws != null) {
      // Not awaited: the close handshake waits up to 5 s for the peer's close
      // frame, and a control call must not block on a page that went away.
      unawaited(ws.close(code, reason).catchError((Object _) {
        // The channel is already gone.
      }));
    }
    if (force) {
      socket.destroy();
    } else {
      try {
        // `Socket.close` only closes the sending side; the FIN goes out after
        // queued writes are flushed.
        await socket.close();
      } on Object {
        // Already closed.
      }
      socket.destroy();
    }
    onClosed(id);
  }
}
