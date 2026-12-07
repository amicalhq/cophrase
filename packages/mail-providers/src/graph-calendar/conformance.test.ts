// SPDX-License-Identifier: AGPL-3.0-only

import { describe } from 'vitest';
import { runCalendarConformance } from '../calendar/conformance.ts';
import { createGraphCalendarAdapter } from './adapter.ts';
import { createGraphCalendarScenarioDriver } from './driver.ts';
import {
  FAKE_GRAPH_CALENDAR_TOKEN,
  GraphCalendarFake,
  type GraphCalendarFakeOptions,
} from './fake.ts';

const address = 'user@cophrase.test';
// Covers the suite's events (December 2026 through March 2027) and the moved-out case.
const window = { start: new Date(Date.UTC(2026, 9, 1)), end: new Date(Date.UTC(2027, 5, 1)) };

function setup(fakeOptions: GraphCalendarFakeOptions, ifMatch: boolean) {
  return () => {
    const fake = new GraphCalendarFake({ address, pageSize: 2, ...fakeOptions });
    const adapter = createGraphCalendarAdapter(
      {
        credentials: {
          kind: 'oauth',
          getAccessToken: () => Promise.resolve(FAKE_GRAPH_CALENDAR_TOKEN),
        },
        fetch: fake.fetch,
      },
      { baseUrl: fake.baseUrl, ifMatch, sleep: () => Promise.resolve(), random: () => 0.5 },
    );
    return Promise.resolve({
      adapter,
      driver: createGraphCalendarScenarioDriver(fake),
      teardown: () => adapter.close(),
    });
  };
}

describe('Graph Calendar', () => {
  // Per-calendar delta served, If-Match honoured, Teams allowed on the primary calendar.
  runCalendarConformance(
    'Graph Calendar (per-calendar delta, If-Match, Teams)',
    setup({ perCalendarDelta: true, ifMatch: 'honour', primaryTeams: true }, true),
    {
      address,
      window,
      capabilities: {
        conference: 'teams',
        sendUpdatesChoice: false,
        ifMatch: true,
        windowed: true,
        importIcs: false,
      },
      manageCalendars: true,
    },
  );

  // Per-calendar delta refused, If-Match ignored (changeKey read first), no Teams.
  runCalendarConformance(
    'Graph Calendar (no per-calendar delta, changeKey, no Teams)',
    setup({ perCalendarDelta: false, ifMatch: 'ignore', primaryTeams: false }, false),
    {
      address,
      window,
      capabilities: {
        conference: null,
        sendUpdatesChoice: false,
        ifMatch: false,
        windowed: true,
        importIcs: false,
      },
      manageCalendars: true,
    },
  );

  // As Outlook usually does: a decline removes the meeting from the attendee's calendar.
  runCalendarConformance(
    'Graph Calendar (decline removes the meeting)',
    setup({ declineRemoves: true, ifMatch: 'ignore' }, false),
    {
      address,
      window,
      capabilities: {
        conference: null,
        sendUpdatesChoice: false,
        ifMatch: false,
        windowed: true,
        importIcs: false,
      },
      manageCalendars: true,
    },
  );
});
