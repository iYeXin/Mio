import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/api.dart';
import 'package:mio_shell/src/app_manifest.dart';
import 'package:mio_shell/src/data_plane.dart';
import 'package:mio_shell/src/window_actions.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late Directory dataDir;
  late MioApi api;
  HttpOverrides? savedOverrides;
  late List<MapEntry<String, Object?>> events;
  late List<List<int>> frames;
  late List<MapEntry<String, Map<String, Object?>>> notifications;

  setUp(() async {
    savedOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    dataDir = await Directory.systemTemp.createTemp('mio-http-data');
    events = <MapEntry<String, Object?>>[];
    frames = <List<int>>[];
    notifications = <MapEntry<String, Map<String, Object?>>>[];
    api = MioApi(
      manifest: AppManifest.fallback,
      dataDir: dataDir,
      platformName: 'windows',
      windowActions: const UnsupportedWindowActions(),
    );
    api.bindEventSink((name, data) => events.add(MapEntry(name, data)));
    api.bindDataNotifier(
      (method, params) => notifications.add(MapEntry(method, params)),
    );
    api.data.attachLane('bulk', (bytes) => frames.add(List<int>.from(bytes)));
  });

  tearDown(() async {
    await api.shutdown();
    try {
      await dataDir.delete(recursive: true);
    } on FileSystemException {
      // Ignore leftovers.
    }
    HttpOverrides.global = savedOverrides;
  });

  Future<Map<String, Object?>> waitForEvent(String name) async {
    final deadline = DateTime.now().add(const Duration(seconds: 5));
    while (DateTime.now().isBefore(deadline)) {
      for (final event in List<MapEntry<String, Object?>>.from(events)) {
        if (event.key == name) return event.value! as Map<String, Object?>;
      }
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    throw StateError('event $name did not arrive');
  }

  Future<Uint8List> readChannel(int id) async {
    final bytes = BytesBuilder(copy: false);
    var cursor = 0;
    var ended = false;
    final deadline = DateTime.now().add(const Duration(seconds: 5));
    while (!ended) {
      while (cursor < frames.length) {
        final frame = decodeMioDataFrame(frames[cursor++]);
        if (frame.channelId != id) continue;
        if (frame.isEnd) {
          ended = true;
          break;
        }
        bytes.add(frame.payload);
        await api.call('channel.credit', <String, dynamic>{
          'id': id,
          'bytes': frame.payload.length,
        });
      }
      if (!ended) {
        if (DateTime.now().isAfter(deadline)) throw StateError('channel $id did not end');
        await Future<void>.delayed(const Duration(milliseconds: 5));
      }
    }
    return bytes.takeBytes();
  }

  test('streams both http.serve bodies over a multiplexed binary lane', () async {
    final serve = await api.call('http.serve', <String, dynamic>{
      'host': '127.0.0.1',
      'port': 0,
      'maxBodyBytes': 512 * 1024,
    }) as Map<String, Object?>;
    final port = serve['port']! as int;
    final requestBytes = Uint8List.fromList(List<int>.generate(200 * 1024, (i) => i % 251));
    final responseBytes = Uint8List.fromList(List<int>.generate(150 * 1024, (i) => (i * 7) % 256));

    final client = HttpClient();
    try {
      final request = await client.postUrl(Uri.parse('http://127.0.0.1:$port/upload?x=1'));
      request.headers.contentType = ContentType.binary;
      request.add(requestBytes);
      final responseFuture = request.close();

      final event = await waitForEvent('http.request');
      expect(event['method'], 'POST');
      expect(event['path'], '/upload');
      expect(event.containsKey('bodyBase64'), isFalse);
      final bodyChannel = event['bodyChannel']! as int;
      final ready = await api.call('channel.ready', <String, dynamic>{
        'id': bodyChannel,
        'windowBytes': 64 * 1024,
      }) as Map<String, Object?>;
      expect(ready['credit'], 0, reason: 'the request body is a read-only page channel');
      expect(await readChannel(bodyChannel), requestBytes);

      final began = await api.call('http.beginResponse', <String, dynamic>{
        'id': event['id'],
        'status': 201,
        'headers': <String, String>{'x-mio-test': 'streamed'},
      }) as Map<String, Object?>;
      final responseChannel = began['channel']! as int;
      expect(began['lane'], 'bulk');
      await api.call('channel.ready', <String, dynamic>{
        'id': responseChannel,
        'windowBytes': 512 * 1024,
      });
      for (var offset = 0; offset < responseBytes.length; offset += 32 * 1024) {
        final end = offset + 32 * 1024 > responseBytes.length ? responseBytes.length : offset + 32 * 1024;
        api.data.handleFrame(
          'bulk',
          encodeMioDataFrame(1, responseChannel, responseBytes.sublist(offset, end)),
        );
      }
      api.data.handleFrame(
        'bulk',
        encodeMioDataFrame(2, responseChannel, const <int>[]),
      );

      final response = await responseFuture;
      expect(response.statusCode, 201);
      expect(response.headers.value('x-mio-test'), 'streamed');
      final received = await response.fold<List<int>>(
        <int>[],
        (all, chunk) => all..addAll(chunk),
      );
      expect(received, responseBytes);
    } finally {
      client.close(force: true);
    }
  });

  test('rejects an oversized request body before starting a response', () async {
    final serve = await api.call('http.serve', <String, dynamic>{
      'host': '127.0.0.1',
      'port': 0,
      'maxBodyBytes': 16,
    }) as Map<String, Object?>;
    final client = HttpClient();
    try {
      final request = await client.postUrl(
        Uri.parse('http://127.0.0.1:${serve['port']}/large'),
      );
      request.add(List<int>.filled(64, 1));
      final responseFuture = request.close();
      await waitForEvent('http.request');
      // The shell aborts the body channel and answers 413 without requiring the
      // page to begin a response.
      final response = await responseFuture;
      expect(response.statusCode, 413);
      await response.drain<void>();
    } finally {
      client.close(force: true);
    }
  });

  test('writes and reads sandbox text through the unified byte channels', () async {
    final text = 'mio-data-plane\n${List<String>.filled(40000, 'x').join()}';
    final bytes = utf8.encode(text);
    final began = await api.call('fs.openWriteChannel', <String, dynamic>{
      'path': 'notes/large.txt',
    }) as Map<String, Object?>;
    final channel = began['channel']! as int;
    final ready = await api.call('channel.ready', <String, dynamic>{
      'id': channel,
      'windowBytes': 64 * 1024,
    }) as Map<String, Object?>;
    expect(ready['credit'], 64 * 1024);
    api.data.handleFrame(
      'bulk',
      encodeMioDataFrame(1, channel, bytes.sublist(0, 20000)),
    );
    api.data.handleFrame(
      'bulk',
      encodeMioDataFrame(1, channel, bytes.sublist(20000)),
    );
    api.data.handleFrame(
      'bulk',
      encodeMioDataFrame(2, channel, const <int>[]),
    );
    final deadline = DateTime.now().add(const Duration(seconds: 5));
    while (!notifications.any((entry) =>
        entry.key == 'channel.done' && entry.value['id'] == channel)) {
      if (DateTime.now().isAfter(deadline)) fail('channel.done did not arrive');
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }

    final opened = await api.call('fs.openReadChannel', <String, dynamic>{
      'path': 'notes/large.txt',
    }) as Map<String, Object?>;
    final readChannelId = opened['channel']! as int;
    await api.call('channel.ready', <String, dynamic>{
      'id': readChannelId,
      'windowBytes': 64 * 1024,
    });
    expect(await readChannel(readChannelId), bytes);
  });
}
