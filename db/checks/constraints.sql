-- Checks booking and scheduling constraints with temporary records that are rolled back afterward.

-- All fixtures are rolled back, even after a successful check.
BEGIN;

DO $checks$
DECLARE
    learner_a UUID := gen_random_uuid();
    learner_b UUID := gen_random_uuid();
    instructor_a UUID := gen_random_uuid();
    instructor_b UUID := gen_random_uuid();
    slot UUID := gen_random_uuid();
    adjacent_slot UUID := gen_random_uuid();
    first_booking UUID := gen_random_uuid();
    rejected_constraint TEXT;
BEGIN
    -- Synthetic hashes only: these users exist in this rolled-back test transaction.
    INSERT INTO users (id, email, password_hash, role) VALUES
        (learner_a, learner_a || '@checks.invalid', 'fixture-not-a-real-password-hash', 'LEARNER'),
        (learner_b, learner_b || '@checks.invalid', 'fixture-not-a-real-password-hash', 'LEARNER');
    INSERT INTO instructors (id, name) VALUES
        (instructor_a, 'Constraint check A'), (instructor_b, 'Constraint check B');
    INSERT INTO lesson_slots (id, instructor_id, starts_at, ends_at) VALUES
        (slot, instructor_a, '2030-01-01T10:00:00Z', '2030-01-01T11:00:00Z');
    INSERT INTO bookings (id, learner_id, slot_id) VALUES (first_booking, learner_a, slot);

    BEGIN
        INSERT INTO bookings (learner_id, slot_id) VALUES (learner_b, slot);
        RAISE EXCEPTION 'FAIL: a second active booking was accepted';
    EXCEPTION WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS rejected_constraint = CONSTRAINT_NAME;
        IF rejected_constraint <> 'one_active_booking_per_slot' THEN RAISE; END IF;
        RAISE NOTICE 'PASS: a second active booking is rejected';
    END;

    UPDATE bookings SET status = 'CANCELLED', cancelled_at = now() WHERE id = first_booking;
    INSERT INTO bookings (learner_id, slot_id) VALUES (learner_b, slot);
    RAISE NOTICE 'PASS: a cancelled booking allows rebooking while keeping history';

    BEGIN
        INSERT INTO lesson_slots (instructor_id, starts_at, ends_at) VALUES
            (instructor_a, '2030-01-01T10:30:00Z', '2030-01-01T11:30:00Z');
        RAISE EXCEPTION 'FAIL: overlapping instructor slots were accepted';
    EXCEPTION WHEN exclusion_violation THEN
        GET STACKED DIAGNOSTICS rejected_constraint = CONSTRAINT_NAME;
        IF rejected_constraint <> 'lesson_slots_no_overlap' THEN RAISE; END IF;
        RAISE NOTICE 'PASS: overlapping slots for one instructor are rejected';
    END;

    INSERT INTO lesson_slots (id, instructor_id, starts_at, ends_at) VALUES
        (adjacent_slot, instructor_a, '2030-01-01T11:00:00Z', '2030-01-01T12:00:00Z'),
        (gen_random_uuid(), instructor_b, '2030-01-01T10:00:00Z', '2030-01-01T11:00:00Z');
    RAISE NOTICE 'PASS: adjacent slots and simultaneous slots for different instructors are allowed';

    BEGIN
        INSERT INTO lesson_slots (instructor_id, starts_at, ends_at) VALUES
            (instructor_a, '2030-01-02T10:00:00Z', '2030-01-02T10:00:00Z');
        RAISE EXCEPTION 'FAIL: a zero-duration slot was accepted';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_constraint = CONSTRAINT_NAME;
        IF rejected_constraint <> 'lesson_slots_time_valid' THEN RAISE; END IF;
        RAISE NOTICE 'PASS: invalid lesson duration is rejected';
    END;

    BEGIN
        INSERT INTO bookings (learner_id, slot_id) VALUES (gen_random_uuid(), adjacent_slot);
        RAISE EXCEPTION 'FAIL: a booking with an unknown learner was accepted';
    EXCEPTION WHEN foreign_key_violation THEN
        GET STACKED DIAGNOSTICS rejected_constraint = CONSTRAINT_NAME;
        IF rejected_constraint <> 'bookings_learner_fk' THEN RAISE; END IF;
        RAISE NOTICE 'PASS: a booking must reference an existing learner';
    END;

    BEGIN
        UPDATE bookings SET status = 'CANCELLED', cancelled_at = NULL
            WHERE slot_id = slot AND status = 'CONFIRMED';
        RAISE EXCEPTION 'FAIL: cancellation without a timestamp was accepted';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS rejected_constraint = CONSTRAINT_NAME;
        IF rejected_constraint <> 'bookings_cancellation_valid' THEN RAISE; END IF;
        RAISE NOTICE 'PASS: cancellation requires a timestamp';
    END;
END $checks$;

ROLLBACK;
\echo All constraint checks passed; test data rolled back.
