// ignore_for_file: prefer_initializing_formals
import 'dart:async';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:simple_pip_mode/actions/pip_action.dart';
import 'package:simple_pip_mode/actions/pip_actions_layout.dart';
import 'package:simple_pip_mode/simple_pip.dart';

import 'data_plane.dart';
import 'errors.dart';

typedef MioPipEmit = void Function(String name, Object? data);

/// Shell-side Picture-in-Picture controller.
///
/// PiP itself is supplied by the `simple_pip_mode` Android plugin. Content is
/// deliberately not read from the WebView: the page paints/feeds its own RGBA
/// frames over a binary data channel, and the Android Flutter root swaps the
/// WebView for a Flutter [RawImage] while PiP is active.
class MioPipController {
  MioPipController({
    required MioDataPlane dataPlane,
    required MioPipEmit emit,
    required String platformName,
  })  : _data = dataPlane,
        _emit = emit,
        _platformName = platformName;

  static const MethodChannel _exitChannel = MethodChannel('mio/pip');
  static const int _maxPixels = 1920 * 1080;

  final MioDataPlane _data;
  final MioPipEmit _emit;
  final String _platformName;

  /// Rebuild the Android root when PiP starts or ends.
  final ValueNotifier<bool> active = ValueNotifier<bool>(false);

  /// Latest decoded RGBA frame. The root paints this instead of the WebView.
  final ValueNotifier<ui.Image?> image = ValueNotifier<ui.Image?>(null);

  SimplePip? _plugin;
  MioDataChannel? _channel;
  int? _width;
  int? _height;
  int? _fps;
  int _aspectX = 16;
  int _aspectY = 9;
  bool _seamlessResize = true;
  String _controls = 'none';
  bool _playing = false;
  bool _disposed = false;
  BytesBuilder _pending = BytesBuilder(copy: false);
  Uint8List? _latestFrame;
  bool _decoding = false;
  int _generation = 0;

  int get _frameBytes => (_width ?? 0) * (_height ?? 0) * 4;

  Future<Object?> call(String method, Map<String, dynamic> params) async {
    switch (method) {
      case 'pip.supported':
        return <String, Object?>{'supported': await _isSupported()};
      case 'pip.info':
        return <String, Object?>{
          'supported': await _isSupported(),
          'active': active.value,
          'width': _width,
          'height': _height,
          'fps': _fps,
          'frameBytes': _width == null ? null : _frameBytes,
          'aspectRatio': <int>[_aspectX, _aspectY],
          'seamlessResize': _seamlessResize,
          'controls': _controls,
          'playing': _playing,
        };
      case 'pip.start':
        return await _start(params);
      case 'pip.stop':
        return await _stop();
      case 'pip.update':
        return await _update(params);
      default:
        throw MioApiException(
          'METHOD_NOT_FOUND',
          'Unknown Mio PiP method: $method',
        );
    }
  }

  Future<bool> _isSupported() async {
    if (_platformName != 'android' || _disposed) return false;
    try {
      return await SimplePip.isPipAvailable;
    } on MissingPluginException {
      return false;
    } on PlatformException {
      return false;
    }
  }

