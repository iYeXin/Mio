import 'dart:async';
import 'dart:io';
import 'dart:math';

final Random _random = Random.secure();

/// Writes still in flight, keyed by target path.
///
/// Two uploads to the same path used to race between the `exists` check and the
/// rename; serializing per path makes the last writer win deterministically and
/// keeps each write's bytes separate. Different paths never block each other.
final Map<String, Future<void>> _tails = <String, Future<void>>{};

/// A unique sibling used while a write to [target] is in flight.
///
/// A shared `<path>.part` would let two concurrent writes interleave their
/// bytes; a random suffix keeps each request's partial content separate.
File partFileFor(File target) {
  final suffix = _random.nextInt(1 << 32).toRadixString(16);
  return File('${target.path}.$suffix.part');
}

/// Writes [source] into [target] through a sibling `.part` file.
///
/// A crash, a full disk or a dropped HTTP upload in the middle of a write would
/// otherwise leave a truncated file that later looks valid to `exists` /
/// `stat` / `read`. The rename is the only step that makes the new content
/// visible.
Future<void> atomicWriteStream(File target, Stream<List<int>> source) {
  final key = target.path;
  final previous = _tails[key];
  final next = (previous ?? Future<void>.value())
      .catchError((Object _) {
        // A failed write must not poison the queue for the next one.
      })
      .then<void>((_) => _writeThrough(target, source));
  _tails[key] = next;
  return next.whenComplete(() {
    if (identical(_tails[key], next)) _tails.remove(key);
  });
}

/// Convenience wrapper for in-memory payloads.
Future<void> atomicWriteBytes(File target, List<int> bytes) {
  return atomicWriteStream(target, Stream<List<int>>.value(bytes));
}

Future<void> _writeThrough(File target, Stream<List<int>> source) async {
  await target.parent.create(recursive: true);
  final temporary = partFileFor(target);
  final sink = temporary.openWrite();
  try {
    await sink.addStream(source);
    await sink.close();
  } on Object {
    await _discard(sink, temporary);
    rethrow;
  }
  try {
    if (await target.exists()) await target.delete();
    await temporary.rename(target.path);
  } on Object {
    try {
      if (await temporary.exists()) await temporary.delete();
    } on Object {
      // Best effort; a leftover .part is harmless.
    }
    rethrow;
  }
}

Future<void> _discard(IOSink sink, File temporary) async {
  try {
    await sink.close();
  } on Object {
    // The sink may already be closed.
  }
  try {
    if (await temporary.exists()) await temporary.delete();
  } on Object {
    // Best effort; a leftover .part is harmless.
  }
}
