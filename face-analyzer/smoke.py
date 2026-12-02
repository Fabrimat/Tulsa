"""Container self-test: a synthetic video with no faces must give zero tracks."""
import json
import subprocess
import sys

import cv2
import numpy as np

path = "/tmp/smoke.mp4"
out = cv2.VideoWriter(path, cv2.VideoWriter_fourcc(*"mp4v"), 10, (320, 240))
for i in range(40):
    frame = np.full((240, 320, 3), (i * 5) % 255, dtype=np.uint8)
    cv2.rectangle(frame, (20 + i, 40), (120 + i, 140), (0, 128, 255), -1)
    out.write(frame)
out.release()
res = subprocess.run([sys.executable, "/app/analyze.py", path, "--fps", "5"], capture_output=True, text=True, check=True)
data = json.loads(res.stdout)
assert data["tracks"] == [], data
print("smoke ok:", res.stderr.strip())

# Live mode: a directory of still frames (still no faces) gives zero tracks too.
import os
os.makedirs("/tmp/frames", exist_ok=True)
for ms in (0, 5000, 10000):
    cv2.imwrite(f"/tmp/frames/frame-{ms}.jpg", np.full((240, 320, 3), 90, dtype=np.uint8))
res = subprocess.run([sys.executable, "/app/analyze.py", "/tmp/frames", "--frames"], capture_output=True, text=True, check=True)
assert json.loads(res.stdout)["tracks"] == [], res.stdout
print("smoke frames ok:", res.stderr.strip())
