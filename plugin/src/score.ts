/** Reed Score tokens for themed Tulsa renderers. Orca components inherit host colors. */
export const score = {
  light: { paper: '#f5f1e5', surface: '#fffdf5', ink: '#202e26', quiet: '#4d5a50', signal: '#05614c', overlap: '#913a23', rule: '#747e72' },
  dark: { paper: '#18241e', surface: '#213128', ink: '#f3f0de', quiet: '#bbc8ba', signal: '#79e0b5', overlap: '#ffac86', rule: '#89998d' },
  type: { heading: 'Georgia, serif', body: 'system-ui, sans-serif', metric: 'ui-monospace, monospace' },
  space: [4, 8, 12, 16, 24, 32], radius: 4, motionMs: 120, reducedMotionMs: 0
} as const
