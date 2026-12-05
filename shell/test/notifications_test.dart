import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/app_manifest.dart';
import 'package:mio_shell/src/notifications.dart';
import 'package:mio_shell/src/errors.dart';

class FakeBackend implements NotificationBackend {
  bool enabled = true;
  bool? grant = true;
  int permissionRequests = 0;
  final List<String> calls = <String>[];
  final List<String> shown = <String>[];

  @override
  Future<void> ensureInitialized() async {
    calls.add('init');
  }

  @override
  Future<bool?> areEnabled() async => enabled;

  @override
  Future<bool?> requestPermission() async {
    permissionRequests += 1;
    calls.add('request-permission');
    return grant;
  }

  @override
  Future<void> show(
    int id,
    String title,
    String body, {
    bool progress = false,
    int max = 100,
    int value = 0,
  }) async {
    calls.add(progress ? 'show-progress:$id' : 'show:$id');
    shown.add(progress ? '$id|$title|$body|$value/$max' : '$id|$title|$body');
  }

  @override
  Future<void> cancel(int id) async {
    calls.add('cancel:$id');
  }
}

void main() {
  late FakeBackend backend;
  late List<MapEntry<String, Object?>> events;

  setUp(() {
    backend = FakeBackend();
    events = <MapEntry<String, Object?>>[];
  });

  MioNotifications notifications({
    String platform = 'android',
    Map<String, Object?>? capabilities,
  }) {
    return MioNotifications(
      platformName: platform,
      manifest: AppManifest(
        id: 'dev.mio.notify',
        name: 'Notify',
        version: '1.0.0',
        entry: 'index.html',
        capabilities: capabilities,
      ),
      emit: (name, data) => events.add(MapEntry(name, data)),
      backend: backend,
    );
  }

  test('send posts through the backend when notifications are allowed', () async {
    final result = await notifications().call('notify.send', {
      'title': 'Hi',
      'body': 'there',
      'id': 7,
    });

    expect(result, {'id': 7});
    expect(backend.shown, ['7|Hi|there']);
    expect(backend.permissionRequests, 0);
    expect(events, isEmpty);
  });

  test('send asks once and reports requested when it had to prompt', () async {
    backend.enabled = false;
    backend.grant = true;

    final result = await notifications().call('notify.send', {
      'title': 'Hi',
      'body': 'there',
      'id': 7,
    });

    expect(result, {'id': 7, 'requested': true});
    expect(backend.permissionRequests, 1);
    expect(backend.shown, ['7|Hi|there']);
    expect(events, isEmpty);
  });

  test('send reports the denial and does not post', () async {
    backend.enabled = false;
    backend.grant = false;

    final result = await notifications().call('notify.send', {'title': 'Hi', 'id': 9});

    expect(result, {'id': 9, 'requested': true});
    expect(backend.shown, isEmpty);
    expect(events, hasLength(1));
    expect(events.single.key, 'notify.denied');
    expect(events.single.value, {'id': 9});
  });

  test('send defaults are stable', () async {
    final result = await notifications().call('notify.send', {});

    expect(result, {'id': 4001});
    expect(backend.shown, ['4001|Mio|']);
  });

  test('progress uses the progress layout', () async {
    final result = await notifications().call('notify.progress', {
      'id': 12,
      'title': 'Downloading',
      'text': 'half',
      'progress': 50,
      'max': 100,
    });

    expect(result, {'id': 12});
    expect(backend.shown, ['12|Downloading|half|50/100']);
  });

  test('progress asks but does not report a denial', () async {
    backend.enabled = false;
    backend.grant = false;

    final result = await notifications().call('notify.progress', {'id': 12, 'progress': 10});

    expect(result, {'id': 12, 'requested': true});
    expect(backend.shown, isEmpty);
    expect(events, isEmpty);
  });

  test('cancel removes the notification', () async {
    final result = await notifications().call('notify.cancel', {'id': 5});

    expect(result, {'cancelled': true});
    expect(backend.calls, contains('cancel:5'));
  });

  test('notifications are Android only', () async {
    await expectLater(
      notifications(platform: 'windows').call('notify.send', {'title': 'x'}),
      throwsA(isA<MioApiException>().having((error) => error.code, 'code', 'UNSUPPORTED')),
    );
  });

  test('a build without the capability refuses instead of silently doing nothing', () async {
    await expectLater(
      notifications(capabilities: const <String, Object?>{}).call('notify.send', {'title': 'x'}),
      throwsA(isA<MioApiException>().having((error) => error.code, 'code', 'FORBIDDEN')),
    );
    expect(backend.shown, isEmpty);
  });

  test('the backend is initialized before the first call', () async {
    await notifications().call('notify.send', {'title': 'x'});
    expect(backend.calls.first, 'init');
  });

  test('unknown methods are rejected', () async {
    await expectLater(
      notifications().call('notify.explode', {}),
      throwsA(isA<MioApiException>().having((error) => error.code, 'code', 'METHOD_NOT_FOUND')),
    );
  });
}
