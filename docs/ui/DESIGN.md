# Orbit

Orbit gives each voice a personal glyph made from rotated ellipses. A large ring outlines active glyphs. A smaller ring measures talk share against included speaker time. Numeric percentages complement the arcs; a dot and the word Speaking complement the active color. Distinguish machine identification confidence from talk share and from human corrections.

In dark mode, indigo surfaces carry bright green live signals and violet topic chips. Light mode uses a lavender field, white tiles and indigo rings and signal text. Light active tiles have a lavender halo. A small desaturated emerald dot marks live activity. The shared palette and system sans, spacing, radius and motion tokens live in `plugin/src/score.ts`. Preserve the system's reduced-motion preference. Use static rings for playback, never blinking.

Keep the latest phrase on one line with the full phrase available in the transcript or its tooltip. Give icon actions a plain-language accessible name and tooltip. Each tile groups identity, metrics, speech, topics and actions in that reading order. Excluded tiles carry only an anonymous identity and exclusion state. Sort explicitly by detection order, talk time or recency. The larger rooms use a denser grid with the same controls.

Synthetic room snapshots include active speakers, simulated confidence and voice-attributed topics and action items. Production labels must reflect the provider's actual capabilities.
