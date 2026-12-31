# Design

This was written before the code and corrected where the code proved it wrong.

The theatre is invented: **Tansy Street Theatre**, one hall, 246 seats, in the `Europe/London` time zone.

## The two rules the database enforces

Everything else can have a bug. These two hold even if the application is wrong, because PostgreSQL refuses the transaction.

1. **At any instant a seat belongs to at most one party.** A claim on a seat is a row with a time range. An exclusion constraint forbids two overlapping ranges for the same seat of the same performance.
2. **Received money is always explained.** When a transaction commits, every payment that succeeded must equal the price of its valid tickets plus its refunds. A deferred constraint trigger checks it.

## Data model

```
venue ─ seat (246 rows, fixed)
production ─ performance ─┬─ zone_price      price per zone, integer pence
                          ├─ house_seat      this seat, this performance, this zone; the row that gets locked
                          └─ claim           who has the seat, and from when to when
sale_order ─┬─ claim
            ├─ payment ─ refund
            └─ ticket ─ door_scan
staff, app_session, login_attempt
payment_event    every webhook that was accepted, once
history          written by triggers, append-only
```

### Why a claim is a time range

The usual design is a `status` column with `free / held / sold` and a job that frees expired holds. Then a seat stays blocked until the job runs, and "is this hold still good?" is answered in application code in several places.

Here a hold is `[now, now + 10 min)`, a sale is `[now, ∞)` and a seat taken off sale by the administrator is also `[now, ∞)`. An expired hold stops overlapping by itself, so no job is needed for correctness. Releasing a seat closes the range at the current moment. Old rows stay, so the table is also the record of who had the seat.

Two details matter:

- **The clock is read after the lock.** `now()` in PostgreSQL is the start of the transaction. A buyer who waited for a lock would claim a range that starts before the previous owner let go, and would be refused for no reason. The code locks the seat rows first and then reads `clock_timestamp()`.
- **Locks are taken in one order.** Two inserts that meet in an exclusion constraint can wait for each other and end in a deadlock. Locking the `house_seat` rows in seat order first avoids that. The lock is for speed and clear errors; the constraint is the guarantee. A test that skips the locks shows both: the seat still has one owner, but the inserts deadlock and PostgreSQL needs about a second to remove each one.

## States

### Seat (for one performance)

| State | Meaning in the data |
| --- | --- |
| free | no claim covers this instant |
| held | a `hold` claim covers it, with an end |
| sold | a `sale` claim covers it, without an end |
| off sale | a `block` claim covers it, without an end |

```
free ──hold──▶ held ──paid in time──▶ sold ──refund / cancel──▶ free
 ▲               │
 └─ 10 min / release        free ◀──block / unblock──▶ off sale
```

### Order

| State | Leaves to |
| --- | --- |
| `held` | `paid`, `released` |
| `released` (expired, given up or performance cancelled) | `paid`, only when a late payment arrives and every seat is still free |
| `paid` | `refunded`, when its last ticket is refunded |
| `refunded` | nothing |

### Payment

| State | Leaves to |
| --- | --- |
| `pending` | `succeeded`, `failed` |
| `failed` | `succeeded`, because a bank can report a success after a failure |
| `succeeded` | nothing; money back is a separate `refund` row |

A refund goes `requested → sent → succeeded`, or `failed` and back to `requested`. The row exists before the provider is asked, so a crash between the two leaves a refund that will be retried and never a silent debt. The refund id is the idempotency key, so a retry cannot pay twice.

Money taken at the counter does not go through the bank. When a guest returns a ticket there, the cashier hands the money over at once and the refund is recorded as `succeeded`. When a performance is cancelled, nobody has handed anything over yet: the refund stays `requested` and is listed for the box office until a cashier says that it is done. The history keeps who that was.

## What happens when a payment succeeds

One function handles it, whether the news came from a webhook, from the buyer's return to the site or from the reconciliation job. It locks the order, then:

| Situation | Result |
| --- | --- |
| payment already recorded as succeeded | nothing |
| order held, hold still running | holds become sales, tickets are issued |
| hold expired, all seats still free | seats are claimed again, tickets are issued |
| hold expired, any seat taken | refund of the full amount, reason `seats_gone` |
| order already paid by another payment | refund of the full amount, reason `duplicate_payment` |
| amount or currency differs from the order | refund of what was received, reason `amount_mismatch` |
| performance cancelled or already started, or the buyer gave the order up | refund of the full amount |

### Webhooks

- **Repeated:** the event id is a primary key; the second copy changes nothing.
- **Reordered:** states only move forward. A `failed` after a `succeeded` is stored and ignored. A `failed` that comes first is recorded, and the job still asks the provider once: a later `succeeded` may be the one that gets lost.
- **Late:** the table above.
- **Lost:** a job asks the provider about every payment that has been pending for more than a minute. The buyer's return page asks too. The job asks less and less often. After about three days it tells the provider to close the payment page and records how the payment ended, so no money can arrive later without anybody noticing.
- **Forged or replayed:** HMAC-SHA256 over timestamp and raw body, constant-time comparison, five-minute window.

### The way back from the bank

The provider is given the number of the order as the return address, not its secret link, because that link opens the tickets. The browser that made the order has the link in a cookie, which scripts cannot read, and is sent on to the order. Any other browser gets the page “Your orders”, empty.

## Tickets and the door

