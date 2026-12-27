import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/data_plane.dart';
import 'package:mio_shell/src/errors.dart';
import 'package:mio_shell/src/pip_controller.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const pipChannel = MethodChannel('puntito.simple_pip_mode');
  const exitChannel = MethodChannel('mio/pip');
  final calls = <MethodCall>[];
  late MioDataPlane plane;
  late MioPipController controller;
  late List<MapEntry<String, Map<String, Object?>>> events;

  void mockChannel(MethodChannel channel, Future<Object?> Function(MethodCall) handler) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
      calls.add(call);
      return await handler(call);
    });
  }

  Future<void> nativeCallback(String method, [Object? arguments]) async {
    await TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .handlePlatformMessage(
      pipChannel.name,
      const StandardMethodCodec().encodeMethodCall(MethodCall(method, arguments)),
      (ByteData? _) {},
    );
  }

  Future<void> waitFor(bool Function() condition) async {
    final deadline = DateTime.now().add(const Duration(seconds: 3));
    while (!condition()) {
      if (DateTime.now().isAfter(deadline)) fail('condition not met in time');
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
  }

  setUp(() {
    calls.clear();
    events = <MapEntry<String, Map<String, Object?>>>[];
    plane = MioDataPlane(creditDelay: const Duration(milliseconds: 1));
    controller = MioPipController(
      dataPlane: plane,
      emit: (name, data) =>
          events.add(MapEntry(name, data! as Map<String, Object?>)),
      platformName: 'android',
    );
    mockChannel(pipChannel, (call) async {
      switch (call.method) {
        case 'isPipAvailable':
          return true;
        case 'enterPipMode':
          return true;
        case 'setAutoPipMode':
          return true;
        case 'setPipLayout':
          return true;
        case 'setIsPlaying':
          return true;
      }
      return null;
    });
    mockChannel(exitChannel, (call) async => call.method == 'exit');
  });

  tearDown(() async {
    await controller.dispose();
    await plane.dispose();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(pipChannel, null);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(exitChannel, null);
  });

  test('starts a session, decodes RGBA frames and exits cleanly', () async {
    final started = await controller.call('pip.start', <String, dynamic>{
      'width': 32,
      'height': 24,
      'fps': 5,
      'aspectRatio': <int>[8, 6],
    }) as Map<String, Object?>;
    final channelId = started['channel']! as int;
    expect(started['lane'], 'bulk');
    expect(started['frameBytes'], 32 * 24 * 4);
    expect(started['format'], 'rgba8888');

    final enterCall = calls.singleWhere((call) => call.method == 'enterPipMode');
    final enterArgs = enterCall.arguments! as Map<Object?, Object?>;
    expect(enterArgs['aspectRatio'], <int>[4, 3]);
    expect(enterArgs['autoEnter'], false);

    await nativeCallback('onPipEntered');
    await waitFor(() => controller.active.value);
    expect(events.last.key, 'pip.state');
    expect(events.last.value['state'], 'entered');
    expect(events.last.value['width'], 32);

    plane.ready(<String, dynamic>{
      'id': channelId,
      'windowBytes': 32 * 24 * 4,
    });
    final frame = Uint8List(32 * 24 * 4);
    for (var index = 0; index < frame.length; index += 4) {
      frame[index] = 0xff;
      frame[index + 3] = 0xff;
    }
    plane.handleFrame('bulk', encodeMioDataFrame(1, channelId, frame));
    await waitFor(() => controller.image.value != null);
    expect(controller.image.value!.width, 32);
    expect(controller.image.value!.height, 24);

    await expectLater(
      controller.call('pip.start', <String, dynamic>{'width': 32, 'height': 24}),
      throwsA(
        isA<MioApiException>()
            .having((error) => error.code, 'code', 'PIP_ALREADY_ACTIVE'),
      ),
    );

    final stopped = await controller.call('pip.stop', <String, dynamic>{})
        as Map<String, Object?>;
    expect(stopped['active'], isFalse);
    expect(controller.active.value, isFalse);
    expect(controller.image.value, isNull);
    expect(events.last.value['state'], 'exited');
    expect(calls.any((call) => call.method == 'exit'), isTrue);
    expect(plane.channelCount, 0);
  });

  test('reports unsupported and rejects without opening a channel on non-Android', () async {
    final windows = MioPipController(
      dataPlane: plane,
      emit: (_, _) {},
      platformName: 'windows',
    );
    addTearDown(windows.dispose);
    expect(await windows.call('pip.supported', <String, dynamic>{}),
        <String, Object?>{'supported': false});
    await expectLater(
      windows.call('pip.start', <String, dynamic>{'width': 32, 'height': 24}),
      throwsA(
        isA<MioApiException>()
            .having((error) => error.code, 'code', 'PIP_UNSUPPORTED'),
      ),
    );
    expect(plane.channelCount, 0);
  });

  test('validates frame dimensions and fps before entering PiP', () async {
    for (final params in <Map<String, dynamic>>[
      <String, dynamic>{'width': 8, 'height': 24},
      <String, dynamic>{'width': 32, 'height': 24, 'fps': 0},
      <String, dynamic>{'width': 1920, 'height': 1081},
    ]) {
      await expectLater(
        controller.call('pip.start', params),
        throwsA(
          isA<MioApiException>()
              .having((error) => error.code, 'code', 'BAD_REQUEST'),
        ),
      );
    }
    expect(plane.channelCount, 0);
    expect(calls.where((call) => call.method == 'enterPipMode'), isEmpty);
  });

  test('the native exited callback releases the frame channel', () async {
    final started = await controller.call('pip.start', <String, dynamic>{
      'width': 16,
      'height': 16,
    }) as Map<String, Object?>;
    expect(started['channel'], isA<int>());
    await nativeCallback('onPipEntered');
    await waitFor(() => controller.active.value);
    await nativeCallback('onPipExited');
    await waitFor(() => !controller.active.value);
    expect(plane.channelCount, 0);
    expect(events.last.value['state'], 'exited');
  });

  test('controls are applied before entry and system actions are forwarded', () async {
    final started = await controller.call('pip.start', <String, dynamic>{
      'width': 32,
      'height': 18,
      'controls': 'media',
      'playing': true,
    }) as Map<String, Object?>;
    expect(started['controls'], 'media');
    expect(started['playing'], true);

    final layoutIndex = calls.indexWhere((call) => call.method == 'setPipLayout');
    final playingIndex = calls.indexWhere((call) => call.method == 'setIsPlaying');
    final enterIndex = calls.indexWhere((call) => call.method == 'enterPipMode');
    expect(layoutIndex, greaterThanOrEqualTo(0));
    expect(playingIndex, greaterThan(layoutIndex));
    expect(enterIndex, greaterThan(playingIndex));
    expect((calls[layoutIndex].arguments as Map)['layout'], 'media');
    expect((calls[playingIndex].arguments as Map)['isPlaying'], true);

    await nativeCallback('onPipAction', 'play');
    final action = events.last;
    expect(action.key, 'pip.action');
    expect(action.value['action'], 'play');
  });

  test('update changes controls, play state, aspect ratio and seamless resize', () async {
    await expectLater(
      controller.call('pip.update', <String, dynamic>{'controls': 'media'}),
      throwsA(
        isA<MioApiException>()
            .having((error) => error.code, 'code', 'PIP_FAILED'),
      ),
    );
    await controller.call('pip.start', <String, dynamic>{
      'width': 32,
      'height': 24,
    });
    calls.clear();
    final updated = await controller.call('pip.update', <String, dynamic>{
      'controls': 'mediaOnlyPause',
      'playing': true,
      'aspectRatio': <int>[16, 9],
      'seamlessResize': false,
    }) as Map<String, Object?>;
    expect(updated, <String, Object?>{
      'controls': 'mediaOnlyPause',
      'playing': true,
      'aspectRatio': <int>[16, 9],
      'seamlessResize': false,
    });
    expect(
      (calls.firstWhere((call) => call.method == 'setPipLayout').arguments as Map)['layout'],
      'mediaOnlyPause',
    );
    expect(
      (calls.lastWhere((call) => call.method == 'setIsPlaying').arguments as Map)['isPlaying'],
      true,
    );
    final params = calls.where((call) => call.method == 'setAutoPipMode').toList();
    expect(params, isNotEmpty);
    final lastParams = params.last.arguments as Map;
    expect(lastParams['aspectRatio'], <int>[16, 9]);
    expect(lastParams['seamlessResize'], false);
    expect(lastParams['autoEnter'], false);

    await expectLater(
      controller.call('pip.update', <String, dynamic>{'controls': 'bogus'}),
      throwsA(
        isA<MioApiException>()
            .having((error) => error.code, 'code', 'BAD_REQUEST'),
      ),
    );
    await expectLater(
      controller.call('pip.update', <String, dynamic>{
        'aspectRatio': <int>[0, 9],
      }),
      throwsA(
        isA<MioApiException>()
            .having((error) => error.code, 'code', 'BAD_REQUEST'),
      ),
    );
  });
}