  Future<Object?> _start(Map<String, dynamic> params) async {
    if (!await _isSupported()) {
      throw MioApiException(
        'PIP_UNSUPPORTED',
        'Picture-in-picture is not supported on this device/platform',
      );
    }
    if (_disposed) {
      throw MioApiException('PIP_FAILED', 'The PiP controller is shut down');
    }
    if (_channel != null || active.value) {
      throw MioApiException(
        'PIP_ALREADY_ACTIVE',
        'Picture-in-picture is already active or prepared; stop it first',
      );
    }

    final width = _intParam(params, 'width');
    final height = _intParam(params, 'height');
    if (width == null || height == null ||
        width < 16 || height < 16 || width > 1920 || height > 1080 ||
        width * height > _maxPixels) {
      throw MioApiException(
        'BAD_REQUEST',
        'pip.start needs a frame size from 16x16 up to 1920x1080 '
            '(max $_maxPixels pixels)',
      );
    }
    final fps = _intParam(params, 'fps') ?? 15;
    if (fps < 1 || fps > 60) {
      throw MioApiException('BAD_REQUEST', 'pip.start fps must be from 1 to 60');
    }

    var aspectX = width;
    var aspectY = height;
    final ratio = params['aspectRatio'];
    if (ratio != null && (ratio is! List || ratio.length != 2 ||
        ratio[0] is! num || ratio[1] is! num)) {
      throw MioApiException('BAD_REQUEST', 'aspectRatio must contain two numbers');
    }
    if (ratio is List && ratio.length == 2 &&
        ratio[0] is num && ratio[1] is num) {
      aspectX = (ratio[0] as num).toInt();
      aspectY = (ratio[1] as num).toInt();
    }
    if (aspectX <= 0 || aspectY <= 0) {
      throw MioApiException('BAD_REQUEST', 'aspectRatio must contain positive numbers');
    }
    final divisor = _gcd(aspectX, aspectY);
    aspectX = aspectX ~/ divisor;
    aspectY = aspectY ~/ divisor;
    final controls = _parseControls(params['controls']);
    final playing = params['playing'];
    if (playing != null && playing is! bool) {
      throw MioApiException('BAD_REQUEST', 'playing must be a boolean');
    }

    _width = width;
    _height = height;
    _fps = fps;
    _aspectX = aspectX;
    _aspectY = aspectY;
    _seamlessResize = params['seamlessResize'] != false;
    _controls = controls;
    _playing = playing == true;
    _pending = BytesBuilder(copy: false);
    _generation += 1;

    final plugin = _plugin ??= SimplePip(
      onPipEntered: _handleEntered,
      onPipExited: _handleExited,
      onPipAction: _handleAction,
    );
    final channel = _data.openInbound(
      lane: 'bulk',
      kind: 'pip.frames',
      onData: _acceptFrameBytes,
      onFinish: _acceptFrameStreamEnd,
      onReset: _handleFrameReset,
    );
    _channel = channel;

    try {
      final layoutSet = await plugin.setPipActionsLayout(_layoutFor(controls));
      if (!layoutSet) {
        throw MioApiException('PIP_FAILED', 'The system rejected PiP controls: $controls');
      }
      if (controls != 'none') await plugin.setIsPlaying(_playing);
      final entered = await plugin.enterPipMode(
        aspectRatio: (aspectX, aspectY),
        autoEnter: false,
        seamlessResize: _seamlessResize,
      );
      if (!entered) {
        throw MioApiException('PIP_FAILED', 'The system refused to enter picture-in-picture');
      }
    } on MioApiException {
      await _resetSession();
      rethrow;
    } on PlatformException catch (error) {
      await _resetSession();
      throw MioApiException('PIP_FAILED', error.message ?? 'Could not enter picture-in-picture');
    } on MissingPluginException {
      await _resetSession();
      throw MioApiException('PIP_UNSUPPORTED', 'The PiP plugin is not installed in this shell');
    }

    return <String, Object?>{
      'channel': channel.id,
      'lane': 'bulk',
      'width': width,
      'height': height,
      'fps': fps,
      'frameBytes': _frameBytes,
      'format': 'rgba8888',
      'controls': controls,
      'playing': _playing,
    };
  }

  Future<Object?> _stop() async {
    if (_channel == null) {
      return <String, Object?>{'active': false};
    }
    if (active.value) {
      try {
        await _exitChannel.invokeMethod<bool>('exit');
      } on MissingPluginException {
        // A shell built without the exit hook still cleans up its local state.
      } on PlatformException {
        // Fall through: the session and frame channel must still be released.
      }
    }
    await _resetSession();
    return <String, Object?>{'active': active.value};
  }

