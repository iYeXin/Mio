import 'dart:convert';
import 'dart:math';

/// Short-lived capability URLs for the blob endpoint.
///
/// A blob URL ends up in DOM attributes (`<img src>`, `<video src>`), in
/// download links and in whatever the page logs, so it must not carry the
/// master bridge token. `fs.url()` mints a random ticket bound to exactly one
/// sandbox path instead; the master token only ever lives in JS memory.
class MioBlobTickets {
  MioBlobTickets({
    this.ttl = const Duration(minutes: 5),
    DateTime Function()? clock,
  }) : _clock = clock ?? DateTime.now;

  /// How long a minted ticket stays valid.
  final Duration ttl;

  final DateTime Function() _clock;
  final Map<String, _BlobTicket> _tickets = <String, _BlobTicket>{};
  final Random _random = Random.secure();

  /// Binds a fresh ticket to [path] and returns it.
  String mint(String path) {
    _prune();
    final bytes = List<int>.generate(18, (_) => _random.nextInt(256));
    final ticket = base64Url.encode(bytes).replaceAll('=', '');
    _tickets[ticket] = _BlobTicket(path, _clock().add(ttl));
    return ticket;
  }

  /// The path bound to [ticket], or null when it is unknown or expired.
  String? redeem(String ticket) {
    final entry = _tickets[ticket];
    if (entry == null) return null;
    if (!entry.expiresAt.isAfter(_clock())) {
      _tickets.remove(ticket);
      return null;
    }
    return entry.path;
  }

  /// Like [redeem], but also removes the ticket: for channels whose URL may be
  /// replayed only once.
  String? consume(String ticket) {
    final path = redeem(ticket);
    _tickets.remove(ticket);
    return path;
  }

  /// Number of live tickets; used by tests.
  int get length => _tickets.length;

  void _prune() {
    final now = _clock();
    _tickets.removeWhere((_, entry) => !entry.expiresAt.isAfter(now));
  }
}

class _BlobTicket {
  const _BlobTicket(this.path, this.expiresAt);

  final String path;
  final DateTime expiresAt;
}
