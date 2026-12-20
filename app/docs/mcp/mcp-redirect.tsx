'use client';

import { useEffect } from 'react';

export function McpRedirectEffect({ target }: { target: string }) {
  useEffect(() => {
    window.location.replace(target);
  }, [target]);

  return null;
}
