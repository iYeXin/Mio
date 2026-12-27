import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:file_selector/file_selector.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:open_filex/open_filex.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:url_launcher/url_launcher.dart';

import 'app_manifest.dart';
import 'file_locations.dart';
import 'known_folders.dart';
import 'media_store.dart';
import 'asar.dart';
import 'atomic_file.dart';
import 'bluetooth_controller.dart';
import 'bluetooth_flutter_blue_plus.dart';
import 'data_plane.dart';
import 'errors.dart';
import 'device_api.dart';
import 'extras_api.dart';
import 'http_api.dart';
import 'mime.dart';
import 'native_manager.dart';
import 'notifications.dart';
import 'permissions.dart';
import 'pip_controller.dart';
import 'platform_actions.dart';
import 'process_manager.dart';
import 'tcp_api.dart';
import 'window_actions.dart';

export 'errors.dart' show MioApiException;

const String mioApiVersion = '3.0.0';

/// Color the shell paints behind the Android status bar (set via platform.setSystemBars).
final ValueNotifier<Color?> mioSystemBarColor = ValueNotifier<Color?>(null);

/// Template build version. CI passes it with --dart-define so the shell reports
/// the same version as the release manifest.
const String mioTemplateVersion = String.fromEnvironment(
  'MIO_TEMPLATE_VERSION',
  defaultValue: '0.1.2',
);

final GlobalKey<NavigatorState> mioNavigatorKey = GlobalKey<NavigatorState>();

typedef MioEventSink = void Function(String name, Object? data);

class MioApi with WidgetsBindingObserver {
  MioApi({
    required this.manifest,
    required this.dataDir,
    required this.platformName,
    required this.windowActions,
    KnownFolders? knownFolders,
    MediaStoreClient? mediaStore,
    SafStore? saf,
    MioTcpApi? tcp,
    this.asar,
  })  : _fsRoot = Directory(p.join(dataDir.path, 'app')),
        platformActions = createPlatformActions(platformName),
        _data = MioDataPlane() {
    WidgetsBinding.instance.addObserver(this);
    _fsRoot.createSync(recursive: true);
    _mediaStore = mediaStore ??
        (platformName == 'android'
            ? ChannelMediaStore(
                supported: true,
                cacheDir: p.join(dataDir.path, 'tmp'),
              )
            : null);
    _saf = saf ??
        (platformName == 'android'
            ? ChannelSaf(cacheDir: p.join(dataDir.path, 'tmp'))
            : null);
    _locations = MioLocations(
      sandboxRoot: _fsRoot.path,
      platformName: platformName,
      folders: knownFolders,
      mediaStore: _mediaStore,
    );
    _processManager = MioProcessManager(
      // Sidecars may only live next to the installed executable or inside the
      // app data directory; nothing else is startable from the page.
      roots: <String>[p.dirname(Platform.resolvedExecutable), _fsRoot.path],
      emit: emit,
      dataPlane: _data,
    );
    _nativeManager = MioNativeManager(
      asar: asar,
      extractRoot: Directory(p.join(dataDir.path, 'native')),
      platformName: platformName,
      emit: emit,
    );
    _tcp = tcp ?? MioTcpApi();
    _http = MioHttpApi(
      emit: emit,
      resolvePath: _resolvePath,
      platformName: platformName,
      scratchDir: Directory(p.join(_fsRoot.path, '.mio-http')),
      dataPlane: _data,
    );
    _device = MioDeviceApi(
      platformName: platformName,
      manifest: manifest,
      dataDir: dataDir,
    );
    _extras = MioExtrasApi(
      platformName: platformName,
      emit: emit,
      resolvePath: _resolvePath,
    );
    _permissions = MioPermissions(platformName: platformName, manifest: manifest);
    _notifications = MioNotifications(
      platformName: platformName,
      manifest: manifest,
      emit: emit,
    );
    _pip = MioPipController(
      dataPlane: _data,
      emit: emit,
      platformName: platformName,
    );
    _bluetooth = MioBluetoothController(
      backend: FlutterBluePlusBackend(),
      emit: emit,
    );
  }

  final AppManifest manifest;
  final Directory dataDir;
  final String platformName;
  final WindowActions windowActions;
  final PlatformActions platformActions;
  final AsarArchive? asar;
  final Directory _fsRoot;
  final MioDataPlane _data;
  late final MioLocations _locations;
  late final MediaStoreClient? _mediaStore;
  late final SafStore? _saf;
  final Map<String, List<String>> _pendingUploads = <String, List<String>>{};

  /// Devtools are available when configured explicitly, otherwise in dev only.
  bool get devTools => manifest.devTools ?? (asar == null);

  /// Theme the page should render: `window.theme` when it is forced, otherwise
  /// the current system brightness.
  String get resolvedTheme {
    final theme = manifest.theme;
    if (theme == 'light' || theme == 'dark') return theme;
    return WidgetsBinding.instance.platformDispatcher.platformBrightness ==
            Brightness.dark
        ? 'dark'
        : 'light';
  }

  /// Applies `window.theme`, `android.statusBar` and `android.orientation`
  /// before the first frame, so the splash and the bars agree with the theme
  /// the app declared instead of the system default.
  Future<void> applyStartupChrome() async {
    if (platformName != 'android') return;
    try {
      await const MethodChannel('mio/runtime')
          .invokeMethod<Object?>('applyTheme', {'theme': manifest.theme});
      if (manifest.orientation != 'auto') {
        await platformActions.orientation(manifest.orientation);
      }
    } on Exception {
      // Theme and rotation are best effort; the page can still set them.
    }
    await applySystemBarsDefault();
  }

  /// Applies `android.statusBar` and the theme's icon default.
  ///
  /// Called once before the first frame and once after it: hiding a bar before
  /// the window is attached is dropped by the system on some devices.
  Future<void> applySystemBarsDefault() async {
    if (platformName != 'android') return;
    try {
      await _setSystemBars(<String, dynamic>{
        'statusBar': manifest.statusBar,
        'statusBarIcons': resolvedTheme == 'dark' ? 'light' : 'dark',
      });
    } on Exception {
      // Startup chrome is best effort; the page can still call
      // platform.setSystemBars itself.
    }
  }

  late final MioProcessManager _processManager;
  late final MioNativeManager _nativeManager;
  late final MioTcpApi _tcp;

  /// Raw TCP connections; the server binds the data-channel URL factory.
  MioTcpApi get tcp => _tcp;

  late final MioHttpApi _http;
  late final MioDeviceApi _device;
  late final MioExtrasApi _extras;
  late final MioPermissions _permissions;
  late final MioNotifications _notifications;
  late final MioPipController _pip;
  late final MioBluetoothController _bluetooth;

  /// Binary data plane shared by process pipes, HTTP bodies and file streams.
  MioDataPlane get data => _data;

  /// Runtime permission broker used by the bridge and Android WebView.
  MioPermissions get permissions => _permissions;

  /// Android Picture-in-Picture session and non-WebView frame renderer.
  MioPipController get pip => _pip;

  /// BLE scanning, connection and GATT operations (Android + Windows).
  MioBluetoothController get bluetooth => _bluetooth;

  /// When the shell finished starting; exposed for diagnostics.
  final DateTime _startedAt = DateTime.now().toUtc();

  MioEventSink? _eventSink;

  void bindEventSink(MioEventSink? sink) {
    _eventSink = sink;
  }

  /// The server owns the control WebSocket; the data plane only needs a way to
  /// send small credit / reset / completion notifications through it.
  void bindDataNotifier(MioDataNotifier? notifier) =>
      _data.bindNotifier(notifier);

  void bindDataUrlFactory(String Function(String lane)? factory) =>
      _data.bindUrlFactory(factory);

