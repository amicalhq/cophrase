// SPDX-License-Identifier: AGPL-3.0-only

import { Notice } from '@cophrase/ui';
import { IconCloudOff } from '@tabler/icons-react';
import { serverConnection } from './api.ts';

/** The server cannot be reached; requests keep retrying in the background. */
export function OfflineNotice() {
  return (
    <Notice
      data-testid="connection-state"
      icon={<IconCloudOff stroke={1.5} />}
      title="Can’t reach the server"
    >
      Retrying in the background. Is it running at{' '}
      <span className="text-fg-secondary">{serverConnection().label}</span>?
    </Notice>
  );
}
