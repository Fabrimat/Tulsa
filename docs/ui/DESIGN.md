# Reed Score

A room microphone receives voices on one channel. Tulsa gives each voice a stable line, like a part on a printed score. Read down the roster for people and across a line for their contributions. An active marker moves between lines without reordering people.

Warm manuscript paper and charcoal carry long transcripts. Reed green marks the current signal. Fired clay marks simultaneous speech or a condition requiring attention. Pair each color with a word or icon. Use ink for normal content and quiet ink for secondary information. Use the rule color for meaningful boundaries. Keep excluded rows quiet and show only a name or anonymous label and exclusion state.

`plugin/src/score.ts` defines light and dark colors, font stacks, a 4/8/12/16/24/32 px rhythm, 4 px corners and a 120 ms transition. Use paper or surface beneath text colors. Use the theme's surface behind controls. Georgia supplies editorial headings, system sans carries utterances and monospace aligns time and counts. Use 24 px headings, 16 px body text and at least 14 px for supporting numbers. Use a visible focus outline, native buttons, stable focus during updates and wrapping text. Reduced motion sets transition duration to zero. Never pulse continuously to indicate speech.

Orca component panels inherit the user's host theme, typography and focus treatment. Use semantic tones and the shared ScoreSection heading there. Custom renderers can consume the exact token values. Keep both renderers readable with color removed.
