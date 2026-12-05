import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/api.dart';
import 'package:mio_shell/src/app_manifest.dart';
import 'package:mio_shell/src/asar.dart';
import 'package:mio_shell/src/server.dart';
import 'package:mio_shell/src/window_actions.dart';

/// Builds a minimal `@electron/asar` archive with the given top-level files.
///
/// The layout is the one [AsarArchive] reads: an 8-byte prefix holding the
/// header size, a header holding the JSON length plus the JSON tree, then the
/// file data the offsets point into.
Uint8List buildAsar(Map<String, String> files) {
  final tree = <String, Object?>{};
  final body = BytesBuilder();
  for (final entry in files.entries) {
    final bytes = utf8.encode(entry.value);
    tree[entry.key] = <String, Object?>{'size': bytes.length, 'offset': '${body.length}'};
    body.add(bytes);
  }

  final jsonBytes = utf8.encode(jsonEncode(<String, Object?>{'files': tree}));
  final padding = (4 - (jsonBytes.length % 4)) % 4;
  final headerSize = 8 + jsonBytes.length + padding;

  final header = Uint8List(headerSize);
  ByteData.sublistView(header).setUint32(4, jsonBytes.length, Endian.little);
  header.setRange(8, 8 + jsonBytes.length, jsonBytes);

  final prefix = Uint8List(8);
  ByteData.sublistView(prefix).setUint32(4, headerSize, Endian.little);

  return (BytesBuilder()
        ..add(prefix)
        ..add(header)
        ..add(body.toBytes()))
      .toBytes();
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory dataDir;
  late Directory archiveDir;
  late MioApi api;
  late MioServer server;
  HttpOverrides? savedOverrides;

  setUp(() async {
    // `flutter_test` installs a mock HttpClient globally that answers 400 to
    // every request. These tests talk to a real loopback server, so the mock has
    // to come off for the duration of each test.
    savedOverrides = HttpOverrides.current;
    HttpOverrides.global = null;

    dataDir = await Directory.systemTemp.createTemp('mio-server-data');
    archiveDir = await Directory.systemTemp.createTemp('mio-server-asar');

    final archive = File('${archiveDir.path}/app.asar');
    await archive.writeAsBytes(
      buildAsar(<String, String>{
        'index.html': '<!doctype html><html><head></head><body>hello</body></html>',
      }),
    );

    api = MioApi(
      manifest: AppManifest.fallback,
      dataDir: dataDir,
      platformName: 'windows',
      windowActions: const UnsupportedWindowActions(),
    );
    server = MioServer(
      // A distinct id per run keeps the derived origin port distinct too.
      manifest: AppManifest(
        id: 'test.mio.${DateTime.now().microsecondsSinceEpoch}',
        name: 'Server Test',
        version: '1.0.0',
        entry: 'index.html',
      ),
      api: api,
      asar: await AsarArchive.open(archive.path),
    );
    await server.start();
  });

  tearDown(() async {
    await server.stop();
    await api.shutdown();
    for (final directory in <Directory>[dataDir, archiveDir]) {
      try {
        await directory.delete(recursive: true);
      } on FileSystemException {
        // Ignore leftovers.
      }
    }
    HttpOverrides.global = savedOverrides;
  });

  Future<({int status, String body, List<String> setCookie})> fetch(
    String path, {
    Map<String, String>? headers,
    bool followRedirects = true,
  }) async {
    final client = HttpClient();
    try {
      final request = await client.getUrl(
        Uri.parse('http://127.0.0.1:${server.port}$path'),
      );
      request.followRedirects = followRedirects;
      headers?.forEach((name, value) => request.headers.set(name, value));
      final response = await request.close();
      return (
        status: response.statusCode,
        body: await utf8.decodeStream(response),
        setCookie: response.headers[HttpHeaders.setCookieHeader] ?? const <String>[],
      );
    } finally {
      client.close(force: true);
    }
  }

  // The origin port is derived from the application id, so another process on
  // the machine can guess it. Guessing the port must not be enough to obtain
  // the bridge token: only the handshake route hands it out.
  test('an unauthenticated request never receives the token', () async {
    final page = await fetch('/');
    expect(page.status, 200);
    expect(page.body, contains('__MIO_BOOT__'));
    expect(page.body, isNot(contains(server.token)));

    final health = await fetch('/__mio__/health');
    expect(health.status, 200);
    expect(health.body, isNot(contains(server.token)));
  });

  test('the handshake sets the cookie and redirects to the page', () async {
    final open = await fetch(
      '/__mio__/open?__mio_token=${server.token}',
      followRedirects: false,
    );

    expect(open.status, HttpStatus.found);
    final cookie = open.setCookie.join(';');
    expect(cookie, contains('__mio_token=${server.token}'));
    expect(cookie, contains('Path=/'));
    expect(cookie, contains('SameSite=Strict'));
    expect(open.body, isNot(contains(server.token)));
  });

  test('the handshake rejects a wrong or missing token', () async {
    final wrong = await fetch(
      '/__mio__/open?__mio_token=not-the-token',
      followRedirects: false,
    );
    expect(wrong.status, HttpStatus.forbidden);
    expect(wrong.body, isNot(contains(server.token)));

    final missing = await fetch('/__mio__/open', followRedirects: false);
    expect(missing.status, HttpStatus.forbidden);
  });

  // Backward compatibility: a page built against a shell from before the
  // handshake reads the token from `__MIO_BOOT__`. Because the shell loads the
  // handshake URL first, that request carries the cookie and may see it.
  test('a request that presents the token still receives it', () async {
    final page = await fetch(
      '/',
      headers: <String, String>{'cookie': '__mio_token=${server.token}'},
    );
    expect(page.status, 200);
    expect(page.body, contains(server.token));
  });

  test('the handshake URL carries the token exactly once', () async {
    final url = Uri.parse(server.openUrl);
    expect(url.path, '/__mio__/open');
    expect(url.queryParameters['__mio_token'], server.token);
  });
}