  Future<Object?> _update(Map<String, dynamic> params) async {
    final plugin = _plugin;
    if (_channel == null || plugin == null) {
      throw MioApiException('PIP_FAILED', 'No PiP session is prepared; call pip.start first');
    }
    var aspectX = _aspectX;
    var aspectY = _aspectY;
    var seamless = _seamlessResize;
    final ratio = params['aspectRatio'];
    if (ratio != null) {
      if (ratio is! List || ratio.length != 2 ||
          ratio[0] is! num || ratio[1] is! num) {
        throw MioApiException('BAD_REQUEST', 'aspectRatio must contain two numbers');
      }
      aspectX = (ratio[0] as num).toInt();
      aspectY = (ratio[1] as num).toInt();
      if (aspectX <= 0 || aspectY <= 0 || aspectX > 1000 || aspectY > 1000) {
        throw MioApiException(
          'BAD_REQUEST',
          'aspectRatio values must be from 1 to 1000',
        );
      }
      final divisor = _gcd(aspectX, aspectY);
      aspectX = aspectX ~/ divisor;
      aspectY = aspectY ~/ divisor;
    }
    if (params['seamlessResize'] != null) {
      if (params['seamlessResize'] is! bool) {
        throw MioApiException('BAD_REQUEST', 'seamlessResize must be a boolean');
      }
      seamless = params['seamlessResize'] == true;
    }
    String? controls;
    if (params['controls'] != null) {
      controls = _parseControls(params['controls']);
    }
    final playing = params['playing'];
    if (playing != null && playing is! bool) {
      throw MioApiException('BAD_REQUEST', 'playing must be a boolean');
    }

    final aspectChanged = aspectX != _aspectX || aspectY != _aspectY ||
        seamless != _seamlessResize;
    _aspectX = aspectX;
    _aspectY = aspectY;
    _seamlessResize = seamless;
    if (controls != null) await _applyControls(controls, plugin);
    if (playing != null) {
      await plugin.setIsPlaying(playing);
      _playing = playing;
    }
    if (aspectChanged) {
      try {
        // Android 12+ applies ratio/seamless-resize to the live PiP window.
        // Older releases pick these up the next time PiP is entered.
        await plugin.setAutoPipMode(
          aspectRatio: (_aspectX, _aspectY),
          seamlessResize: _seamlessResize,
          autoEnter: false,
        );
      } on PlatformException {
        // Expected on Android 11 and older.
      } on MissingPluginException {
        // Older shell without the update hook; in-session state still updated.
      }
    }
    return <String, Object?>{
      'controls': _controls,
      'playing': _playing,
      'aspectRatio': <int>[_aspectX, _aspectY],
      'seamlessResize': _seamlessResize,
    };
  }

  Future<void> _applyControls(String controls, SimplePip plugin) async {
    final layoutSet = await plugin.setPipActionsLayout(_layoutFor(controls));
    if (!layoutSet) {
      throw MioApiException('PIP_FAILED', 'The system rejected PiP controls: $controls');
    }
    _controls = controls;
    // setIsPlaying renders play/pause layouts on every supported Android
    // version. Layouts without play/pause need setAutoPipMode (Android 12+).
    final rendered = await plugin.setIsPlaying(_playing);
    if (!rendered) {
      try {
        await plugin.setAutoPipMode(
          aspectRatio: (_aspectX, _aspectY),
          seamlessResize: _seamlessResize,
          autoEnter: false,
        );
      } on PlatformException {
        // Pre-S cannot re-apply a live params update; the next enter uses it.
      } on MissingPluginException {
        // Nothing else to update.
      }
    }
  }

  void _handleAction(PipAction action) {
    if (_disposed || _channel == null) return;
    _emit('pip.action', <String, Object?>{'action': action.name});
  }

  void _handleEntered() {
    if (_disposed || _width == null || active.value) return;
    active.value = true;
    _emit('pip.state', <String, Object?>{
      'state': 'entered',
      'width': _width,
      'height': _height,
    });
  }

  void _handleExited() {
    if (_disposed) return;
    unawaited(_resetSession());
  }

  Future<void> _acceptFrameBytes(Uint8List chunk) async {
    final width = _width;
    final height = _height;
    if (width == null || height == null || _channel == null) {
      throw StateError('PiP frame received without an active session');
    }
    _pending.add(chunk);
    if (_pending.length < _frameBytes) return;
    if (_pending.length > _frameBytes) {
      _emit('pip.error', <String, Object?>{
        'code': 'PIP_FRAME_SIZE_MISMATCH',
        'message': 'PiP frame did not match ${_width}x$_height RGBA',
      });
      await _channel?.abort('PiP frame size mismatch');
      return;
    }
    _latestFrame = _pending.takeBytes();
    if (!_decoding) unawaited(_decodeLatest());
  }

