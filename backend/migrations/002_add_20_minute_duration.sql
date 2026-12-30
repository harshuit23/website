UPDATE services
SET durations_minutes = array_append(durations_minutes, 20)
WHERE NOT (20 = ANY(durations_minutes));
