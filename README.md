# RoadBook

**Company:** RoadBook

**Product:** Driving Lesson Booking Service

**Founder:** Oussama Bouhenchir

RoadBook is a booking service for driving schools. Administrators create instructors and publish lesson slots. Learners view availability, book a lesson, see their own bookings, and cancel a reservation. A browser interface is included for testing.

## Features

- Admin and learner login with JWT authentication and hashed passwords.
- Role and ownership checks in the service layer.
- Database protection against overlapping lessons and double booking.
- Idempotency keys for safely retrying creation and booking requests.
- PostgreSQL persistence with three ordered migrations.
- A background worker and separate mock email service for confirmation and cancellation notifications.
- Email timeouts, retries, duplicate prevention, and failed-notification tracking.
- Published OpenAPI contract, liveness/readiness checks, and JSON logs with request IDs.

The mock stores simulated emails; it does not send real inbox messages.

## Technology stack

- **Backend:** Node.js, TypeScript, Express 5.
- **Database:** PostgreSQL 17 with the `pg` driver and SQL migrations.
- **Authentication:** `jsonwebtoken` and Node.js scrypt.
- **Front end:** HTML, CSS, and JavaScript.
- **Testing:** Node.js test runner and Ajv.
- **Deployment:** Docker and Docker Compose. The production image uses Node.js 22.

## Setup and run

Requirements: Node.js 20.12 or newer, npm, and Docker with Docker Compose. Start Docker Desktop before running the commands. Ports 3000, 4001, and 5433 must be available with the default settings.

Clone the repository:

```sh
git clone https://github.com/ouss2231/SOEN_387_Project.git
cd SOEN_387_Project
```

If the project is already on your computer, use its existing folder instead.

Start the complete application:

```sh
npm run prod:up
```

This prepares the private `.env` file, builds the application image, starts PostgreSQL, applies migrations, prepares one admin and two learner accounts, and starts the API, worker, and mock provider. Dependencies are installed inside Docker. The first build needs internet access. Existing credentials and database data are preserved.

| Page | Address |
| --- | --- |
| Application | http://localhost:3000 |
| Simulated email messages | http://localhost:4001/messages |
| OpenAPI contract | http://localhost:3000/openapi.json |
| Liveness | http://localhost:3000/health/live |
| Readiness | http://localhost:3000/health/ready |

The API contract is also available in [src/openapi.json](src/openapi.json).

### Initial accounts

Open the generated private `.env` file in your editor to find the login values:

| Account | Email setting | Password setting |
| --- | --- | --- |
| Admin | `INITIAL_ADMIN_EMAIL` | `INITIAL_ADMIN_PASSWORD` |
| Learner A | `INITIAL_LEARNER_EMAIL` | `INITIAL_LEARNER_PASSWORD` |
| Learner B | `INITIAL_LEARNER_B_EMAIL` | `INITIAL_LEARNER_B_PASSWORD` |

Passwords are generated locally and are not published in this repository. `.env.example` contains the configuration template with empty secret fields. Host ports can be changed through `PORT`, `MOCK_EMAIL_PORT`, and `POSTGRES_PORT` in private `.env`.

### Status, logs, and shutdown

Check the containers:

```sh
npm run prod:status
```

Follow application logs:

```sh
npm run prod:logs
```

Ctrl+C closes the log viewer. To stop all RoadBook services, including PostgreSQL:

```sh
docker compose --profile production stop
```

Data remains in named volumes. Run `npm run prod:up` to start again. `npm run prod:stop` is also available to stop only the API, worker, and mock while leaving PostgreSQL running.

## Test the application

In the browser, sign in as admin, create an instructor, and publish a future lesson. Sign out and sign in as a learner, book the lesson, and inspect its confirmation at the mock messages URL. Cancel the booking to release the slot and produce a cancellation notification.

For the automated integration check, with the full application running:

```sh
npm ci
npm run check:integration
```

The script checks permissions, sends 20 competing booking requests, verifies one active booking in PostgreSQL, retries the original request, checks ownership, checks cancellation/rebooking, and waits for the mock notifications. It adds verification records without deleting existing data.

`npm run check:workflow` runs the booking and concurrency checks without waiting for notification delivery.

After restarting the services without removing volumes, verify the saved booking:

```sh
npm run check:integration -- --verify
```

### Integration tests

Stop any locally started worker with Ctrl+C. For container workers, `prod:stop` below stops them before the tests create temporary records:

```sh
npm ci
npm run db:env
npm run prod:stop
npm run db:up
npm run db:migrate
npm run typecheck
npm test
```

The suite has 59 integration tests covering authentication, API response schemas, availability, authorization, idempotency, concurrency, rollback, email failures/recovery, readiness, and logging. Tests use real PostgreSQL and temporary HTTP servers, clean up their own records, and send no real emails. Run `npm run prod:up` afterward to resume the full application.

## Project structure

```text
src/interface/       HTTP routes and middleware
src/domain/          Business rules and service interfaces
src/data/            PostgreSQL queries and transactions
src/security/        Password hashing and token verification
src/worker.ts        Background notification process
src/openapi.json     API contract
public/              Browser testing interface
db/migrations/       Ordered database migrations
scripts/             Setup and database tools
tests/               Integration tests
```