A ticket is a short binary message signed with ECDSA P-256. The private key stays on the server and door phones get the public key. P-256 was chosen over Ed25519 because older phones verify it with built-in WebCrypto.

The QR code holds the ticket id, the performance id, the seat label and the signature. It holds no name and no price.

A door phone downloads the list for one performance before the doors open: ticket numbers, seats and which tickets are void. Then each scan is:

1. Check the signature and the performance on the device.
2. Check the list and the scans made on this phone.
3. Write the scan to IndexedDB, before showing green.
4. If there is a connection, ask the server. Otherwise the scan waits in the queue.

Every scan has an id made on the phone, so sending the queue twice is harmless. The server never rejects a scan that let somebody in, because that already happened in the real world. It records it and reports a conflict if the ticket had already been used or refunded.

A scan belongs to one evening: to the start that the performance had at that moment. If a performance is moved after the doors have opened, the guests who were inside can come again on the new date, or return their tickets. A phone that sends its scans only after the move does not use up the ticket for the new date.

### Changing the signing key

Every ticket names the key it was signed with, and old keys stay in `TICKET_KEYS` for as long as their tickets are in use.

1. Add the new key to `TICKET_KEYS` and set `TICKET_SIGNING_KEY` to the old number. Phones now receive both public keys with every list.
2. When all phones have fetched a list, set `TICKET_SIGNING_KEY` to the new number.

A phone that meets a key it does not know fetches its list again. Without a connection it says that the list is too old. It does not call the ticket a forgery.

### The offline copy of the page

The page stores itself and its files on the phone. File names contain a hash of the content. If the server's page names a file that this page has not loaded, a new version has been published in the meantime, and the stored copy is left alone, complete, until the next visit.

### What offline checking cannot prevent

- **The same ticket on two phones that are both offline.** Both show green. The conflict is known only after both have synced. The report names both phones and times; it cannot say which guest was the real one.
- **A refund made after the phone's last sync.** The phone still shows green. After the sync it is reported as a conflict.
- **A copied ticket.** A screenshot is as good as the original. The first one in wins.
- **A wrong clock on a phone.** Phone times are shown as the phone reported them, with the measured difference from the server clock.

## Moving, cancelling, refunding

- **Move:** tickets stay valid because they name the performance and not the time. The old and new times go into the history, and buyers of tickets sold before the move can refund online until the new start.
- **Cancel:** possible until a day after the start, because an evening can go wrong after it has begun. In one transaction all tickets become void, all claims are closed and a refund row appears for every payment. A payment that arrives afterwards is refunded by the table above.
- **Refund at the counter:** by ticket. The money goes back the way it came. A ticket that has been scanned for the coming evening cannot be refunded.

## Time

- Instants are `timestamptz`. The theatre's zone is stored as an IANA name and used for every display.
- The administrator types a local time. When the clocks go forward some local times do not exist, and the form refuses them. When they go back some happen twice, and the form asks which one is meant.

## Pages for visitors

- **Forms first.** Choosing, holding, paying, letting go and refunding are HTML forms sent to Astro Actions. JavaScript adds arrow keys on the plan, a running total, a clock and seats that go dark while you look. Nothing needs it.
- **The programme is cached, the visitor is not.** The programme draws up to forty halls and is the same for everybody, so one answer serves all visitors for ten seconds. The only personal thing on it, the seats you are holding, comes separately in a server island. A change made by the administrator empties the cache at once.
- **A small hall costs about 1.5 KB before compression.** The free seats are the corners of one line that is not drawn, and an SVG marker puts a seat on every corner. The dark seats behind them are one shared picture.
- **The seat plan may be a few seconds old.** It asks for news every eight seconds. The database decides who gets the seat, whatever the plan showed.

## Roles

| | box office | administrator | door |
| --- | --- | --- | --- |
| sell and refund at the counter, find an order | yes | | |
| performances, prices, blocked seats, move, cancel | | yes | |
| history, payments that need attention | | yes | |
| door conflicts | | yes | yes |
| check tickets | | | yes |

Permissions are checked on the server for every action and page. The role is read from the database on every request, so a dismissed employee loses access at once. The administrator cannot sell: the person who sets the prices should not also handle the cash.

## Threats considered

| Threat | Answer |
| --- | --- |
| Two buyers, one seat | exclusion constraint |
| Somebody holds the whole hall | at most 8 seats an order, one running hold per visitor and performance, at most 24 held seats per network address and performance |
| Forged webhook | signature, time window; the amount is compared with the order |
| Forged or changed ticket | signature |
| Guessing an order link | 192-bit random token; the database keeps only its hash, and the bank does not get it; the page is never cached and its address is not sent to other sites |
| Price changed in the browser | the form sends seat ids only; prices come from the database |
| Request from another site | every request that is not a plain read is compared with `SITE_URL`, whichever proxy stands in between; `SameSite=Lax` cookies |
| Script injection | escaped output, content security policy without inline scripts |
| Password guessing | scrypt, limits per login and per address (for IPv6 per /64), the same answer for an unknown login |
| Session fixation | new session id at login |
| Staff member exceeds their role | permission per action, tested for every role |
| Staff member rewrites the past | history is written by triggers; the application's database role cannot change it, add rows to it, or attach its trigger to another table. The role does say who is acting, so a fault in the application could name the wrong person |
| Stolen door phone | it holds seat labels and ticket numbers, no names, no private key |

Not covered: a database administrator who acts against the theatre, an attack that floods the server with traffic, and card fraud, which is the payment provider's part.
