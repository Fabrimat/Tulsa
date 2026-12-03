/** Orbit theme roles. Light signals pair deep green text with a lime halo. */
export const score = {
  light: { paper: '#f1f1ff', surface: '#ffffff', ink: '#1b1943', quiet: '#514e73', signal: '#286500', overlap: '#5747a9', rule: '#797497', halo: '#b4ff78', active: '#effadc' },
  dark: { paper: '#10132a', surface: '#1c203c', ink: '#f6f7ff', quiet: '#bdc0df', signal: '#a7f586', overlap: '#c2b5ff', rule: '#8386a9', halo: '#a7f586', active: '#242e3e' },
  type: { heading: 'system-ui, sans-serif', body: 'system-ui, sans-serif', metric: 'ui-monospace, monospace' },
  space: [4, 8, 12, 16, 24, 32], radius: 16, motionMs: 120, reducedMotionMs: 0
} as const
