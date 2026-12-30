import assert from 'node:assert/strict';
import test from 'node:test';
import { createGoogleCalendarClient, decryptSecret, encryptSecret } from '../src/google-calendar.js';

const config = {
  googleClientId: 'client-id',
  googleClientSecret: 'client-secret',
  googleRedirectUri: 'https://api.example.test/api/v1/calendar/oauth/callback'
};

function response(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload;
    }
  };
}

test('Google OAuth URL requests refresh access and minimum calendar scopes', () => {
  const calendar = createGoogleCalendarClient(config);
  const url = new URL(calendar.authorizationUrl('state-value'));
  assert.equal(url.searchParams.get('state'), 'state-value');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.deepEqual(url.searchParams.get('scope').split(' '), [
    'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
    'https://www.googleapis.com/auth/calendar.freebusy',
    'https://www.googleapis.com/auth/calendar.events.owned'
  ]);
});

test('Google Calendar FreeBusy requests only selected calendars and returns busy periods', async () => {
  let sent;
  const calendar = createGoogleCalendarClient(config, async (url, options) => {
    sent = { url, options };
    return response({
      calendars: {
        'clinic-a': { busy: [{ start: '2030-01-15T15:00:00Z', end: '2030-01-15T16:00:00Z' }] },
        'clinic-b': { busy: [] }
      }
    });
  });
  const busy = await calendar.getBusyPeriods(
    'access-token',
    ['clinic-a', 'clinic-b'],
    '2030-01-15T05:00:00.000Z',
    '2030-01-16T05:00:00.000Z'
  );
  assert.equal(sent.url, 'https://www.googleapis.com/calendar/v3/freeBusy');
  assert.deepEqual(JSON.parse(sent.options.body).items, [{ id: 'clinic-a' }, { id: 'clinic-b' }]);
  assert.equal(busy.length, 1);
});

test('Google Calendar reports selected-calendar permission errors instead of free availability', async () => {
  const calendar = createGoogleCalendarClient(config, async () => response({
    calendars: { 'clinic-a': { errors: [{ reason: 'notFound' }] } }
  }));
  await assert.rejects(
    calendar.getBusyPeriods('access-token', ['clinic-a'], 'start', 'end'),
    /could not read every selected calendar/
  );
});

test('created calendar events use generic labels and an idempotent appointment reference', async () => {
  let event;
  const calendar = createGoogleCalendarClient(config, async (_url, options) => {
    event = JSON.parse(options.body);
    return response({ id: event.id });
  });
  const created = await calendar.createAppointmentEvent('access-token', 'dedicated', {
    id: '550e8400-e29b-41d4-a716-446655440000',
    startAt: '2030-01-15T17:00:00.000Z',
    endAt: '2030-01-15T17:45:00.000Z'
  });
  assert.equal(created.id, event.id);
  assert.match(event.id, /^[a-v0-9]{5,1024}$/);
  assert.equal(event.summary, 'ErinGlen Wellness appointment');
  assert.equal(event.extendedProperties.private.appointmentId, '550e8400-e29b-41d4-a716-446655440000');
  assert.equal(JSON.stringify(event).includes('Alex Example'), false);
});

test('Google refresh tokens are authenticated-encrypted and tampering is rejected', () => {
  const key = Buffer.alloc(32, 7);
  const encrypted = encryptSecret('refresh-token-example', key);
  assert.notEqual(encrypted.toString('utf8'), 'refresh-token-example');
  assert.equal(decryptSecret(encrypted, key), 'refresh-token-example');
  encrypted[encrypted.length - 1] ^= 1;
  assert.throws(() => decryptSecret(encrypted, key));
});