  Future<void> _acceptFrameStreamEnd() async {
    // The page normally keeps the frame channel open until pip.stop(); a clean
    // END from a low-level caller also exits PiP and releases the session.
    await _stop();
  }

  void _handleFrameReset() {
    if (_channel == null) return;
    unawaited(_resetSession());
  }

  Future<void> _decodeLatest() async {
    if (_decoding) return;
    _decoding = true;
    final generation = _generation;
    try {
      while (!_disposed && generation == _generation) {
        final bytes = _latestFrame;
        if (bytes == null) break;
        _latestFrame = null;
        final width = _width;
        final height = _height;
        if (width == null || height == null) break;
        final decoded = await _decodeRgba(bytes, width, height);
        if (_disposed || generation != _generation || _channel == null) {
          decoded.dispose();
          break;
        }
        final previous = image.value;
        image.value = decoded;
        previous?.dispose();
      }
    } on Object catch (error) {
      // A malformed frame must not crash the Flutter isolate; the next valid
      // frame replaces it.
      if (!_disposed) {
        _emit('pip.error', <String, Object?>{
          'code': 'PIP_FRAME_DECODE_FAILED',
          'message': '$error',
        });
      }
    } finally {
      _decoding = false;
      if (!_disposed && _latestFrame != null) unawaited(_decodeLatest());
    }
  }

  static Future<ui.Image> _decodeRgba(Uint8List bytes, int width, int height) async {
    final buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
    final descriptor = ui.ImageDescriptor.raw(
      buffer,
      width: width,
      height: height,
      rowBytes: width * 4,
      pixelFormat: ui.PixelFormat.rgba8888,
    );
    final codec = await descriptor.instantiateCodec();
    try {
      final frame = await codec.getNextFrame();
      return frame.image;
    } finally {
      codec.dispose();
      descriptor.dispose();
      buffer.dispose();
    }
  }

  Future<void> _resetSession() async {
    final wasActive = active.value;
    final channel = _channel;
    _generation += 1;
    _channel = null;
    _width = null;
    _height = null;
    _fps = null;
    _aspectX = 16;
    _aspectY = 9;
    _seamlessResize = true;
    _controls = 'none';
    _playing = false;
    _pending = BytesBuilder(copy: false);
    _latestFrame = null;
    if (active.value) active.value = false;
    final previous = image.value;
    image.value = null;
    previous?.dispose();
    if (channel != null) {
      await channel.abort('PiP session ended');
    }
    if (wasActive) {
      _emit('pip.state', <String, Object?>{
        'state': 'exited',
        'width': null,
        'height': null,
      });
    }
  }

  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;
    await _resetSession();
    image.dispose();
    active.dispose();
  }

  static int? _intParam(Map<String, dynamic> params, String key) {
    final value = params[key];
    if (value is int) return value;
    if (value is num) return value.toInt();
    return null;
  }

  static const Set<String> _controlLayouts = {
    'none',
    'media',
    'mediaOnlyPause',
    'mediaLive',
    'mediaWithSeek10',
  };

  static String _parseControls(Object? value) {
    if (value == null) return 'none';
    if (value is! String || !_controlLayouts.contains(value)) {
      throw MioApiException(
        'BAD_REQUEST',
        'controls must be one of ${_controlLayouts.join(', ')}',
      );
    }
    return value;
  }

  static PipActionsLayout _layoutFor(String name) {
    return switch (name) {
      'none' => PipActionsLayout.none,
      'media' => PipActionsLayout.media,
      'mediaOnlyPause' => PipActionsLayout.mediaOnlyPause,
      'mediaLive' => PipActionsLayout.mediaLive,
      'mediaWithSeek10' => PipActionsLayout.mediaWithSeek10,
      _ => PipActionsLayout.none,
    };
  }

  static int _gcd(int a, int b) {
    while (b != 0) {
      final next = a % b;
      a = b;
      b = next;
    }
    return math.max(1, a);
  }
}
