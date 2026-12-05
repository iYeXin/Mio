import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/api.dart';
import 'package:mio_shell/src/app_manifest.dart';
import 'package:mio_shell/src/server.dart';
import 'package:mio_shell/src/window_actions.dart';

typedef BlobReply = ({
  int status,
  List<int> body,
  String? contentType,
  String? contentRange,
  int? contentLength,
});

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory dataDir;
  late MioApi api;
  late MioServer server;
  HttpOverrides? savedOverrides;

  setUp(() async {
    // `flutter_test` installs a mock HttpClient that answers 400 to everything.
    savedOverrides = HttpOverrides.current;
    HttpOverrides.global = null;

    dataDir = await Directory.systemTemp.createTemp('mio-blob-data');
    api = MioApi(
      manifest: AppManifest.fallback,
      dataDir: dataDir,
      platformName: 'windows',
      windowActions: const UnsupportedWindowActions(),
    );
    server = MioServer(
      manifest: AppManifest(
        id: 'test.mio.blob.${DateTime.now().microsecondsSinceEpoch}',
        name: 'Blob Test',
        version: '1.0.0',
        entry: 'index.html',
      ),
      api: api,
    );
    await server.start();

    final app = Directory('${dataDir.path}/app');
    await Directory('${app.path}/notes').create(recursive: true);
    await File('${app.path}/notes/hello.txt').writeAsString('hello blob');
    await File('${app.path}/image.png').writeAsBytes(
      Uint8List.fromList(<int>[0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]),
    );
  });

  tearDown(() async {
    await server.stop();
    await api.shutdown();
    try {
      await dataDir.delete(recursive: true);
    } on FileSystemException {
      // Ignore leftovers.
    }
    HttpOverrides.global = savedOverrides;
  });

  Future<BlobReply> send(
    String method,
    String path, {
    Map<String, String>? headers,
    List<int>? body,
  }) async {
    final client = HttpClient();
    try {
      final request = await client.openUrl(
        method,
        Uri.parse('http://127.0.0.1:${server.port}$path'),
      );
      request.followRedirects = false;
      headers?.forEach((name, value) => request.headers.set(name, value));
      if (body != null) request.add(body);
      final response = await request.close();
      final bytes = await response.fold<List<int>>(
        <int>[],
        (buffer, chunk) => buffer..addAll(chunk),
      );
      return (
        status: response.statusCode,
        body: bytes,
        contentType: response.headers.contentType?.toString(),
        contentRange: response.headers.value('content-range'),
        contentLength: response.headers.contentLength,
      );
    } finally {
      client.close(force: true);
    }
  }

  String tokenPath(String path) =>
      '/__mio__/blob?token=${server.token}&path=${Uri.encodeQueryComponent(path)}';

  group('token transport', () {
    test('serves the file with its real content type', () async {
      final reply = await send('GET', tokenPath('notes/hello.txt'));
      expect(reply.status, 200);
      expect(utf8.decode(reply.body), 'hello blob');
      expect(reply.contentType, startsWith('text/plain'));
      expect(reply.contentLength, 10);
    });

    test('answers a range with 206 and Content-Range', () async {
      final reply = await send(
        'GET',
        tokenPath('notes/hello.txt'),
        headers: <String, String>{'range': 'bytes=0-4'},
      );
      expect(reply.status, 206);
      expect(reply.contentRange, 'bytes 0-4/10');
      expect(utf8.decode(reply.body), 'hello');
    });

    test('answers HEAD without a body', () async {
      final reply = await send('HEAD', tokenPath('notes/hello.txt'));
      expect(reply.status, 200);
      expect(reply.contentLength, 10);
      expect(reply.body, isEmpty);
    });

    test('rejects a range that starts past the end with 416', () async {
      final reply = await send(
        'GET',
        tokenPath('notes/hello.txt'),
        headers: <String, String>{'range': 'bytes=100-200'},
      );
      expect(reply.status, 416);
      expect(reply.contentRange, 'bytes */10');
    });

    test('rejects a missing file with 404', () async {
      final reply = await send('GET', tokenPath('notes/missing.txt'));
      expect(reply.status, 404);
    });

    test('rejects a wrong token with 403', () async {
      final reply = await send('GET', '/__mio__/blob?token=nope&path=notes/hello.txt');
      expect(reply.status, 403);
    });

    test('rejects a path outside the sandbox with 403', () async {
      final reply = await send('GET', tokenPath('../../escape.txt'));
      expect(reply.status, 403);
    });
  });

  group('ticket transport', () {
    test('a ticket URL needs no token and stays bound to its file', () async {
      final url = Uri.parse(server.blobTicketUrl('${dataDir.path}/app/notes/hello.txt'));
      expect(url.queryParameters.containsKey('ticket'), isTrue);
      expect(url.query, isNot(contains(server.token)));

      final reply = await send('GET', '${url.path}?${url.query}');
      expect(reply.status, 200);
      expect(utf8.decode(reply.body), 'hello blob');

      // A leaked URL cannot be widened to another file.
      final widened = await send(
        'GET',
        '${url.path}?${url.query}&path=${Uri.encodeQueryComponent('image.png')}',
      );
      expect(widened.status, 200);
      expect(utf8.decode(widened.body), 'hello blob');
    });

    test('serves images with an image content type', () async {
      final url = Uri.parse(server.blobTicketUrl('${dataDir.path}/app/image.png'));
      final reply = await send('GET', '${url.path}?${url.query}');
      expect(reply.status, 200);
      expect(reply.contentType, startsWith('image/png'));
      expect(reply.body.length, 8);
    });

    test('rejects an unknown ticket with 403', () async {
      final reply = await send('GET', '/__mio__/blob?ticket=not-a-ticket');
      expect(reply.status, 403);
    });

    test('a ticket cannot rewrite its own file', () async {
      final url = Uri.parse(server.blobTicketUrl('${dataDir.path}/app/notes/hello.txt'));
      final reply = await send(
        'POST',
        '${url.path}?${url.query}',
        body: <int>[9, 9, 9],
      );
      expect(reply.status, 405);
      expect(await File('${dataDir.path}/app/notes/hello.txt').readAsString(), 'hello blob');
    });
  });

  group('fs.url', () {
    test('returns a ticket URL that serves the file', () async {
      final result = await api.call('fs.url', <String, dynamic>{'path': 'notes/hello.txt'});
      final url = (result! as Map<String, Object?>)['url']! as String;

      expect(url, contains('ticket='));
      expect(url, isNot(contains(server.token)));

      final parsed = Uri.parse(url);
      final reply = await send('GET', '${parsed.path}?${parsed.query}');
      expect(reply.status, 200);
      expect(utf8.decode(reply.body), 'hello blob');
    });

    test('rejects a path outside the sandbox', () async {
      await expectLater(
        api.call('fs.url', <String, dynamic>{'path': '../../escape.txt'}),
        throwsA(isA<MioApiException>().having((e) => e.code, 'code', 'FS_FORBIDDEN')),
      );
    });
  });

  group('writes', () {
    test('writes the request body and leaves no temporary file', () async {
      final reply = await send(
        'POST',
        tokenPath('notes/written.bin'),
        body: <int>[1, 2, 3, 4],
      );
      expect(reply.status, 204);

      final file = File('${dataDir.path}/app/notes/written.bin');
      expect(await file.readAsBytes(), <int>[1, 2, 3, 4]);
      await expectNoPartFiles('${dataDir.path}/app/notes');
    });

    test('concurrent writes to one path do not interleave', () async {
      final first = List<int>.filled(64 * 1024, 1);
      final second = List<int>.filled(64 * 1024, 2);

      final replies = await Future.wait(<Future<BlobReply>>[
        send('POST', tokenPath('notes/race.bin'), body: first),
        send('POST', tokenPath('notes/race.bin'), body: second),
      ]);
      expect(replies.every((reply) => reply.status == 204), isTrue);

      final content = await File('${dataDir.path}/app/notes/race.bin').readAsBytes();
      expect(content.length, first.length);
      final distinct = content.toSet();
      expect(distinct.length, 1, reason: 'a torn write mixes both payloads');
      expect(distinct.first, anyOf(1, 2));
      await expectNoPartFiles('${dataDir.path}/app/notes');
    });
  });
}

Future<void> expectNoPartFiles(String directory) async {
  final leftovers = await Directory(directory)
      .list()
      .where((entity) => entity.path.endsWith('.part'))
      .toList();
  expect(leftovers, isEmpty);
}
