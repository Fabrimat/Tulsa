import numpy as np

from tracker import Tracker

A = np.array([1.0, 0.0, 0.0])
B = np.array([0.0, 1.0, 0.0])


def test_same_face_forms_one_track():
    t = Tracker(0.4)
    for s in range(5):
        t.add_frame(float(s), [A + np.array([0.0, 0.05 * s, 0.0])])
    r = t.result(min_frames=2)
    assert [x["track"] for x in r] == ["F1"]
    assert r[0]["start"] == 0.0 and r[0]["end"] == 5.0 and r[0]["frames"] == 5


def test_two_faces_in_one_frame_never_share_a_track():
    t = Tracker(0.4)
    t.add_frame(0.0, [A, A * 0.99])
    t.add_frame(1.0, [A, B])
    assert len(t.tracks) == 3


def test_short_tracks_are_dropped_and_relabelled():
    t = Tracker(0.4)
    t.add_frame(0.0, [B])
    t.add_frame(1.0, [A])
    t.add_frame(2.0, [A])
    r = t.result(min_frames=2)
    assert [(x["track"], x["frames"]) for x in r] == [("F1", 2)]
    assert abs(np.linalg.norm(r[0]["embedding"]) - 1.0) < 1e-6
