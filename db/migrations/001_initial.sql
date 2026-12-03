-- File purpose: Creates the main RoadBook tables and constraints for valid, non-overlapping bookings.

-- UUID equality support for the instructor/time-range exclusion constraint.
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT users_email_normalized CHECK (
        email = lower(btrim(email)) AND length(email) BETWEEN 3 AND 320
    ),
    CONSTRAINT users_password_hash_not_empty CHECK (length(password_hash) > 0),
    CONSTRAINT users_role_valid CHECK (role IN ('LEARNER', 'ADMIN'))
);

CREATE TABLE instructors (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT instructors_name_not_empty CHECK (length(btrim(name)) > 0)
);

CREATE TABLE lesson_slots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    instructor_id UUID NOT NULL,
    starts_at TIMESTAMPTZ NOT NULL,
    ends_at TIMESTAMPTZ NOT NULL,
    status TEXT NOT NULL DEFAULT 'AVAILABLE',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT lesson_slots_instructor_fk
        FOREIGN KEY (instructor_id) REFERENCES instructors(id),
    CONSTRAINT lesson_slots_time_valid CHECK (
        isfinite(starts_at) AND isfinite(ends_at) AND ends_at > starts_at
    ),
    CONSTRAINT lesson_slots_status_valid CHECK (status IN ('AVAILABLE', 'BOOKED')),
    -- [) includes the start and excludes the end: adjacent lessons are allowed.
    CONSTRAINT lesson_slots_no_overlap EXCLUDE USING gist (
        instructor_id WITH =,
        tstzrange(starts_at, ends_at, '[)') WITH &&
    )
);

CREATE TABLE bookings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    learner_id UUID NOT NULL,
    slot_id UUID NOT NULL,
    status TEXT NOT NULL DEFAULT 'CONFIRMED',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    cancelled_at TIMESTAMPTZ,
    CONSTRAINT bookings_learner_fk FOREIGN KEY (learner_id) REFERENCES users(id),
    CONSTRAINT bookings_slot_fk FOREIGN KEY (slot_id) REFERENCES lesson_slots(id),
    CONSTRAINT bookings_status_valid CHECK (status IN ('CONFIRMED', 'CANCELLED')),
    CONSTRAINT bookings_cancellation_valid CHECK (
        (status = 'CONFIRMED' AND cancelled_at IS NULL)
        OR (status = 'CANCELLED' AND cancelled_at IS NOT NULL AND cancelled_at >= created_at)
    )
);

-- Cancelled history is retained without preventing a new booking for the slot.
CREATE UNIQUE INDEX one_active_booking_per_slot
    ON bookings (slot_id) WHERE status = 'CONFIRMED';

CREATE INDEX bookings_learner_id_idx ON bookings (learner_id);
CREATE INDEX available_lesson_slots_time_idx
    ON lesson_slots (starts_at) WHERE status = 'AVAILABLE';
