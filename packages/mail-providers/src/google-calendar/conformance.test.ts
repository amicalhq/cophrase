// SPDX-License-Identifier: AGPL-3.0-only

import { describe } from 'vitest';
import { runCalendarConformance } from '../calendar/conformance.ts';
import { createGoogleCalendarAdapter } from './adapter.ts';
import { createGoogleCalendarScenarioDriver } from './driver.ts';
import { FAKE_CALENDAR_ACCESS_TOKEN, GoogleCalendarFake } from './fake.ts';

const address = 'user@cophrase.test';

describe('Google Calendar', () => {
  runCalendarConformance(
    'Google Calendar',
    () => {
      const fake = new GoogleCalendarFake({ address, pageSize: 2 });
      const adapter = createGoogleCalendarAdapter(
        {
          credentials: {
            kind: 'oauth',
            getAccessToken: () => Promise.resolve(FAKE_CALENDAR_ACCESS_TOKEN),
          },
          fetch: fake.fetch,
        },
        { sleep: () => Promise.resolve(), random: () => 0.5 },
      );
      return Promise.resolve({
        adapter,
        driver: createGoogleCalendarScenarioDriver(fake),
        teardown: () => adapter.close(),
      });
    },
    {
      address,
      capabilities: {
        conference: 'meet',
        sendUpdatesChoice: true,
        ifMatch: true,
        windowed: false,
        importIcs: true,
      },
      manageCalendars: true,
    },
  );
});
