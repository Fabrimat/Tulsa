"""Tulsa face analyzer: video -> face tracks with one embedding each, as JSON on stdout.

Runs inside its own container with no network. Models (OpenCV Zoo, permissive licenses):
- YuNet face detector (MIT)
- SFace face recognizer (Apache-2.0), 128-dim embeddings

Logs go to stderr and never contain image data or embeddings.
"""
from __future__ import annotations

import argparse
import json
import sys

import cv2
import numpy as np

from tracker import Tracker

DETECTOR = "/models/face_detection_yunet_2023mar.onnx"
RECOGNIZER = "/models/face_recognition_sface_2021dec.onnx"


def log(msg: str) -> None:
    print(f"face-analyzer: {msg}", file=sys.stderr)


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("video")
    p.add_argument("--fps", type=float, default=1.0, help="frames analyzed per second of video")
    p.add_argument("--min-score", type=float, default=0.85, help="face detection confidence")
    p.add_argument("--min-size", type=int, default=40, help="smallest face side, pixels")
    p.add_argument("--max-width", type=int, default=960)
    p.add_argument("--min-frames", type=int, default=2)
    p.add_argument("--threshold", type=float, default=0.4)
    p.add_argument("--max-seconds", type=float, default=6 * 3600)
    a = p.parse_args()

    cap = cv2.VideoCapture(a.video)
    if not cap.isOpened():
        log("cannot open video")
        return 2
    video_fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
    step = max(1, round(video_fps / a.fps))
    detector = cv2.FaceDetectorYN.create(DETECTOR, "", (320, 320), a.min_score, 0.3, 5000)
    recognizer = cv2.FaceRecognizerSF.create(RECOGNIZER, "")
    tracker = Tracker(a.threshold)

    index = 0
    analyzed = 0
    faces_seen = 0
    while True:
        if not cap.grab():
            break
        t = index / video_fps
        if t > a.max_seconds:
            break
        if index % step == 0:
            ok, frame = cap.retrieve()
            if ok:
                h, w = frame.shape[:2]
                if w > a.max_width:
                    scale = a.max_width / w
                    frame = cv2.resize(frame, (a.max_width, int(h * scale)))
                    h, w = frame.shape[:2]
                detector.setInputSize((w, h))
                _, faces = detector.detect(frame)
                embeddings = []
                for face in faces if faces is not None else []:
                    if min(face[2], face[3]) < a.min_size:
                        continue
                    aligned = recognizer.alignCrop(frame, face)
                    embeddings.append(np.asarray(recognizer.feature(aligned)).reshape(-1))
                faces_seen += len(embeddings)
                tracker.add_frame(t, embeddings)
                analyzed += 1
        index += 1
    cap.release()

    tracks = tracker.result(min_frames=a.min_frames, frame_step=step / video_fps)
    log(f"analyzed {analyzed} frames, {faces_seen} faces, {len(tracks)} tracks")
    json.dump({"model": "opencv-zoo:yunet-2023mar+sface-2021dec", "tracks": tracks}, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main())
