import 'package:flutter_test/flutter_test.dart';
import 'package:mio_shell/src/blob_ticket.dart';

void main() {
  test('mints a ticket per call and redeems it to the same path', () {
    final tickets = MioBlobTickets();
    final first = tickets.mint('/data/app/a.bin');
    final second = tickets.mint('/data/app/a.bin');

    expect(first, isNot(equals(second)));
    expect(tickets.redeem(first), '/data/app/a.bin');
    expect(tickets.redeem(second), '/data/app/a.bin');
  });

  test('rejects a ticket it never minted', () {
    final tickets = MioBlobTickets();
    expect(tickets.redeem('not-a-ticket'), isNull);
  });

  test('a ticket is bound to one path', () {
    final tickets = MioBlobTickets();
    final ticket = tickets.mint('/data/app/only.bin');
    expect(tickets.redeem(ticket), '/data/app/only.bin');
  });

  test('expires after the ttl', () {
    var now = DateTime.utc(2026, 1, 1);
    final tickets = MioBlobTickets(ttl: const Duration(seconds: 30), clock: () => now);
    final ticket = tickets.mint('/data/app/a.bin');

    now = now.add(const Duration(seconds: 29));
    expect(tickets.redeem(ticket), '/data/app/a.bin');

    now = now.add(const Duration(seconds: 2));
    expect(tickets.redeem(ticket), isNull);
  });

  test('prunes expired tickets when minting', () {
    var now = DateTime.utc(2026, 1, 1);
    final tickets = MioBlobTickets(ttl: const Duration(seconds: 10), clock: () => now);
    tickets.mint('/data/app/a.bin');
    expect(tickets.length, 1);

    now = now.add(const Duration(seconds: 11));
    tickets.mint('/data/app/b.bin');
    expect(tickets.length, 1);
  });

  test('tickets are long enough to be unguessable', () {
    final tickets = MioBlobTickets();
    final ticket = tickets.mint('/data/app/a.bin');
    // 18 random bytes, base64url without padding.
    expect(ticket.length, greaterThanOrEqualTo(24));
    expect(ticket, matches(RegExp(r'^[A-Za-z0-9_-]+$')));
  });
}
