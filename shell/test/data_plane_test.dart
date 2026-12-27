import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/data_plane.dart';

void main() {
  group('binary frames', () {
    test('round-trips DATA and END frames with a fixed header', () {
      final data = encodeMioDataFrame(1, 42, utf8.encode('hello'));
      expect(data.sublist(0, 4), <int>[0x4d, 0x49, 0x4f, 0x31]);
      expect(ByteData.sublistView(data).getUint8(4), mioDataVersion);
      expect(data.length, mioDataHeaderBytes + 5);
      final frame = decodeMioDataFrame(data);
      expect(frame.channelId, 42);
      expect(frame.isData, isTrue);
      expect(utf8.decode(frame.payload), 'hello');

      final end = decodeMioDataFrame(encodeMioDataFrame(2, 42, const <int>[]));
      expect(end.isEnd, isTrue);
      expect(end.payload, isEmpty);
    });

    test('rejects malformed frames instead of trusting the length', () {
      final valid = encodeMioDataFrame(1, 1, <int>[1, 2, 3]);
      expect(() => decodeMioDataFrame(valid.sublist(1)), throwsFormatException);
      final badVersion = Uint8List.fromList(valid)..[4] = 99;
      expect(() => decodeMioDataFrame(badVersion), throwsFormatException);
      final truncated = Uint8List.sublistView(valid, 0, valid.length - 1);
      expect(() => decodeMioDataFrame(truncated), throwsFormatException);
      final badEnd = Uint8List.fromList(valid)..[5] = 2;
      expect(() => decodeMioDataFrame(badEnd), throwsFormatException);
      expect(() => decodeMioDataFrame('text'), throwsFormatException);
    });
  });

  group('data plane', () {
    late MioDataPlane plane;
    late List<MapEntry<String, Map<String, Object?>>> notifications;
    late List<List<int>> frames;

    setUp(() {
      plane = MioDataPlane(creditDelay: const Duration(milliseconds: 1));
      notifications = <MapEntry<String, Map<String, Object?>>>[];
      frames = <List<int>>[];
      plane.bindNotifier(
        (method, params) => notifications.add(MapEntry(method, params)),
      );
      plane.attachLane('interactive', (bytes) => frames.add(List<int>.from(bytes)));
    });

    tearDown(() async {
      await plane.dispose();
    });

    List<int> payloadsFor(int channelId, {required bool data}) {
      final result = <int>[];
      for (final bytes in frames) {
        final frame = decodeMioDataFrame(bytes);
        if (frame.channelId == channelId && frame.isData == data) {
          result.addAll(frame.payload);
        }
      }
      return result;
    }

    test('holds an outbound writer until ready and then until credit', () async {
      final channel = plane.openOutbound(lane: 'interactive', kind: 'test');
      final writing = channel.write(List<int>.generate(12, (i) => i));
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(frames, isEmpty, reason: 'no window has been granted yet');

      final reply = plane.ready(<String, dynamic>{
        'id': channel.id,
        'windowBytes': 8,
      });
      expect(reply['credit'], 0);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(payloadsFor(channel.id, data: true), <int>[0, 1, 2, 3, 4, 5, 6, 7]);
      expect(channel.remoteWindow, 0);

      plane.credit(<String, dynamic>{'id': channel.id, 'bytes': 4});
      await writing;
      expect(payloadsFor(channel.id, data: true), List<int>.generate(12, (i) => i));
      expect(channel.remoteWindow, 0);

      await channel.finish();
      expect(payloadsFor(channel.id, data: false), isEmpty);
      expect(frames.any((bytes) => decodeMioDataFrame(bytes).isEnd), isTrue);
      expect(plane.channelCount, 0);
    });

    test('returns inbound credit only after the consumer finishes', () async {
      final got = <int>[];
      final started = Completer<void>();
      final release = Completer<void>();
      var finished = false;
      final channel = plane.openInbound(
        lane: 'interactive',
        kind: 'test',
        onData: (chunk) async {
          got.addAll(chunk);
          if (!started.isCompleted) {
            started.complete();
            await release.future;
          }
        },
        onFinish: () {
          finished = true;
        },
      );

      final ready = plane.ready(<String, dynamic>{
        'id': channel.id,
        'windowBytes': 4,
      });
      expect(ready['credit'], 4);
      plane.handleFrame(
        'interactive',
        encodeMioDataFrame(1, channel.id, <int>[1, 2, 3, 4]),
      );
      await started.future;
      expect(got, <int>[1, 2, 3, 4]);
      expect(
        notifications.where((entry) => entry.key == 'channel.credit'),
        isEmpty,
        reason: 'nothing may be credited while the consumer still holds the chunk',
      );

      release.complete();
      await Future<void>.delayed(const Duration(milliseconds: 20));
      final credit = notifications.lastWhere((entry) => entry.key == 'channel.credit');
      expect(credit.value['id'], channel.id);
      expect(credit.value['bytes'], 4);
      expect(channel.pendingCredit, 0);

      plane.handleFrame(
        'interactive',
        encodeMioDataFrame(2, channel.id, const <int>[]),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(finished, isTrue);
      expect(notifications.where((entry) => entry.key == 'channel.done'), hasLength(1));
      expect(plane.channelCount, 0);
    });

    test('resets a channel that overruns its receive window', () async {
      var received = 0;
      final channel = plane.openInbound(
        lane: 'interactive',
        kind: 'test',
        onData: (_) => received++,
      );
      plane.ready(<String, dynamic>{'id': channel.id, 'windowBytes': 2});
      plane.handleFrame(
        'interactive',
        encodeMioDataFrame(1, channel.id, <int>[1, 2, 3]),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(received, 0);
      expect(channel.isClosed, isTrue);
      expect(plane.channelCount, 0);
      expect(notifications.single.key, 'channel.reset');
      expect(notifications.single.value['id'], channel.id);
    });

    test('a peer reset rejects a writer waiting for credit', () async {
      final channel = plane.openOutbound(lane: 'interactive', kind: 'test');
      plane.ready(<String, dynamic>{'id': channel.id, 'windowBytes': 2});
      final writing = channel.write(<int>[1, 2, 3, 4]);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      await plane.reset(<String, dynamic>{'id': channel.id, 'reason': 'cancelled'});
      await expectLater(writing, throwsA(isA<StateError>()));
      expect(plane.channelCount, 0);
    });

    test('a local abort releases the consumer and notifies the peer', () async {
      var reset = false;
      final channel = plane.openInbound(
        lane: 'interactive',
        kind: 'test',
        onData: (_) {},
        onReset: () {
          reset = true;
        },
      );
      plane.ready(<String, dynamic>{'id': channel.id, 'windowBytes': 32});
      await channel.abort('user cancelled');
      expect(reset, isTrue);
      expect(plane.channelCount, 0);
      final resetNote = notifications.singleWhere((entry) => entry.key == 'channel.reset');
      expect(resetNote.value['reason'], 'user cancelled');
      expect(resetNote.value['id'], channel.id);
    });

    test('detaching a lane resets its channels', () async {
      final handle = plane.attachLane('bulk', (bytes) => frames.add(List<int>.from(bytes)));
      final channel = plane.openInbound(
        lane: 'bulk',
        kind: 'test',
        onData: (_) {},
      );
      plane.ready(<String, dynamic>{'id': channel.id, 'windowBytes': 8});
      handle.detach();
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(channel.isClosed, isTrue);
      expect(plane.channelCount, 0);
      expect(notifications.any((entry) => entry.key == 'channel.reset'), isTrue);
    });
  });
}
