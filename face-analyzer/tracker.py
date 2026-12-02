"""Groups per-frame face embeddings into tracks. numpy only, so it is unit-tested without OpenCV."""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np


def normalize(v: np.ndarray) -> np.ndarray:
    n = float(np.linalg.norm(v))
    return v / n if n > 0 else v


@dataclass
class Track:
    label: str
    start: float
    end: float
    total: np.ndarray
    frames: int = 1
    sightings: list[float] = field(default_factory=list)

    @property
    def mean(self) -> np.ndarray:
        return normalize(self.total)


class Tracker:
    """Greedy online tracker: a face joins the most similar track (cosine >= threshold) that has
    no face yet in this frame, otherwise it starts a new track. SFace's same-person cosine is
    about 0.36, so the default 0.4 errs toward splitting rather than merging two people."""

    def __init__(self, threshold: float = 0.4) -> None:
        self.threshold = threshold
        self.tracks: list[Track] = []

    def add_frame(self, t: float, embeddings: list[np.ndarray]) -> None:
        taken: set[int] = set()
        for e in embeddings:
            e = normalize(np.asarray(e, dtype=np.float64))
            best, best_score = -1, self.threshold
            for i, tr in enumerate(self.tracks):
                if i in taken:
                    continue
                score = float(np.dot(tr.mean, e))
                if score >= best_score:
                    best, best_score = i, score
            if best >= 0:
                tr = self.tracks[best]
                tr.total = tr.total + e
                tr.frames += 1
                tr.end = t
                taken.add(best)
            else:
                self.tracks.append(Track(label=f"F{len(self.tracks) + 1}", start=t, end=t, total=e.copy()))
                taken.add(len(self.tracks) - 1)

    def result(self, min_frames: int = 2, frame_step: float = 1.0) -> list[dict]:
        """Tracks seen in at least `min_frames` sampled frames, relabelled F1.. in order."""
        kept = [tr for tr in self.tracks if tr.frames >= min_frames]
        return [
            {
                "track": f"F{i + 1}",
                "start": round(tr.start, 3),
                # A sighting covers the time until the next sampled frame.
                "end": round(tr.end + frame_step, 3),
                "frames": tr.frames,
                "embedding": [round(float(x), 6) for x in tr.mean],
            }
            for i, tr in enumerate(kept)
        ]
