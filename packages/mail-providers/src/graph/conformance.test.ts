// SPDX-License-Identifier: AGPL-3.0-only

import {
  runAdapterComposeConformance,
  runAdapterConformance,
  runAdapterWriteConformance,
} from '../conformance.ts';
import { GraphFake } from './fake.ts';
import { graphDriver, graphHarness, graphOutgoing } from './testing.ts';

const graphSetup = () => {
  const { fake, adapter } = graphHarness(new GraphFake({ address: 'user@cophrase.test' }));
  return Promise.resolve({ adapter, driver: graphDriver(fake), teardown: () => adapter.close() });
};

runAdapterConformance('graph', graphSetup, { model: 'folders', address: 'user@cophrase.test' });
runAdapterWriteConformance('graph', graphSetup, {
  model: 'folders',
  address: 'user@cophrase.test',
  writes: true,
});
runAdapterComposeConformance('graph', graphSetup, {
  model: 'folders',
  address: 'user@cophrase.test',
  compose: { outgoing: graphOutgoing, providerDrafts: true },
});
