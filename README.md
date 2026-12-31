# parterre

The box office of a small theatre: a seat plan, seats held for ten minutes, payment, tickets with a QR code, refunds, and a ticket check at the door that keeps working without a connection.

![The programme: every performance is a small picture of the hall, and the free seats are lit](docs/screenshots/programme.png)

The theatre, its plays and its staff are invented. No real payment provider is connected and no money moves: a pretend bank on a local page approves, declines, loses or repeats messages, so that every way a payment can go may be tried.

Built with [Astro](https://astro.build) on Node, TypeScript and PostgreSQL. This is an unofficial demonstration project; it is not connected with Astro, PostgreSQL or any theatre.

## What it is about

Selling a seat looks simple until two people want it at once, or the bank answers after the seat has gone. The project is built around two rules, and PostgreSQL enforces both, so a mistake in the application cannot break them:

1. **A seat has one owner at any moment.** Every claim on a seat is a time range, and an exclusion constraint refuses two that overlap. A hold of ten minutes ends by itself; no clean-up job has to run.
2. **Received money is always explained.** When a transaction commits, each successful payment must equal its valid tickets plus its refunds. Otherwise the commit fails.

[docs/design.md](docs/design.md) has the data model, the states, what happens when messages from the bank are late, repeated or lost, and what offline checking cannot prevent.

## What you can do in it

**Visitor.** See every free seat for the coming weeks, choose seats on the plan or let the theatre choose, pay, and get tickets. It works with the keyboard alone, and with JavaScript switched off.

![The seat plan with two seats chosen](docs/screenshots/seat-plan.png)

**Box office.** Sell for cash or by card, find an order, refund single tickets, hand back money after a cancelled evening, print.

**Administrator.** Put performances on sale, set prices, take seats off sale, move or cancel a performance, see payments that need attention, read the history. The history is written by the database and the application has no right to change it.

![The history as the administrator sees it](docs/screenshots/history.png)

**Door.** Fetch the ticket list, then scan with the camera or type the number. Tickets are signed, so the phone can check them without a connection. Scans wait in a queue and are sent later.

<img src="docs/screenshots/door.png" width="300" alt="The door page on a phone after a valid ticket">

Two phones that are both offline will both let the same ticket in. Nothing on the phones can prevent that. After both have sent their scans, the report names the two phones and the times.

## Run it

You need Node 24 and PostgreSQL 16 or newer with its programs (`initdb`, `pg_ctl`) on the `PATH`.

```sh
npm ci
npm run demo
```

`npm run demo` writes a `.env` file with random secrets, creates a database of its own in `.local/pg`, fills it with six weeks of performances, builds the site and starts it. It prints the address.

The staff pages are at `/staff`. The logins are `boxoffice`, `admin` and `door`; the password is `DEMO_STAFF_PASSWORD` in `.env`.

Stop the site with Ctrl+C and the database with `npm run db:stop`. Deleting `.local` and `.env` removes everything the demo made.

## Checks

```sh
npm run check       # types
npm run test:unit   # time zones, money, ticket signatures, permissions, calendar
npm run test:db     # against a real PostgreSQL that the tests start themselves
npm run build
npx playwright install chromium
npm run e2e         # the built site in a real browser
```

The database tests never skip themselves. Without PostgreSQL they fail. To use a running server instead of a temporary one, set `TEST_DATABASE_URL` to a superuser connection.

### What is verified

27 unit tests, 112 tests against a real PostgreSQL and 39 tests in a real browser cover these points:

- **One seat, one owner.** Many buyers go for the same seats at the same moment over separate database connections, also with the application's own locks left out. Each seat ends up with one owner.
- **One payment, one ticket or one refund.** Messages from the bank come twice, late, in the wrong order, or never. Money that arrives after the seat has gone to somebody else goes back.
- **The database refuses mistakes by itself.** A ticket without money, money without a ticket or refund, a refund larger than the payment and a change to the history are each tried with direct SQL and refused.
- **Everything at once.** 24 people do at least 600 random things at the same time: buying, paying, refunding, scanning, moving, cancelling. Afterwards all money is explained and no seat has two owners.
- **Every role against every action.** Each staff page and form is requested directly as each role and without a login. The server answers with a refusal wherever the role has no right.
- **The door without a connection.** Two phones let the same ticket in while offline, and the report names both after they sync. The camera test shows printed codes to the browser as a video.
- **Clock changes.** A local time that does not exist is refused, and one that happens twice has to be chosen.
- **Buying without a mouse and without JavaScript.** Both are done from the seat plan to the ticket. The pages pass the automatic accessibility check and fit widths from phone to desktop.

### What is not

- **No real payment provider.** The interface is in [provider.ts](src/server/payments/provider.ts) and the pretend bank implements it. A real provider has details of its own that this has not met.
- **No email.** The order page is the ticket. The address of that page is secret, and whoever has it can use the tickets.
- **Door page on real phones.** It was tested in Chromium with a picture in place of the camera, not on iPhones or Android phones.
- **Screen readers.** Roles, names and keyboard use are tested, and axe finds nothing. Nobody has listened to it with a real screen reader.
- **Other browsers.** The browser tests run in Chromium only.
- **Load.** The tests make dozens of buyers fight over the same seats. They do not measure how many visitors one server can take.

## Where things are

```
db/                  tables, constraints, triggers, the hall and the plays
src/server/          sales, payments, refunds, door, sessions: plain TypeScript, no Astro
src/actions/         every form of the site; checks input and permission, then calls src/server
src/pages/           pages for visitors, /staff, /door, webhooks and JSON
src/client/          the scripts that run in the browser
tests/unit, tests/db, tests/e2e
```

## Licence

MIT