  /// Mints a blob URL for `<img>` / `<video>`; only the bound server knows the
  /// origin and the port, so the factory is injected instead of constructed.
  String Function(String path)? _blobUrlFactory;

  void bindBlobUrlFactory(String Function(String path)? factory) {
    _blobUrlFactory = factory;
  }

  /// Mints the single-use WebSocket URL for a TCP connection's data channel.
  void bindTcpUrlFactory(String Function(String id)? factory) {
    _tcp.bindUrlFactory(factory);
  }

  void emit(String name, Object? data) {
    _eventSink?.call(name, data);
  }

  /// Last viewport snapshot sent to the page, to avoid duplicate events.
  Map<String, Object?>? _lastViewport;

  Completer<bool>? _pendingBack;

  /// Ask the page whether it handles the Android back button.
  ///
  /// The page gets 400 ms to call `app.consumeBack`; otherwise the shell goes
  /// back in WebView history, and only exits at the root.
  Future<bool> requestBack({required bool canGoBack}) async {
    if (_pendingBack != null) return true;
    final completer = Completer<bool>();
    _pendingBack = completer;
    emit('app.backPressed', {'canGoBack': canGoBack});
    try {
      return await completer.future.timeout(
        const Duration(milliseconds: 400),
        onTimeout: () => false,
      );
    } finally {
      if (identical(_pendingBack, completer)) _pendingBack = null;
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    emit('app.lifecycle', {'state': state.name});
  }

  @override
  void didChangeMetrics() {
    // Rotation, cutout and IME changes. The IME animates by dispatching metrics
    // on every frame, and re-sending an unchanged snapshot made the page rewrite
    // its CSS variables (and repaint the whole app) on each of those frames.
    final viewport = _viewport();
    if (_sameViewport(viewport)) return;
    _lastViewport = viewport;
    emit('app.viewport', viewport);
  }

  bool _sameViewport(Map<String, Object?> next) {
    final previous = _lastViewport;
    if (previous == null) return false;
    bool same(num a, num b) => (a - b).abs() < 0.1;
    bool sameSize(Map<String, Object?> a, Map<String, Object?> b) =>
        same(a['width'] as num, b['width'] as num) &&
        same(a['height'] as num, b['height'] as num);
    if (!sameSize(
      previous['layout'] as Map<String, Object?>,
      next['layout'] as Map<String, Object?>,
    )) {
      return false;
    }
    if (!sameSize(
      previous['visual'] as Map<String, Object?>,
      next['visual'] as Map<String, Object?>,
    )) {
      return false;
    }
    final previousInsets = previous['insets'] as Map<String, double>;
    final nextInsets = next['insets'] as Map<String, double>;
    for (final entry in nextInsets.entries) {
      if (!same(previousInsets[entry.key] ?? 0, entry.value)) return false;
    }
    final previousIme = previous['ime'] as Map<String, Object?>;
    final nextIme = next['ime'] as Map<String, Object?>;
    return same(previousIme['height'] as num, nextIme['height'] as num);
  }

  /// Viewport snapshot in logical pixels.
  ///
  /// The four parts stay separate so the page decides what to do with them:
  /// `layout` is the window, `visual` is what is actually visible (its height
  /// excludes the keyboard), `insets` are the system bars and cutout, and `ime`
  /// is the keyboard. Nothing is folded into a value that mixes two concepts.
  Map<String, Object?> _viewport() {
    final view = WidgetsBinding.instance.platformDispatcher.views.first;
    final ratio = view.devicePixelRatio == 0 ? 1.0 : view.devicePixelRatio;
    double logical(num value) => (value / ratio * 10).round() / 10;
    final width = logical(view.physicalSize.width);
    final height = logical(view.physicalSize.height);
    final ime = logical(view.viewInsets.bottom);
    // Round the difference of the raw values, not the difference of the rounded
    // ones: 914.3 - 310.1 carries float noise into a CSS variable.
    final visibleHeight = logical(view.physicalSize.height - view.viewInsets.bottom);
    return <String, Object?>{
      'layout': <String, Object?>{'width': width, 'height': height},
      'visual': <String, Object?>{
        'width': width,
        'height': visibleHeight < 0 ? 0.0 : visibleHeight,
        // The window never pans (adjustNothing), so the visible area always
        // starts at the top; the field mirrors `visualViewport.offsetTop`.
        'top': 0.0,
      },
      'insets': _insets(),
      'ime': <String, Object?>{'height': ime, 'visible': ime > 0},
      'scale': ratio,
    };
  }

  /// Safe-area insets in logical pixels (cutout, status and navigation bars).
  ///
  /// The IME is deliberately not part of this: it is reported as
  /// `viewport.ime` instead, because a keyboard and a system bar are different
  /// things and the page has to treat them differently.
  Map<String, double> _insets() {
    final view = WidgetsBinding.instance.platformDispatcher.views.first;
    final ratio = view.devicePixelRatio == 0 ? 1.0 : view.devicePixelRatio;
    final padding = view.viewPadding;
    double logical(num value) => (value / ratio * 10).round() / 10;
    return <String, double>{
      'top': logical(padding.top),
      'right': logical(padding.right),
      'bottom': logical(padding.bottom),
      'left': logical(padding.left),
    };
  }

  Future<Object?> call(String method, Map<String, dynamic> params) async {
    if (method.startsWith('pip.')) {
      return await _pip.call(method, params);
    }
    if (method.startsWith('ble.')) {
      return await _bluetooth.call(method, params);
    }
    switch (method) {
      case 'data.connect':
        return _data.connectInfo(params);
      case 'channel.ready':
        return _data.ready(params);
      case 'channel.credit':
        return _data.credit(params);
      case 'channel.reset':
        return await _data.reset(params);
    }
    if (method.startsWith('process.')) {
      return await _processCall(method, params);
    }
    if (method.startsWith('native.')) {
      return await _nativeManager.call(method, params);
    }
    if (method.startsWith('permissions.')) {
      return await _permissions.call(method, params);
    }
    if (method.startsWith('notify.')) {
      return await _notifications.call(method, params);
    }
    switch (method) {
      case 'ping':
        return {'pong': true, 'time': DateTime.now().toUtc().toIso8601String()};
      case 'app.info':
        return {
          'id': manifest.id,
          'name': manifest.name,
          'version': manifest.version,
          'title': manifest.title,
          'platform': platformName,
          'apiVersion': mioApiVersion,
          'templateVersion': mioTemplateVersion,
          // Dev mode has no app archive, so anything that reads from it is off.
          'dev': asar == null,
          'startedAt': _startedAt.toIso8601String(),
          'uptimeMs': DateTime.now().toUtc().difference(_startedAt).inMilliseconds,
          'features': {
            'native': _nativeManager.available,
            'process': platformName == 'windows',
            'window': windowActions.supported,
            // The capability graph is authoritative when the app declared one:
            // `capabilities: {}` means the APK shipped without the permission,
            // so advertising `notify` would be a lie.
            'notify': platformName == 'android' && manifest.capabilityEnabled('notifications'),
            'media': platformName == 'android' || platformName == 'windows',
            'foreground': platformName == 'android' && manifest.foregroundService,
            'storage': platformName == 'android' && manifest.mediaReadEnabled,
            'tray': platformName == 'windows',
            'share': platformName == 'android' || platformName == 'windows',
            'tcp': true,
            'dataPlane': true,
            'pip': platformName == 'android',
            'bluetooth': platformName == 'android' || platformName == 'windows',
          },
          if (manifest.capabilities != null) 'capabilities': manifest.capabilities,
        };
      case 'app.consumeBack':
        _pendingBack?.complete(true);
        return null;
      case 'app.quit':
        await _quit();
        return null;
      case 'app.paths':
        return <String, Object?>{
          // Everything the app owns. `app` is the only writable sandbox.
          'data': dataDir.path,
          'app': _fsRoot.path,
          'native': p.join(dataDir.path, 'native'),
          'install': p.dirname(Platform.resolvedExecutable),
          'temp': Directory.systemTemp.path,
          // Well-known user folders. Null where the platform has no equivalent;
          // these are outside the sandbox, so fs.* still refuses them.
          ...await _userPaths(),
        };
      case 'window.fitToWorkArea':
        return await _fitToWorkArea(params);
      case 'platform.display':
        return await _display();
      case 'platform.viewport':
        return _viewport();
      case 'platform.insets':
        // Kept for pages built against 0.2.9; prefer platform.viewport.
        return _insets();
      case 'platform.systemBars':
        return await _systemBars();
      case 'platform.setSystemBars':
        return await _setSystemBars(params);
      case 'platform.keepAwake':
        if (!platformActions.supportsKeepAwake) {
          throw MioApiException('UNSUPPORTED', 'keepAwake is not available on $platformName');
        }
        await platformActions.keepAwake(_requiredBool(params, 'enabled'));
        return null;
      case 'platform.orientation':
        if (!platformActions.supportsOrientation) {
          throw MioApiException('UNSUPPORTED', 'orientation is not available on $platformName');
        }
        final mode = _requiredString(params, 'mode');
        if (!const {'auto', 'portrait', 'landscape'}.contains(mode)) {
          throw MioApiException('BAD_REQUEST', 'mode must be auto/portrait/landscape');
        }
        await platformActions.orientation(mode);
        return null;
      case 'platform.info':
        return {
          'os': Platform.operatingSystem,
          'osVersion': Platform.operatingSystemVersion,
          'locale': Platform.localeName,
          'processors': Platform.numberOfProcessors,
          'platform': platformName,
          'abi': _nativeManager.abiName,
        };
      case 'window.state':
        return await windowActions.getState();
      case 'window.setTitle':
        return await _windowCall(
          () => windowActions.setTitle(_requiredString(params, 'title')),
        );
      case 'window.minimize':
        return await _windowCall(windowActions.minimize);
      case 'window.maximize':
        return await _windowCall(windowActions.maximize);
      case 'window.restore':
        return await _windowCall(windowActions.restore);
      case 'window.close':
        return await _windowCall(windowActions.close);
      case 'window.center':
        return await _windowCall(windowActions.center);
      case 'window.setFullScreen':
        return await _windowCall(
          () => windowActions.setFullScreen(params['fullScreen'] == true),
        );
      case 'window.setVisible':
        return await _windowCall(
          () => windowActions.setVisible(params['visible'] != false),
        );
      case 'window.setMenuBarVisible':
        return await _windowCall(
          () => windowActions.setMenuBarVisible(params['visible'] != false),
        );
      case 'window.setHasShadow':
        return await _windowCall(
          () => windowActions.setHasShadow(params['hasShadow'] != false),
        );
      case 'window.focus':
        return await _windowCall(() => windowActions.focus());
      case 'window.blur':
        return await _windowCall(() => windowActions.blur());
      case 'window.setDecorations':
        return await _windowCall(
          () => windowActions.setDecorations(params['decorations'] != false),
        );
      case 'window.startDragging':
        return await _windowCall(() => windowActions.startDragging());
      case 'window.setResizable':
        return await _windowCall(
          () => windowActions.setResizable(params['resizable'] != false),
        );
      case 'window.setMinimumSize':
        return await _windowCall(
          () => windowActions.setMinimumSize(
            _requiredInt(params, 'width'),
            _requiredInt(params, 'height'),
          ),
        );
      case 'window.setAlwaysOnTop':
        return await _windowCall(
          () => windowActions.setAlwaysOnTop(params['alwaysOnTop'] == true),
        );
      case 'window.setSize':
        return await _windowCall(
          () => windowActions.setSize(
            _requiredInt(params, 'width'),
            _requiredInt(params, 'height'),
          ),
        );
      case 'window.moveTo':
        return await _windowCall(
          () => windowActions.moveTo(
            _requiredInt(params, 'x'),
            _requiredInt(params, 'y'),
          ),
        );
      case 'dialog.openFile':
        return await _openFile(params);
      case 'dialog.openDirectory':
        return await _openDirectory();
      case 'dialog.saveFile':
        return await _saveFile(params);
      case 'dialog.saveBytes':
        return await _saveBytes(params);
      case 'dialog.openFiles':
        return await _openFiles(params);

      case 'fs.readText':
        return await _readText(params);
      case 'fs.writeText':
        return await _writeText(params);
      case 'fs.appendText':
        return await _appendText(params);

      case 'fs.list':
        return await _list(params);
      case 'fs.stat':
        return await _stat(params);
      case 'fs.mkdir':
        return await _mkdir(params);
      case 'fs.remove':
        return await _remove(params);
      case 'fs.rename':
        return await _rename(params);
      case 'fs.copy':
        return await _copy(params);
      case 'fs.exists':
        return await _exists(params);
      case 'fs.openReadChannel':
        return await _openReadChannel(params);
      case 'fs.openWriteChannel':
        return await _openWriteChannel(params);

      case 'fs.url':
        // A URL the page can leave in the DOM: short-lived, bound to this path
        // and free of the bridge token.
        final factory = _blobUrlFactory;
        if (factory == null) {
          throw MioApiException(
            'UNSUPPORTED',
            'blob URLs are not available until the local server is bound',
          );
        }
        final blobPath = _resolvePath(_requiredString(params, 'path'));
        return <String, Object?>{'url': factory(blobPath)};

      case 'files.locations':
        return await _filesLocations();
      case 'files.list':
        return await _filesList(params);
      case 'files.readText':
        return await _filesReadText(params);
      case 'files.writeText':
        return await _filesWriteText(params);
      case 'files.remove':
        return await _filesRemove(params);
      case 'files.stat':
        return await _filesStat(params);
      case 'files.url':
        return _filesUrl(params);
      case 'files.attach':
        return _filesAttach(params);
      case 'files.requestDocuments':
        return await _filesRequestDocuments();
      case 'clipboard.readText':
        return (await Clipboard.getData(Clipboard.kTextPlain))?.text;
      case 'clipboard.writeText':
        await Clipboard.setData(
          ClipboardData(text: _requiredString(params, 'text')),
        );
        return null;
      case 'shell.openExternal':
        return await _openExternal(params);
      case 'shell.openPath':
        return await _openPath(params);
      case 'shell.reveal':
        return await _reveal(params);
      case 'app.log':
        return await _log(params);
      case final method when method.startsWith('http.'):
        return await _http.call(method, params);
      case final method when method.startsWith('tcp.'):
        return await _tcp.call(method, params);
      case final method
          when method.startsWith('notify.') ||
              method.startsWith('media.') ||
              method.startsWith('storage.') ||
              method.startsWith('foreground.'):
        return await _device.call(method, params);
      case final method
          when method.startsWith('tray.') || method.startsWith('share.'):
        return await _extras.call(method, params);
      default:
        throw MioApiException(
          'METHOD_NOT_FOUND',
          'Unknown Mio API method: $method',
        );
    }
  }

  Future<Object?> _processCall(
    String method,
    Map<String, dynamic> params,
  ) async {
    // Mio does not ship a process API on Android: there is no supported way to
    // exec a bundled binary there, so promising it would be a lie.
    if (platformName != 'windows') {
      throw MioApiException(
        'UNSUPPORTED',
        'process APIs are only available on Windows (running on $platformName)',
      );
    }
    return await _processManager.call(method, params);
  }

  /// Stop sidecars and detach from the app lifecycle. Called on shutdown.
  Future<void> shutdown() async {
    WidgetsBinding.instance.removeObserver(this);
    bindEventSink(null);
    bindBlobUrlFactory(null);
    bindTcpUrlFactory(null);
    await _tcp.dispose();
    await _http.dispose();
    await _pip.dispose();
    await _bluetooth.dispose();
    await _data.dispose();
    await _nativeManager.close();
    await _processManager.killAll();
    await _extras.dispose();
  }

  Future<Object?> _windowCall(Future<void> Function() action) async {
    if (!windowActions.supported) {
      throw MioApiException(
        'UNSUPPORTED',
        'window APIs are not supported on this platform',
      );
    }
    try {
      await action();
      return null;
    } on WindowActionException catch (error) {
      throw MioApiException('WINDOW_ERROR', error.message);
    }
  }

  Future<void> _quit() async {
    await _processManager.killAll();
    if (windowActions.supported) {
      await windowActions.close();
      return;
    }
    await SystemNavigator.pop();
  }

  Directory get _importsDir => Directory(p.join(_fsRoot.path, 'imports'));

  /// Copies a file returned by the platform picker into the app sandbox.
  Future<File> _copyPickedFile(PlatformFile file, Directory directory) async {
    await directory.create(recursive: true);
    final safeName = file.name.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
    final target = File(
      p.join(directory.path, '${DateTime.now().millisecondsSinceEpoch}-$safeName'),
    );
    final source = file.path;
    if (source != null && source.isNotEmpty) {
      await File(source).copy(target.path);
    } else {
      await target.writeAsBytes(await file.readAsBytes(), flush: true);
    }
    return target;
  }

  List<String>? _allowedExtensions(List<String>? extensions) {
    if (extensions == null || extensions.isEmpty) return null;
    return extensions.map((value) => value.replaceFirst('.', '')).toList();
  }

  MioApiException _dialogFailure(Object error) {
    if (error is PlatformException) {
      return MioApiException(
        'DIALOG_FAILED',
        error.message ?? 'The system dialog failed',
        {'code': error.code},
      );
    }
    return MioApiException('DIALOG_FAILED', '$error');
  }

  Future<Object?> _openFile(Map<String, dynamic> params) async {
    final extensions = _allowedExtensions(_optionalStringList(params, 'extensions'));
    try {
      final file = await FilePicker.pickFile(
        type: extensions == null ? FileType.any : FileType.custom,
        allowedExtensions: extensions,
      );
      if (file == null) return null;
      final target = await _copyPickedFile(file, _importsDir);
      _grantPath(target.path);
      return p.relative(target.path, from: _fsRoot.path).replaceAll('\\', '/');
    } on Object catch (error) {
      throw _dialogFailure(error);
    }
  }

  Future<Object?> _openFiles(Map<String, dynamic> params) async {
    final extensions = _allowedExtensions(_optionalStringList(params, 'extensions'));
    try {
      final files = await FilePicker.pickFiles(
        type: extensions == null ? FileType.any : FileType.custom,
        allowedExtensions: extensions,
      );
      final paths = <String>[];
      for (final file in files) {
        final target = await _copyPickedFile(file, _importsDir);
        _grantPath(target.path);
        paths.add(
          p.relative(target.path, from: _fsRoot.path).replaceAll('\\', '/'),
        );
      }
      return paths;
    } on Object catch (error) {
      throw _dialogFailure(error);
    }
  }

  /// Save dialog that hands back a path to write later.
  ///
  /// Desktop only: Android's Storage Access Framework never gives out a path,
  /// only a URI you must write through immediately. Pretending a path exists is
  /// what made this throw `UnimplementedError` on Android; `saveBytes` is the
  /// API there.
  Future<Object?> _saveFile(Map<String, dynamic> params) async {
    if (platformName == 'android') {
      throw MioApiException(
        'UNSUPPORTED',
        'dialog.saveFile needs a writable path, which Android does not give out; '
            'use dialog.saveBytes',
      );
    }
    final suggestedName = _optionalString(params, 'suggestedName');
    try {
      final location = await getSaveLocation(suggestedName: suggestedName);
      if (location == null) return null;
      _grantPath(location.path);
      return location.path;
    } on Object catch (error) {
      throw _dialogFailure(error);
    }
  }

  /// Largest payload `dialog.saveBytes` accepts over the bridge.
  ///
  /// The bytes travel as base64 inside one JSON-RPC message, so the limit is
  /// about memory and the 30 s call timeout, not about the picker. Bigger files
  /// belong in the sandbox (`fs.save`) and reach the user through `share.file`.
  static const int _maxSaveBytes = 32 * 1024 * 1024;

  /// Save dialog that writes the bytes itself.
  ///
  /// The Android-compatible shape: SAF (through `file_picker`) writes into the
  /// location the user picked. Resolves to true when saved, false when the user
  /// cancelled.
  Future<Object?> _saveBytes(Map<String, dynamic> params) async {
    final name = _optionalString(params, 'suggestedName') ?? 'mio-export';
    final encoded = params['data'];
    if (encoded is! String || encoded.isEmpty) {
      throw MioApiException('BAD_REQUEST', 'Missing base64 data');
    }
    final Uint8List bytes;
    try {
      bytes = base64Decode(encoded);
    } on FormatException {
      throw MioApiException('BAD_REQUEST', 'data is not valid base64');
    }
    if (bytes.length > _maxSaveBytes) {
      throw MioApiException(
        'BAD_REQUEST',
        'dialog.saveBytes accepts at most 32 MB; use fs.save + share.file for larger files',
        {'bytes': bytes.length},
      );
    }
    final mimeType = _optionalString(params, 'mimeType') ?? mimeForPath(name);
    try {
      final saved = await FilePicker.saveFile(
        fileName: name,
        bytes: bytes,
        mimeType: mimeType,
      );
      if (saved == null) return false;
      // A file:// result is a real path the app can keep using; a content://
      // result is only good for the write that just happened.
      if (saved.scheme == 'file') _grantPath(saved.toFilePath());
      return true;
    } on Object catch (error) {
      throw _dialogFailure(error);
    }
  }

  /// Directory picker.
  ///
  /// Desktop only: Android answers with a `content://` tree URI that no `fs.*`
  /// method can consume, so returning it would be a trap.
  Future<Object?> _openDirectory() async {
    if (platformName == 'android') {
      throw MioApiException(
        'UNSUPPORTED',
        'directory picking is not available on Android; pick files with dialog.openFile',
      );
    }
    try {
      final path = await getDirectoryPath();
      if (path != null) _grantPath(path);
      return path;
    } on Object catch (error) {
      throw _dialogFailure(error);
    }
  }

  /// Copies a file or directory inside the sandbox.
  ///
  /// Files stream through a temporary sibling so an interrupted copy cannot be
  /// mistaken for a complete one; directories are copied recursively.
  Future<Object?> _copy(Map<String, dynamic> params) async {
    final from = _resolvePath(_requiredString(params, 'from'));
    final to = _resolvePath(_requiredString(params, 'to'));
    if (p.isWithin(from, to)) {
      throw MioApiException('BAD_REQUEST', 'Cannot copy a directory into itself');
    }
    final type = await FileSystemEntity.type(from);
    if (type == FileSystemEntityType.notFound) {
      throw MioApiException('FS_NOT_FOUND', 'Source not found', {'path': from});
    }
    final target = File(to);
    try {
      if (type == FileSystemEntityType.directory) {
        await _copyDirectory(Directory(from), target);
        return null;
      }
      await target.parent.create(recursive: true);
      final temporary = partFileFor(target);
      try {
        await File(from).openRead().pipe(temporary.openWrite());
        if (await target.exists()) await target.delete();
        await temporary.rename(target.path);
      } catch (_) {
        if (await temporary.exists()) await temporary.delete();
        rethrow;
      }
      return null;
    } on FileSystemException catch (error) {
      throw MioApiException('FS_ERROR', error.message, {'path': error.path});
    }
  }

  Future<void> _copyDirectory(Directory source, File target) async {
    // `to` names the destination directory itself, not its parent.
    await target.parent.create(recursive: true);
    await Directory(target.path).create(recursive: true);
    await for (final entity in source.list(followLinks: false)) {
      final destination = p.join(target.path, p.basename(entity.path));
      if (entity is Directory) {
        await _copyDirectory(entity, File(destination));
      } else if (entity is File) {
        await entity.copy(destination);
      }
    }
  }
  /// Absolute paths the user picked through a dialog during this launch.
  ///
  /// A file picker is the permission: `fs.*` accepts an absolute path only
  /// after `dialog.openFile` / `saveFile` / `openDirectory` returned it (or a
  /// path inside a granted directory). Grants last until the app exits.
  final Set<String> _grantedPaths = <String>{};

  void _grantPath(String path) {
    _grantedPaths.add(_canonicalKey(path));
  }

  String _canonicalKey(String path) {
    var value = p.normalize(p.absolute(path));
    try {
      value = File(value).resolveSymbolicLinksSync();
    } on FileSystemException {
      // The file may not exist yet (save dialogs): canonicalise the parent.
      try {
        final parent = Directory(p.dirname(value)).resolveSymbolicLinksSync();
        value = p.join(parent, p.basename(value));
      } on FileSystemException {
        // Keep the lexical path; the user still picked it.
      }
    }
    return Platform.isWindows ? value.toLowerCase() : value;
  }

  bool _isGranted(String path) {
    final key = _canonicalKey(path);
    for (final granted in _grantedPaths) {
      if (key == granted || p.isWithin(granted, key)) return true;
    }
    return false;
  }

  String _resolvePath(String value) {
    final normalized = p.normalize(value.replaceAll('\\', '/'));
    if (p.isAbsolute(normalized)) {
      if (_isGranted(normalized)) return normalized;
      throw MioApiException(
        'FS_FORBIDDEN',
        'Absolute paths need a grant: pick the file with dialog.* first',
        {'path': value},
      );
    }
    final full = p.normalize(p.join(_fsRoot.path, normalized));
    if (full != _fsRoot.path && !p.isWithin(_fsRoot.path, full)) {
      throw MioApiException('FS_FORBIDDEN', 'Path escapes the app data directory');
    }
    return full;
  }

  /// Resolve a client-supplied path against the app data directory.
  ///
  /// Exposed for the HTTP blob endpoint so both transports share exactly the
  /// same path rules. Throws MioApiException on any escape attempt.
  String resolveDataPath(String value) => _resolvePath(value);

  Future<Object?> _readText(Map<String, dynamic> params) async {
    return await _readTextAt(_resolvePath(_requiredString(params, 'path')));
  }

  Future<String> _readTextAt(String path) async {
    try {
      return await File(path).readAsString();
    } on PathNotFoundException catch (error) {
      // Same condition, same code as fs.list / fs.open / fs.copy.
      throw MioApiException('FS_NOT_FOUND', 'File not found', {'path': error.path});
    } on FileSystemException catch (error) {
      throw MioApiException('FS_ERROR', error.message, {'path': error.path});
    }
  }

  Future<Object?> _writeText(Map<String, dynamic> params) async {
    await _writeTextAt(
      _resolvePath(_requiredString(params, 'path')),
      _requiredString(params, 'text', allowEmpty: true),
    );
    return null;
  }

  Future<void> _writeTextAt(String path, String text) async {
    try {
      await atomicWriteBytes(File(path), utf8.encode(text));
    } on FileSystemException catch (error) {
      throw MioApiException('FS_ERROR', error.message, {'path': error.path});
    }
  }



  /// Appends to a sandbox file, creating it (and its parents) when missing.
  ///
  /// Kept separate from `writeText` because append cannot go through the
  /// temp-file-and-rename path: a rewrite would defeat the point.
  Future<Object?> _appendText(Map<String, dynamic> params) async {
    final path = _resolvePath(_requiredString(params, 'path'));
    final text = _requiredString(params, 'text', allowEmpty: true);
    try {
      final file = File(path);
      await file.parent.create(recursive: true);
      await file.writeAsString(text, mode: FileMode.append, flush: true);
      return null;
    } on FileSystemException catch (error) {
      throw MioApiException('FS_ERROR', error.message, {'path': error.path});
    }
  }

  /// Opens a sandbox file as a byte channel. Random access is expressed by
  /// opening a range of a resource; the channel itself stays a plain ordered
  /// byte stream, the same primitive used by process pipes and HTTP bodies.
  Future<Object?> _openReadChannel(Map<String, dynamic> params) async {
    final path = _resolvePath(_requiredString(params, 'path'));
    final file = File(path);
    if (!await file.exists()) {
      throw MioApiException('FS_NOT_FOUND', 'File not found', {'path': path});
    }
    final int size;
    try {
      size = await file.length();
    } on FileSystemException catch (error) {
      throw MioApiException('FS_ERROR', error.message, {'path': error.path});
    }
    final offset = _optionalInt(params, 'offset') ?? 0;
    final length = _optionalInt(params, 'length');
    if (offset < 0 || offset > size) {
      throw MioApiException('BAD_REQUEST', 'offset is outside the file');
    }
    if (length != null && length < 0) {
      throw MioApiException('BAD_REQUEST', 'length must be non-negative');
    }
    final end = length != null && offset + length < size ? offset + length : size;
    final channel = _data.openOutbound(lane: 'bulk', kind: 'fs.read');
    unawaited(_pumpFileRead(file, channel, offset, end));
    return <String, Object?>{
      'channel': channel.id,
      'lane': 'bulk',
      'size': size,
      'end': end,
    };
  }

  Future<void> _pumpFileRead(
    File file,
    MioDataChannel channel,
    int offset,
    int end,
  ) async {
    try {
      if (offset < end) {
        await for (final chunk in file.openRead(offset, end)) {
          await channel.write(chunk);
        }
      }
      await channel.finish();
    } on Object {
      await channel.abort('file read failed');
    }
  }

  Future<Object?> _openWriteChannel(Map<String, dynamic> params) async {
    final path = _resolvePath(_requiredString(params, 'path'));
    final append = params['append'] == true;
    final target = File(path);
    if (!append && await FileSystemEntity.type(path) == FileSystemEntityType.directory) {
      throw MioApiException('FS_ERROR', 'Target is a directory', {'path': path});
    }
    final temporary = append ? target : partFileFor(target);
    final IOSink sink;
    try {
      await target.parent.create(recursive: true);
      sink = temporary.openWrite(mode: append ? FileMode.append : FileMode.write);
    } on FileSystemException catch (error) {
      throw MioApiException('FS_ERROR', error.message, {'path': error.path});
    }

    final channel = _data.openInbound(
      lane: 'bulk',
      kind: append ? 'fs.append' : 'fs.write',
      onData: (chunk) async {
        sink.add(chunk);
        // Flushing per chunk is the backpressure point: credit returns only
        // when the bytes have actually reached the file sink.
        await sink.flush();
      },
      onFinish: () async {
        await sink.flush();
        await sink.close();
        if (!append) {
          if (await target.exists()) await target.delete();
          await temporary.rename(target.path);
        }
      },
      onReset: () async {
        try {
          await sink.close();
        } on Object {
          // The writer may already be closed.
        }
        if (!append && await temporary.exists()) {
          await temporary.delete();
        }
      },
    );
    return <String, Object?>{'channel': channel.id, 'lane': 'bulk'};
  }

  /// Appends a timestamped line to `logs/mio.log` and rotates it at ~1 MB.
  ///
  /// On Android there is no console to read, so the file is the only useful
  /// sink. It lives inside the sandbox so the page can read it back with `fs`.
  /// Screen geometry for diagnostics and layout decisions.
  Future<Object?> _display() async {
    final binding = WidgetsBinding.instance;
    final view = binding.platformDispatcher.views.first;
    final ratio = view.devicePixelRatio;
    final logical = view.physicalSize / ratio;
    final workArea = await platformActions.workArea();
    return <String, Object?>{
      'scaleFactor': ratio,
      'bounds': <String, Object?>{
        'width': logical.width.round(),
        'height': logical.height.round(),
      },
      'insets': _insets(),
      'workArea': ?workArea,
      if (windowActions.supported)
        'window': await windowActions.getState(),
    };
  }

  /// Android system bars: colors and icon contrast.
  /// Shrinks the window into the usable desktop area with a margin.
  Future<Object?> _fitToWorkArea(Map<String, dynamic> params) async {
    if (!windowActions.supported) {
      throw MioApiException('UNSUPPORTED', 'Window control is not available here');
    }
    final area = await platformActions.workArea();
    if (area == null) {
      throw MioApiException('UNSUPPORTED', 'Work area is not available on $platformName');
    }
    final margin = (params['margin'] is num) ? (params['margin'] as num).toInt() : 24;
    final width = (area['width']! as int) - margin * 2;
    final height = (area['height']! as int) - margin * 2;
    if (width < 320 || height < 240) {
      throw MioApiException('WINDOW_ERROR', 'Work area is too small');
    }
    await windowActions.setSize(width, height);
    await windowActions.moveTo((area['x']! as int) + margin, (area['y']! as int) + margin);
    return <String, Object?>{'width': width, 'height': height};
  }

  /// Last known system bar state; also the dedupe key for native notifications.
  Map<String, Object?>? _systemBarsState;

  Future<Object?> _setSystemBars(Map<String, dynamic> params) async {
    if (platformName != 'android') {
      throw MioApiException('UNSUPPORTED', 'setSystemBars is Android only');
    }
    final statusBar = _barMode(params['statusBar'], 'statusBar');
    final navigationBar = _barMode(params['navigationBar'], 'navigationBar');
    try {
      final applied = await const MethodChannel('mio/runtime').invokeMapMethod<String, Object?>(
        'setSystemBars',
        {
          'statusBar': statusBar,
          'navigationBar': navigationBar,
          'statusBarColor': params['statusBarColor'],
          'navigationBarColor': params['navigationBarColor'],
          'statusBarIcons': params['statusBarIcons'],
          'navigationBarIcons': params['navigationBarIcons'],
        },
      );
      final status = params['statusBarColor'];
      if (status is String) {
        final parsed = _parseColor(status);
        if (parsed != null) mioSystemBarColor.value = parsed;
      }
      final state = _plainMap(applied);
      if (state != null) _systemBarsState = state;
      return state ?? <String, Object?>{'icons': false, 'colors': false};
    } on PlatformException catch (error) {
      throw MioApiException('SHELL_ERROR', error.message ?? 'setSystemBars failed');
    }
  }

  Future<Object?> _systemBars() async {
    if (platformName != 'android') {
      throw MioApiException('UNSUPPORTED', 'systemBars is Android only');
    }
    try {
      final state = _plainMap(
        await const MethodChannel('mio/runtime').invokeMapMethod<String, Object?>('systemBars'),
      );
      if (state == null) {
        throw MioApiException('SHELL_ERROR', 'The shell returned no system bar state');
      }
      _systemBarsState = state;
      return state;
    } on PlatformException catch (error) {
      throw MioApiException('SHELL_ERROR', error.message ?? 'systemBars failed');
    }
  }

  /// Native reports a visibility change, for example when the user swipes a
  /// hidden bar back in; forward it to the page unless nothing changed.
  void updateSystemBars(Object? data) {
    final next = _plainMap(data);
    if (next == null) return;
    final previous = _systemBarsState;
    if (previous != null && jsonEncode(previous) == jsonEncode(next)) return;
    _systemBarsState = next;
    emit('app.systemBars', next);
  }

  String? _barMode(Object? value, String field) {
    if (value == null) return null;
    if (value is! String || !const {'visible', 'hidden', 'immersive'}.contains(value)) {
      throw MioApiException('BAD_REQUEST', '$field must be visible, hidden or immersive');
    }
    return value;
  }

  static Map<String, Object?>? _plainMap(Object? value) {
    final plain = _plainJson(value);
    return plain is Map<String, Object?> ? plain : null;
  }

  static Object? _plainJson(Object? value) {
    if (value is Map) {
      return <String, Object?>{
        for (final entry in value.entries) '${entry.key}': _plainJson(entry.value),
      };
    }
    if (value is List) {
      return <Object?>[for (final item in value) _plainJson(item)];
    }
    return value;
  }

  Color? _parseColor(String value) {
    final hex = value.replaceFirst('#', '');
    if (hex.length != 6 && hex.length != 8) return null;
    final parsed = int.tryParse(hex, radix: 16);
    if (parsed == null) return null;
    return Color(hex.length == 6 ? 0xff000000 | parsed : parsed);
  }

  Future<Object?> _log(Map<String, dynamic> params) async {
    final level = (_optionalString(params, 'level') ?? 'info').toLowerCase();
    if (!const {'debug', 'info', 'warn', 'error'}.contains(level)) {
      throw MioApiException('BAD_REQUEST', 'level must be debug/info/warn/error');
    }
    final message = _requiredString(params, 'message', allowEmpty: true);
    final stamp = DateTime.now().toUtc().toIso8601String();
    final line = '$stamp $level ${message.replaceAll('\n', r'\n')}\n';
    final file = File(p.join(_fsRoot.path, 'logs', 'mio.log'));
    try {
      await file.parent.create(recursive: true);
      await file.writeAsString(line, mode: FileMode.append, flush: true);
      if (await file.length() > 1000000) {
        final backup = File('${file.path}.1');
        if (await backup.exists()) await backup.delete();
        await file.rename(backup.path);
      }
    } on FileSystemException catch (error) {
      throw MioApiException('FS_ERROR', error.message, {'path': error.path});
    }
    return {'path': 'logs/mio.log'};
  }



  Future<Object?> _list(Map<String, dynamic> params) async {
    return _listDirectory(
      _resolvePath(_optionalString(params, 'path') ?? '.'),
      _fsRoot.path,
      'sandbox',
    );
  }

  Future<List<Map<String, Object?>>> _listDirectory(
    String absolute,
    String root,
    String location,
  ) async {
    final dir = Directory(absolute);
    if (!await dir.exists()) {
      throw MioApiException('FS_NOT_FOUND', 'Directory not found', {
        'path': absolute,
        'location': location,
      });
    }
    final entries = <Map<String, Object?>>[];
    await for (final entity in dir.list(followLinks: false)) {
      final stat = await entity.stat();
      entries.add({
        'name': p.basename(entity.path),
        'path': p.relative(entity.path, from: root).replaceAll('\\', '/'),
        'location': location,
        'type': _entityTypeName(stat.type),
        'size': stat.size,
        'modified': stat.modified.toUtc().toIso8601String(),
      });
    }
    entries.sort((a, b) => (a['name'] as String).compareTo(b['name'] as String));
    return entries;
  }

  Future<Object?> _stat(Map<String, dynamic> params) async {
    return await _statAt(_resolvePath(_requiredString(params, 'path')));
  }

  Future<Map<String, Object?>?> _statAt(String path) async {
    final type = await FileSystemEntity.type(path, followLinks: false);
    if (type == FileSystemEntityType.notFound) return null;
    final stat = await FileStat.stat(path);
    return {
      'type': _entityTypeName(type),
      'size': stat.size,
      'modified': stat.modified.toUtc().toIso8601String(),
    };
  }

  Future<Object?> _mkdir(Map<String, dynamic> params) async {
    final path = _resolvePath(_requiredString(params, 'path'));
    try {
      await Directory(path).create(recursive: true);
      return null;
    } on FileSystemException catch (error) {
      throw MioApiException('FS_ERROR', error.message, {'path': error.path});
    }
  }

  Future<Object?> _remove(Map<String, dynamic> params) async {
    return await _removeAt(
      _resolvePath(_requiredString(params, 'path')),
      root: _fsRoot.path,
      recursive: params['recursive'] == true,
    );
  }

  Future<bool> _removeAt(
    String path, {
    required String root,
    required bool recursive,
  }) async {
    if (p.normalize(path).toLowerCase() == p.normalize(root).toLowerCase()) {
      throw MioApiException('FS_FORBIDDEN', 'Cannot remove the location root', {
        'path': path,
      });
    }
    final type = await FileSystemEntity.type(path, followLinks: false);
    if (type == FileSystemEntityType.notFound) return false;
    if (type == FileSystemEntityType.directory) {
      await Directory(path).delete(recursive: recursive);
    } else {
      await File(path).delete();
    }
    return true;
  }

  Future<Object?> _rename(Map<String, dynamic> params) async {
    final from = _resolvePath(_requiredString(params, 'from'));
    final to = _resolvePath(_requiredString(params, 'to'));
    try {
      await File(from).rename(to);
      return null;
    } on PathNotFoundException catch (error) {
      throw MioApiException('FS_NOT_FOUND', 'Source not found', {'path': error.path});
    } on FileSystemException catch (error) {
      throw MioApiException('FS_ERROR', error.message, {'path': error.path});
    }
  }

  Future<Object?> _exists(Map<String, dynamic> params) async {
    final path = _resolvePath(_requiredString(params, 'path'));
    return await FileSystemEntity.type(path, followLinks: false) !=
        FileSystemEntityType.notFound;
  }

  // ---------------------------------------------------------------- locations

  /// Every place this app can read or write, sandbox first.
  ///
  /// `documents` only appears once the user granted a folder (SAF), so the list
  /// is refreshed first.
  Future<List<Map<String, Object?>>> _filesLocations() async {
    await _registerDocuments();
    return _locations.all.map((location) => location.toJson()).toList();
  }

  Future<void> _registerDocuments() async {
    final saf = _saf;
    if (saf == null || _locations.byName('documents') != null) return;
    String? uri;
    try {
      uri = await saf.treeUri();
    } on MioApiException {
      // No SAF backend (older shell or a test host): the location is simply
      // absent, exactly like a user who has not granted a folder yet.
      return;
    }
    if (uri == null) return;
    _locations.addCollection('documents', uri);
  }

  Future<Object?> _filesRequestDocuments() async {
    final saf = _saf;
    if (saf == null) {
      throw MioApiException(
        'UNSUPPORTED',
        'Folder access is only available on Android',
      );
    }
    final info = await saf.request();
    if (info == null) return null;
    final name = info['name'] as String? ?? 'documents';
    final uri = info['uri'] as String? ?? '';
    _locations.addCollection(name, uri);
    return info;
  }

  MioLocation _requireLocation(Map<String, dynamic> params) {
    final name = _optionalString(params, 'location') ?? 'sandbox';
    final location = _locations.byName(name);
    if (location == null) {
      throw MioApiException('NOT_FOUND', 'Unknown location: $name', {
        'location': name,
      });
    }
    return location;
  }

  /// Resolves a path inside a location; the HTTP blob endpoint uses it too.
  String resolveLocationPath(String location, String path) =>
      _locations.pathFor(location, path);

  MediaStoreClient _collectionStore(MioLocation location) {
    if (location.name == 'documents') {
      final saf = _saf;
      if (saf == null) {
        throw MioApiException(
          'UNSUPPORTED',
          'The documents location needs SAF',
        );
      }
      return saf;
    }
    final store = _mediaStore;
    if (store == null) {
      throw MioApiException(
        'UNSUPPORTED',
        'The ${location.name} collection is not available on this platform',
      );
    }
    return store;
  }

  String _tempPath(String kind) {
    final stamp = DateTime.now().microsecondsSinceEpoch;
    return p.join(dataDir.path, 'tmp', '$kind-$stamp.part');
  }

  Future<void> _deleteQuietly(String path) async {
    try {
      await File(path).delete();
    } on FileSystemException {
      // Already gone.
    }
  }

  String _mediaModified(MediaEntry row) {
    final millis = row.modified;
    if (millis == null) return '';
    return DateTime.fromMillisecondsSinceEpoch(millis, isUtc: true).toIso8601String();
  }

  Future<Object?> _filesList(Map<String, dynamic> params) async {
    final location = _requireLocation(params);
    final subpath = _optionalString(params, 'path') ?? '';
    if (location.kind == 'collection') {
      final rows = await _collectionStore(location).list(location.name, subpath);
      return rows
          .map((row) => <String, Object?>{
                'name': row.name,
                'path': row.name,
                'location': location.name,
                'type': 'file',
                'size': row.size,
                'modified': _mediaModified(row),
                'uri': row.uri,
                if (row.mimeType != null) 'mimeType': row.mimeType,
              })
          .toList();
    }
    if (location.root == null) {
      throw MioApiException(
        'UNSUPPORTED',
        'Listing the ${location.name} collection is not available yet',
      );
    }
    return _listDirectory(
      _locations.pathFor(location.name, subpath),
      location.root!,
      location.name,
    );
  }

  Future<Object?> _filesReadText(Map<String, dynamic> params) async {
    final location = _requireLocation(params);
    final path = _requiredString(params, 'path');
    if (location.kind == 'collection') {
      final temp = await _collectionStore(location).export(location.name, path);
      try {
        return await _readTextAt(temp);
      } finally {
        await _deleteQuietly(temp);
      }
    }
    return await _readTextAt(_locations.pathFor(location.name, path));
  }

  Future<Object?> _filesWriteText(Map<String, dynamic> params) async {
    final location = _requireLocation(params);
    final path = _requiredString(params, 'path');
    final text = _requiredString(params, 'text', allowEmpty: true);
    if (location.kind == 'collection') {
      final temp = _tempPath('text');
      await Directory(p.dirname(temp)).create(recursive: true);
      await _writeTextAt(temp, text);
      try {
        await _collectionStore(location).insert(
          location.name,
          path,
          temp,
          mimeType: 'text/plain',
        );
      } finally {
        await _deleteQuietly(temp);
      }
      return null;
    }
    await _writeTextAt(_locations.pathFor(location.name, path), text);
    return null;
  }

  Future<Object?> _filesRemove(Map<String, dynamic> params) async {
    final location = _requireLocation(params);
    final path = _requiredString(params, 'path');
    if (location.kind == 'collection') {
      return await _collectionStore(location).remove(location.name, path);
    }
    if (location.root == null) {
      throw MioApiException(
        'UNSUPPORTED',
        'Removing from the ${location.name} collection is not available yet',
      );
    }
    return await _removeAt(
      _locations.pathFor(location.name, path),
      root: location.root!,
      recursive: params['recursive'] == true,
    );
  }

  Future<Object?> _filesStat(Map<String, dynamic> params) async {
    final location = _requireLocation(params);
    final path = _requiredString(params, 'path');
    if (location.kind == 'collection') {
      final row = await _collectionStore(location).stat(location.name, path);
      if (row == null) return null;
      return <String, Object?>{
        'type': 'file',
        'size': row.size,
        'modified': _mediaModified(row),
      };
    }
    return await _statAt(_locations.pathFor(location.name, path));
  }

  Future<Object?> _filesUrl(Map<String, dynamic> params) async {
    final factory = _blobUrlFactory;
    if (factory == null) {
      throw MioApiException(
        'UNSUPPORTED',
        'blob URLs are not available until the local server is bound',
      );
    }
    final location = _requireLocation(params);
    final path = _requiredString(params, 'path');
    if (location.kind == 'collection') {
      final temp = await _collectionStore(location).export(location.name, path);
      return <String, Object?>{'url': factory(temp)};
    }
    final absolute = _locations.pathFor(location.name, path);
    return <String, Object?>{'url': factory(absolute)};
  }

  Object? _filesAttach(Map<String, dynamic> params) {
    return _locations.attach(_requiredString(params, 'path')).toJson();
  }

  /// Resolves a blob path for a location.
  ///
  /// Directory locations resolve to the real file. Collections have no path, so
  /// a read exports the row into a temporary file and a write stages the upload
  /// there; [commitBlobWrite] moves the staged file into the collection.
  Future<String> blobPath(
    String location,
    String path, {
    required bool forWrite,
  }) async {
    final entry = _locations.byName(location);
    if (entry == null) {
      throw MioApiException('NOT_FOUND', 'Unknown location: $location');
    }
    if (entry.kind != 'collection') {
      return _locations.pathFor(location, path);
    }
    final store = _collectionStore(entry);
    if (!forWrite) return await store.export(location, path);
    final temp = _tempPath('upload');
    await Directory(p.dirname(temp)).create(recursive: true);
    _pendingUploads[temp] = <String>[location, path];
    return temp;
  }

  /// Moves a staged upload into its collection, then drops the temporary file.
  Future<void> commitBlobWrite(String tempPath) async {
    final pending = _pendingUploads.remove(tempPath);
    if (pending == null) return;
    final entry = _locations.byName(pending[0]);
    try {
      if (entry != null && entry.kind == 'collection') {
        await _collectionStore(entry).insert(pending[0], pending[1], tempPath);
      }
    } finally {
      await _deleteQuietly(tempPath);
    }
  }

  /// Common user directories; `null` means the platform has no such folder.
  Future<Map<String, Object?>> _userPaths() async {
    if (platformName == 'windows') {
      final home = Platform.environment['USERPROFILE'];
      if (home == null || home.isEmpty) {
        return const <String, Object?>{};
      }
      String folder(String name) => p.join(home, name);
      return <String, Object?>{
        'home': home,
        'desktop': folder('Desktop'),
        'documents': folder('Documents'),
        'downloads': folder('Downloads'),
        'pictures': folder('Pictures'),
        'music': folder('Music'),
        'videos': folder('Videos'),
      };
    }
    if (platformName == 'android') {
      // Android has no user home; expose the app's own external directory.
      // `Platform.environment['EXTERNAL_STORAGE']` is not exported to every app
      // process, so ask the framework instead of guessing the path from /storage.
      try {
        final external = await getExternalStorageDirectory();
        if (external != null) {
          return <String, Object?>{'external': external.path};
        }
      } on Object {
        // A host without the plugin simply has no external directory.
      }
      return const <String, Object?>{};
    }
    return const <String, Object?>{};
  }

  String _entityTypeName(FileSystemEntityType type) {
    return type.toString().split('.').last;
  }

  Future<Object?> _openExternal(Map<String, dynamic> params) async {
    final raw = _requiredString(params, 'url');
    final uri = Uri.tryParse(raw);
    if (uri == null || !const {'http', 'https', 'mailto'}.contains(uri.scheme)) {
      throw MioApiException('BAD_REQUEST', 'Unsupported URL scheme');
    }
    final launched = await launchUrl(uri, mode: LaunchMode.externalApplication);
    if (!launched) {
      throw MioApiException('SHELL_ERROR', 'Could not open URL');
    }
    return null;
  }

  /// Opens a file from the app sandbox with the system default application.
  ///
  /// Windows only: Android would need a `content://` provider plus a chooser,
  /// which Mio does not ship, so pretending it works there would be a lie.
  /// Opens a file from the app sandbox with the system's default application.
  ///
  /// Android needs a `content://` URI and a grant, which the `open_filex`
  /// plugin provides — its FileProvider already covers the app's private
  /// `files/` directory. Windows hands the path to the shell.
  Future<Object?> _openPath(Map<String, dynamic> params) async {
    final path = _resolvePath(_requiredString(params, 'path'));
    final type = await FileSystemEntity.type(path);
    if (type == FileSystemEntityType.notFound) {
      throw MioApiException('FS_NOT_FOUND', 'File not found', {'path': path});
    }
    if (platformName == 'android') {
      try {
        final result = await OpenFilex.open(path);
        if (result.type != ResultType.done) {
          throw MioApiException(
            'SHELL_ERROR',
            result.message.isEmpty ? 'Could not open the file' : result.message,
            {'path': path},
          );
        }
      } on MioApiException {
        rethrow;
      } on Object catch (error) {
        throw MioApiException(
          'SHELL_ERROR',
          'Could not open the file: $error',
          {'path': path},
        );
      }
      return null;
    }
    if (platformName != 'windows') {
      throw MioApiException(
        'UNSUPPORTED',
        'shell.openPath is not available on $platformName',
      );
    }
    final launched = await launchUrl(
      Uri.file(path),
      mode: LaunchMode.externalApplication,
    );
    if (!launched) {
      throw MioApiException('SHELL_ERROR', 'Could not open path', {'path': path});
    }
    return null;
  }

  /// Shows a sandbox file or folder in the system file manager, with the item
  /// selected when possible.
  Future<Object?> _reveal(Map<String, dynamic> params) async {
    if (platformName != 'windows') {
      throw MioApiException(
        'UNSUPPORTED',
        'shell.reveal is only available on Windows (running on $platformName)',
      );
    }
    final path = _resolvePath(_requiredString(params, 'path'));
    final type = await FileSystemEntity.type(path);
    if (type == FileSystemEntityType.notFound) {
      throw MioApiException('FS_NOT_FOUND', 'Path not found', {'path': path});
    }
    try {
      if (type == FileSystemEntityType.directory) {
        await Process.start('explorer.exe', <String>[path], mode: ProcessStartMode.detached);
      } else {
        await Process.start(
          'explorer.exe',
          <String>['/select,', path],
          mode: ProcessStartMode.detached,
        );
      }
    } on ProcessException catch (error) {
      throw MioApiException('SHELL_ERROR', error.message);
    }
    return null;
  }

  String _requiredString(
    Map<String, dynamic> params,
    String key, {
    bool allowEmpty = false,
  }) {
    final value = params[key];
    if (value is! String || (!allowEmpty && value.isEmpty)) {
      throw MioApiException('BAD_REQUEST', 'Missing string parameter: $key');
    }
    return value;
  }

  String? _optionalString(Map<String, dynamic> params, String key) {
    final value = params[key];
    return value is String && value.isNotEmpty ? value : null;
  }

  bool _requiredBool(Map<String, dynamic> params, String key) {
    final value = params[key];
    if (value is bool) return value;
    throw MioApiException('BAD_REQUEST', 'Missing boolean parameter: $key');
  }

  int _requiredInt(Map<String, dynamic> params, String key) {
    final value = params[key];
    if (value is int) return value;
    if (value is num) return value.toInt();
    throw MioApiException('BAD_REQUEST', 'Missing integer parameter: $key');
  }

  int? _optionalInt(Map<String, dynamic> params, String key) {
    final value = params[key];
    if (value is int) return value;
    if (value is num) return value.toInt();
    return null;
  }

  List<String>? _optionalStringList(Map<String, dynamic> params, String key) {
    final value = params[key];
    if (value is! List) return null;
    return value.whereType<String>().toList(growable: false);
  }
}
