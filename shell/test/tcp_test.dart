import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/api.dart';
import 'package:mio_shell/src/app_manifest.dart';
import 'package:mio_shell/src/server.dart';
import 'package:mio_shell/src/tcp_api.dart';
import 'package:mio_shell/src/window_actions.dart';

typedef _Harness = ({MioApi api, MioServer server});

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory dataDir;
  late _Harness harness;
  HttpOverrides? savedOverrides;
  int counter = 0;

  Future<_Harness> start({MioTcpApi? tcp}) async {
    final api = MioApi(
      manifest: AppManifest.fallback,
      dataDir: dataDir,
      platformName: 'windows',
      windowActions: const UnsupportedWindowActions(),
      tcp: tcp,
    );
    final server = MioServer(
      manifest: AppManifest(
        id: 'test.mio.tcp.${DateTime.now().microsecondsSinceEpoch}.${counter++}',
        name: 'TCP Test',
        version: '1.0.0',
        entry: 'index.html',
      ),
      api: api,
    );
    await server.start();
    return (api: api, server: server);
  }

  String origin() => 'http://127.0.0.1:${harness.server.port}';

  Future<WebSocket> open(Map<String, Object?> info, {String? originHeader}) async {
    return WebSocket.connect(
      info['url']! as String,
      headers: originHeader == null ? null : <String, Object>{'origin': originHeader},
    );
  }

  Future<String> waitAttached(String id) async {
    for (var i = 0; i < 100; i++) {
      final info = await harness.api.call('tcp.info', <String, dynamic>{'id': id});
      if ((info! as Map<String, Object?>)['attached'] == true) return id;
      await Future<void>.delayed(const Duration(milliseconds: 20));
    }
    throw StateError('channel never attached');
  }

  Future<void> waitFor(FutureOr<bool> Function() condition, {Duration timeout = const Duration(seconds: 5)}) async {
    final deadline = DateTime.now().add(timeout);
    while (!await condition()) {
      if (DateTime.now().isAfter(deadline)) throw StateError('condition not met in time');
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
  }

  Future<ServerSocket> echo() async {
    final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((socket) {
      socket.listen(socket.add, onError: (Object _) {}, onDone: socket.close);
    });
    return server;
  }

  setUp(() async {
    savedOverrides = HttpOverrides.current;
    HttpOverrides.global = null;
    dataDir = await Directory.systemTemp.createTemp('mio-tcp-data');
    harness = await start();
  });

  tearDown(() async {
    await harness.server.stop();
    await harness.api.shutdown();
    try {
      await dataDir.delete(recursive: true);
    } on FileSystemException {
      // Ignore leftovers.
    }
    HttpOverrides.global = savedOverrides;
  });

  test('relays bytes both ways over the data channel', () async {
    final server = await echo();
    addTearDown(server.close);

    final info = await harness.api.call('tcp.connect', <String, dynamic>{
      'host': '127.0.0.1',
      'port': server.port,
    }) as Map<String, Object?>;
    expect(info['attached'], isFalse);
    expect(info['url'], startsWith('ws://127.0.0.1:${harness.server.port}/__mio__/tcp?'));
    final id = info['id']! as String;

    final ws = await open(info, originHeader: origin());
    addTearDown(ws.close);
    await waitAttached(id);

    final received = BytesBuilder();
    final done = Completer<void>();
    ws.listen((data) {
      received.add(data as List<int>);
      if (received.length >= 3 && !done.isCompleted) done.complete();
    });
    ws.add(<int>[1, 2, 3]);
    await done.future;
    expect(received.toBytes(), <int>[1, 2, 3]);

    // Ack what was delivered, then the shell's in-flight counter drops.
    // Before the page acknowledges, the three bytes are in flight.
    final pending = await harness.api.call('tcp.info', <String, dynamic>{'id': id}) as Map<String, Object?>;
    expect(pending['inFlight'], 3);
    await harness.api.call('tcp.ack', <String, dynamic>{'id': id, 'bytes': 3});
    await waitFor(() async => ((await harness.api.call('tcp.info', <String, dynamic>{'id': id}) as Map<String, Object?>)['inFlight'] == 0));

    final listed = (await harness.api.call('tcp.list', <String, dynamic>{}) as List)
        .cast<Map<String, Object?>>();
    expect(listed, hasLength(1));
    expect(listed.single['id'], id);
    expect(listed.single['attached'], isTrue);
    final state = await harness.api.call('tcp.info', <String, dynamic>{'id': id}) as Map<String, Object?>;
    expect(state['bytesIn'], 3);
    expect(state['bytesOut'], 3);
  });

  test('close ends the channel with code 1000 and reason closed', () async {
    final server = await echo();
    addTearDown(server.close);
    final info = await harness.api.call('tcp.connect', <String, dynamic>{
      'host': '127.0.0.1',
      'port': server.port,
    }) as Map<String, Object?>;
    final id = info['id']! as String;
    final ws = await open(info, originHeader: origin());
    await waitAttached(id);

    final closed = Completer<void>();
    ws.listen((_) {}, onDone: closed.complete);
    await harness.api.call('tcp.close', <String, dynamic>{'id': id});
    await closed.future;
    expect(ws.closeCode, 1000);
    expect(ws.closeReason, 'closed');
    expect(await harness.api.call('tcp.list', <String, dynamic>{}), isEmpty);
  });

  test('a remote close is reported as remote closed', () async {
    final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(server.close);
    server.listen((socket) async {
      await socket.first;
      await socket.close();
      socket.destroy();
    });
    final info = await harness.api.call('tcp.connect', <String, dynamic>{
      'host': '127.0.0.1',
      'port': server.port,
    }) as Map<String, Object?>;
    final id = info['id']! as String;
    final ws = await open(info, originHeader: origin());
    await waitAttached(id);

    final closed = Completer<void>();
    ws.listen((_) {}, onDone: closed.complete);
    ws.add(<int>[7]);
    await closed.future;
    expect(ws.closeCode, 1000);
    expect(ws.closeReason, 'remote closed');
    await waitFor(() async => (await harness.api.call('tcp.list', <String, dynamic>{}) as List).isEmpty);
  });

  test('the data-channel ticket is single use and needs the app origin', () async {
    final server = await echo();
    addTearDown(server.close);
    final info = await harness.api.call('tcp.connect', <String, dynamic>{
      'host': '127.0.0.1',
      'port': server.port,
    }) as Map<String, Object?>;
    final id = info['id']! as String;

    // Wrong origin (or none) is refused before the ticket is consumed.
    await expectLater(open(info), throwsA(isA<WebSocketException>()));
    final ws = await open(info, originHeader: origin());
    addTearDown(ws.close);
    await waitAttached(id);

    // Replaying the same URL cannot open a second channel.
    await expectLater(open(info, originHeader: origin()), throwsA(isA<WebSocketException>()));
  });

  test('acknowledgements drive the downstream window', () async {
    // Push small chunks so the window check pauses TCP between them.
    final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(server.close);
    server.listen((socket) async {
      for (var i = 0; i < 16; i++) {
        socket.add(Uint8List(256));
        await Future<void>.delayed(const Duration(milliseconds: 5));
      }
    });
    final info = await harness.api.call('tcp.connect', <String, dynamic>{
      'host': '127.0.0.1',
      'port': server.port,
      'windowBytes': 1024,
    }) as Map<String, Object?>;
    final id = info['id']! as String;
    final ws = await open(info, originHeader: origin());
    addTearDown(ws.close);
    await waitAttached(id);

    var received = 0;
    ws.listen((data) {
      received += (data as List<int>).length;
    });

    // Without acks, the shell stops at the window boundary.
    await Future<void>.delayed(const Duration(milliseconds: 300));
    final withheld = received;
    expect(withheld, greaterThan(0));
    expect(withheld, lessThan(4096));

    // Acking everything received lets the rest through.
    var acked = 0;
    while (received < 4096) {
      final delta = received - acked;
      if (delta > 0) {
        acked = received;
        await harness.api.call('tcp.ack', <String, dynamic>{'id': id, 'bytes': delta});
      }
      await Future<void>.delayed(const Duration(milliseconds: 50));
    }
    expect(received, 4096);
  });

  test('pause stops reading and resume continues', () async {
    final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(server.close);
    server.listen((socket) async {
      for (var i = 0; i < 40; i++) {
        socket.add(Uint8List(256));
        await Future<void>.delayed(const Duration(milliseconds: 5));
      }
    });
    final info = await harness.api.call('tcp.connect', <String, dynamic>{
      'host': '127.0.0.1',
      'port': server.port,
    }) as Map<String, Object?>;
    final id = info['id']! as String;
    final ws = await open(info, originHeader: origin());
    addTearDown(ws.close);
    await waitAttached(id);

    var received = 0;
    ws.listen((data) {
      // Ack immediately so only the explicit pause can stop the flow.
      final chunk = data as List<int>;
      received += chunk.length;
      unawaited(harness.api.call('tcp.ack', <String, dynamic>{'id': id, 'bytes': chunk.length}));
    });

    await harness.api.call('tcp.pause', <String, dynamic>{'id': id});
    await Future<void>.delayed(const Duration(milliseconds: 100));
    final frozen = received;
    await Future<void>.delayed(const Duration(milliseconds: 200));
    expect(received, frozen, reason: 'no data while paused');

    await harness.api.call('tcp.resume', <String, dynamic>{'id': id});
    await waitFor(() => received >= 40 * 256, timeout: const Duration(seconds: 5));
  });

  test('finish half-closes and the page can still receive', () async {
    final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(server.close);
    server.listen((socket) {
      socket.listen((_) {}, onDone: () async {
        socket.add(utf8.encode('bye'));
        await socket.flush();
        await socket.close();
        socket.destroy();
      });
    });
    final info = await harness.api.call('tcp.connect', <String, dynamic>{
      'host': '127.0.0.1',
      'port': server.port,
    }) as Map<String, Object?>;
    final id = info['id']! as String;
    final ws = await open(info, originHeader: origin());
    addTearDown(ws.close);
    await waitAttached(id);

    final text = BytesBuilder();
    final closed = Completer<void>();
    ws.listen((data) => text.add(data as List<int>), onDone: closed.complete);
    final result = await harness.api.call('tcp.finish', <String, dynamic>{'id': id}) as Map<String, Object?>;
    expect(result['finished'], isTrue);
    await closed.future;
    expect(utf8.decode(text.toBytes()), 'bye');
    expect(ws.closeReason, 'remote closed');
  });

  test('writing after finish closes the channel with 1008', () async {
    final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(server.close);
    server.listen((socket) {
      socket.listen((_) {});
    });
    final info = await harness.api.call('tcp.connect', <String, dynamic>{
      'host': '127.0.0.1',
      'port': server.port,
    }) as Map<String, Object?>;
    final id = info['id']! as String;
    final ws = await open(info, originHeader: origin());
    addTearDown(ws.close);
    await waitAttached(id);

    final closed = Completer<void>();
    ws.listen((_) {}, onDone: closed.complete);
    await harness.api.call('tcp.finish', <String, dynamic>{'id': id});
    ws.add(<int>[1, 2, 3]);
    await closed.future;
    expect(ws.closeCode, 1008);
    expect(ws.closeReason, 'write after finish');
  });

  test('setOption reports and applies noDelay', () async {
    final server = await echo();
    addTearDown(server.close);
    final info = await harness.api.call('tcp.connect', <String, dynamic>{
      'host': '127.0.0.1',
      'port': server.port,
    }) as Map<String, Object?>;
    final id = info['id']! as String;
    expect(info['noDelay'], isTrue);

    final changed = await harness.api.call('tcp.setOption', <String, dynamic>{
      'id': id,
      'noDelay': false,
    }) as Map<String, Object?>;
    expect(changed['noDelay'], isFalse);
    final ws = await open(info, originHeader: origin());
    addTearDown(ws.close);
    await waitAttached(id);
    expect(ws.readyState, WebSocket.open);
  });

  test('connection errors are reported with symbolic codes', () async {
    final probe = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    final port = probe.port;
    await probe.close();

    await expectLater(
      harness.api.call('tcp.connect', <String, dynamic>{'host': '127.0.0.1', 'port': port}),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'TCP_CONNECT_FAILED')),
    );
    await expectLater(
      harness.api.call('tcp.connect', <String, dynamic>{'host': '127.0.0.1', 'port': 0}),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'BAD_REQUEST')),
    );
    await expectLater(
      harness.api.call('tcp.connect', <String, dynamic>{'port': 80}),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'BAD_REQUEST')),
    );
    await expectLater(
      harness.api.call('tcp.close', <String, dynamic>{'id': 'nope'}),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'TCP_NOT_FOUND')),
    );
  });

  test('maxConnections refuses extra connections', () async {
    final limited = await start(tcp: MioTcpApi(maxConnections: 1));
    addTearDown(() async {
      await limited.server.stop();
      await limited.api.shutdown();
    });
    final server = await echo();
    addTearDown(server.close);
    final first = await limited.api.call('tcp.connect', <String, dynamic>{
      'host': '127.0.0.1',
      'port': server.port,
    }) as Map<String, Object?>;
    final ws = await WebSocket.connect(
      first['url']! as String,
      headers: <String, Object>{'origin': 'http://127.0.0.1:${limited.server.port}'},
    );
    addTearDown(ws.close);
    await expectLater(
      limited.api.call('tcp.connect', <String, dynamic>{'host': '127.0.0.1', 'port': server.port}),
      throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'TCP_LIMIT')),
    );
  });

  test('a large upstream transfer is not lost to an in-flight flush', () async {
    // IOSink rejects add() while flush() is pending, so the shell must pause
    // the WebSocket before flushing; without that, chunks are dropped mid-flight.
    final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(server.close);
    const total = 512 * 1024;
    const chunk = 16 * 1024;
    var received = 0;
    final done = Completer<void>();
    server.listen((socket) {
      socket.listen((data) {
        received += data.length;
        if (received >= total && !done.isCompleted) done.complete();
      });
    });
    final info = await harness.api.call('tcp.connect', <String, dynamic>{
      'host': '127.0.0.1',
      'port': server.port,
    }) as Map<String, Object?>;
    final id = info['id']! as String;
    final ws = await open(info, originHeader: origin());
    addTearDown(ws.close);
    await waitAttached(id);

    for (var sent = 0; sent < total; sent += chunk) {
      ws.add(Uint8List(chunk));
    }
    await done.future.timeout(const Duration(seconds: 5));
    expect(received, total);
    final state = await harness.api.call('tcp.info', <String, dynamic>{'id': id}) as Map<String, Object?>;
    expect(state['bytesOut'], total);
  });

  test('a large downstream transfer completes as the page acknowledges', () async {
    final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(server.close);
    const total = 512 * 1024;
    const chunk = 32 * 1024;
    server.listen((socket) {
      socket.listen((_) {});
      var sent = 0;
      Timer.periodic(const Duration(milliseconds: 1), (timer) {
        if (sent >= total) {
          timer.cancel();
          return;
        }
        socket.add(Uint8List(chunk));
        sent += chunk;
      });
    });
    final info = await harness.api.call('tcp.connect', <String, dynamic>{
      'host': '127.0.0.1',
      'port': server.port,
      'windowBytes': 64 * 1024,
    }) as Map<String, Object?>;
    final id = info['id']! as String;
    final ws = await open(info, originHeader: origin());
    addTearDown(ws.close);
    await waitAttached(id);

    var received = 0;
    var acked = 0;
    final done = Completer<void>();
    ws.listen((data) {
      received += (data as List<int>).length;
      if (received >= total && !done.isCompleted) done.complete();
    });
    final acker = Timer.periodic(const Duration(milliseconds: 2), (_) {
      final delta = received - acked;
      if (delta > 0) {
        acked = received;
        unawaited(harness.api
            .call('tcp.ack', <String, dynamic>{'id': id, 'bytes': delta})
            .catchError((Object _) => null));
      }
    });
    addTearDown(acker.cancel);

    await done.future.timeout(const Duration(seconds: 5));
    expect(received, total);
    await waitFor(() => acked >= total);
    expect(acked, total);
  });
}
