import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_API_URL = 'https://www.googleapis.com/calendar/v3';
const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.freebusy',
  'https://www.googleapis.com/auth/calendar.events.owned'
];

function googleEventId(appointmentId) {
  const alphabet = 'abcdefghijklmnopqrstuv';
  let value = BigInt(`0x${appointmentId.replaceAll('-', '')}`);
  let encoded = '';
  while (value > 0n) {
    encoded = alphabet[Number(value % 32n)] + encoded;
    value /= 32n;
  }
  return `eg${encoded.padStart(26, 'a')}`;
}

export function createGoogleCalendarClient(config, fetchImpl = fetch) {
  function assertConfigured() {
    if (!config.googleClientId || !config.googleClientSecret || !config.googleRedirectUri) {
      throw new Error('Google Calendar OAuth is not configured');
    }
  }

  async function request(url, options) {
    const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(15000) });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(`Google Calendar request failed with status ${response.status}`);
      error.statusCode = response.status;
      throw error;
    }
    return payload;
  }

  return {
    configured() {
      return Boolean(config.googleClientId && config.googleClientSecret && config.googleRedirectUri);
    },

    authorizationUrl(state) {
      assertConfigured();
      const url = new URL(GOOGLE_AUTH_URL);
      url.search = new URLSearchParams({
        client_id: config.googleClientId,
        redirect_uri: config.googleRedirectUri,
        response_type: 'code',
        scope: GOOGLE_SCOPES.join(' '),
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'true',
        state
      }).toString();
      return url.toString();
    },

    async exchangeCode(code) {
      assertConfigured();
      return request(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: config.googleClientId,
          client_secret: config.googleClientSecret,
          redirect_uri: config.googleRedirectUri,
          grant_type: 'authorization_code'
        })
      });
    },

    async refreshAccessToken(refreshToken) {
      assertConfigured();
      const token = await request(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          refresh_token: refreshToken,
          client_id: config.googleClientId,
          client_secret: config.googleClientSecret,
          grant_type: 'refresh_token'
        })
      });
      if (!token.access_token) throw new Error('Google did not return an access token');
      return token.access_token;
    },

    async listCalendars(accessToken) {
      const items = [];
      let pageToken;
      do {
        const url = new URL(`${GOOGLE_API_URL}/users/me/calendarList`);
        url.searchParams.set('maxResults', '250');
        if (pageToken) url.searchParams.set('pageToken', pageToken);
        const page = await request(url, {
          headers: { authorization: `Bearer ${accessToken}` }
        });
        items.push(...(page.items || []));
        pageToken = page.nextPageToken;
      } while (pageToken);
      return { items };
    },

    async getBusyPeriods(accessToken, calendarIds, timeMin, timeMax) {
      if (calendarIds.length === 0) return [];
      const result = await request(`${GOOGLE_API_URL}/freeBusy`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          timeMin,
          timeMax,
          timeZone: 'America/Toronto',
          items: calendarIds.map(id => ({ id }))
        })
      });
      const calendars = Object.values(result.calendars || {});
      const errors = calendars.flatMap(calendar => calendar.errors || []);
      if (errors.length) throw new Error('Google Calendar could not read every selected calendar');
      return calendars.flatMap(calendar => calendar.busy || []);
    },

    async createAppointmentEvent(accessToken, calendarId, appointment) {
      return request(
        `${GOOGLE_API_URL}/calendars/${encodeURIComponent(calendarId)}/events`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            id: googleEventId(appointment.id),
            summary: 'ErinGlen Wellness appointment',
            start: { dateTime: appointment.startAt, timeZone: 'America/Toronto' },
            end: { dateTime: appointment.endAt, timeZone: 'America/Toronto' },
            transparency: 'opaque',
            visibility: 'private',
            guestsCanInviteOthers: false,
            guestsCanModify: false,
            guestsCanSeeOtherGuests: false,
            extendedProperties: { private: { appointmentId: appointment.id } }
          })
        }
      );
    },

    async getAppointmentEvent(accessToken, calendarId, appointmentId) {
      return request(
        `${GOOGLE_API_URL}/calendars/${encodeURIComponent(calendarId)}/events/${googleEventId(appointmentId)}`,
        { headers: { authorization: `Bearer ${accessToken}` } }
      );
    },

    async deleteEvent(accessToken, calendarId, eventId) {
      const response = await fetchImpl(
        `${GOOGLE_API_URL}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
        {
          method: 'DELETE',
          headers: { authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(15000)
        }
      );
      if (!response.ok && response.status !== 404) {
        throw new Error(`Google Calendar event cleanup failed with status ${response.status}`);
      }
    }
  };
}

export function encryptSecret(value, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
}

export function decryptSecret(value, key) {
  const encrypted = Buffer.from(value);
  if (encrypted.length < 29) throw new Error('Encrypted Google token is invalid');
  const nonce = encrypted.subarray(0, 12);
  const authTag = encrypted.subarray(12, 28);
  const ciphertext = encrypted.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}
