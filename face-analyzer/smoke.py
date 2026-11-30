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
