import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/api.dart';
import 'package:mio_shell/src/app_manifest.dart';
import 'package:mio_shell/src/window_actions.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory dataDir;
  late MioApi api;

  setUp(() async {
    dataDir = await Directory.systemTemp.createTemp('mio-viewport');
    api = MioApi(
      manifest: AppManifest.fallback,
      dataDir: dataDir,
      platformName: 'android',
      windowActions: const UnsupportedWindowActions(),
    );
  });

  tearDown(() async {
    await api.shutdown();
    try {
      await dataDir.delete(recursive: true);
    } on FileSystemException {
      // Ignore leftovers.
    }
  });

  Map<String, Object?> asMap(Object? value) => value! as Map<String, Object?>;

  test('platform.viewport keeps layout, visual, insets and ime apart', () async {
    final viewport = asMap(await api.call('platform.viewport', <String, dynamic>{}));

    final layout = asMap(viewport['layout']);
    final visual = asMap(viewport['visual']);
    final insets = asMap(viewport['insets']);
    final ime = asMap(viewport['ime']);

    // The window has a size independent of the keyboard.
    expect(layout['width'], isA<double>());
    expect(layout['height'], isA<double>());
    // The visible area is the window minus the keyboard; the keyboard is closed
    // in tests, so the two agree here.
    expect(visual['width'], layout['width']);
    expect(visual['height'], layout['height']);
    expect(visual['top'], 0.0);
    expect(ime, <String, Object?>{'height': 0.0, 'visible': false});
    expect(insets.keys, containsAll(<String>['top', 'right', 'bottom', 'left']));
    expect(viewport['scale'], isA<double>());
  });

  test('the snapshot does not fold the keyboard into the window size', () async {
    final viewport = asMap(await api.call('platform.viewport', <String, dynamic>{}));

    // The old contract reported `height` already reduced by the IME, so a page
    // could not tell a small window from an open keyboard. Both numbers are
    // present now, and the visible one is derived.
    expect(viewport.containsKey('height'), isFalse);
    expect(viewport.containsKey('width'), isFalse);
  });
}

