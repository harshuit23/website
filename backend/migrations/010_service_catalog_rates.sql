CREATE TABLE IF NOT EXISTS service_rates (
  service_id text NOT NULL REFERENCES services(id),
  duration_minutes integer NOT NULL CHECK (duration_minutes BETWEEN 15 AND 240),
  price_cents integer NOT NULL CHECK (price_cents > 0),
  currency char(3) NOT NULL DEFAULT 'CAD' CHECK (currency ~ '^[A-Z]{3}$'),
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (service_id, duration_minutes)
);

UPDATE services
SET name = 'Swedish / Deep Tissue', active = true
WHERE id = 'swedish-massage';

UPDATE services
SET active = false
WHERE id = 'deep-tissue-massage';

UPDATE services
SET durations_minutes = ARRAY[20, 30, 45, 60, 90]
WHERE id = 'swedish-massage';

UPDATE services
SET durations_minutes = ARRAY[60, 90]
WHERE id IN ('hot-stone-therapy', 'cupping-therapy');

INSERT INTO services (id, name, durations_minutes, buffer_minutes, active)
VALUES ('lymphatic-drainage-massage', 'Lymphatic Drainage Massage', ARRAY[20, 45, 60, 90], 15, true)
ON CONFLICT (id) DO UPDATE
SET name = EXCLUDED.name,
    durations_minutes = EXCLUDED.durations_minutes,
    buffer_minutes = EXCLUDED.buffer_minutes,
    active = EXCLUDED.active;

INSERT INTO service_rates (service_id, duration_minutes, price_cents, currency) VALUES
  ('lymphatic-drainage-massage', 20, 5000, 'CAD'),
  ('lymphatic-drainage-massage', 45, 12000, 'CAD'),
  ('lymphatic-drainage-massage', 60, 15000, 'CAD'),
  ('lymphatic-drainage-massage', 90, 20000, 'CAD'),
  ('swedish-massage', 20, 5000, 'CAD'),
  ('swedish-massage', 30, 7000, 'CAD'),
  ('swedish-massage', 45, 9000, 'CAD'),
  ('swedish-massage', 60, 10800, 'CAD'),
  ('swedish-massage', 90, 15000, 'CAD'),
  ('hot-stone-therapy', 60, 13800, 'CAD'),
  ('hot-stone-therapy', 90, 19500, 'CAD'),
  ('cupping-therapy', 60, 12800, 'CAD'),
  ('cupping-therapy', 90, 18000, 'CAD')
ON CONFLICT (service_id, duration_minutes) DO UPDATE
SET price_cents = EXCLUDED.price_cents,
    currency = EXCLUDED.currency,
    active = true;

UPDATE services
SET durations_minutes = ARRAY(
  SELECT rate.duration_minutes
  FROM service_rates rate
  WHERE rate.service_id = services.id AND rate.active
  ORDER BY rate.duration_minutes
)
WHERE active;

ALTER TABLE services DROP COLUMN durations_minutes;