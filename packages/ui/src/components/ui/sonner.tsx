// SPDX-License-Identifier: AGPL-3.0-only

'use client';

import { useTheme } from '../../theme-provider.tsx';
import { Toaster as Sonner, type ToasterProps } from 'sonner';
import {
  IconCircleCheck,
  IconInfoCircle,
  IconAlertTriangle,
  IconAlertOctagon,
  IconLoader,
} from '@tabler/icons-react';

/** Compact toasts at the bottom left by default; the look lives in `globals.css`. */
const Toaster = ({ position = 'bottom-left', ...props }: ToasterProps) => {
  const { mode } = useTheme();

  return (
    <Sonner
      theme={mode}
      position={position}
      className="toaster group"
      gap={8}
      icons={{
        success: <IconCircleCheck className="size-4" stroke={1.75} />,
        info: <IconInfoCircle className="size-4" stroke={1.75} />,
        warning: <IconAlertTriangle className="size-4" stroke={1.75} />,
        error: <IconAlertOctagon className="size-4" stroke={1.75} />,
        loading: <IconLoader className="size-4 animate-spin" stroke={1.75} />,
      }}
      style={
        {
          '--normal-bg': 'var(--popover)',
          '--normal-text': 'var(--popover-foreground)',
          '--normal-border': 'var(--border)',
          '--border-radius': 'var(--radius)',
          '--width': '22rem',
        } as React.CSSProperties
      }
      toastOptions={{
        classNames: {
          toast: 'cn-toast',
        },
      }}
      {...props}
    />
  );
};

export { Toaster };
