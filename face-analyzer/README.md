# Tulsa face analyzer

A container that turns a video into face tracks: who-is-a-face-when, with one
embedding per track. It doesn't say who anyone is. Tulsa matches the
embeddings against the encrypted templates of people who were notified and
didn't opt out, then drops the rest.

- **Models:** from OpenCV Zoo, pinned by SHA-256 in the Dockerfile.
  - YuNet face detector, MIT.
  - SFace recognizer, Apache-2.0. Embeddings have 128 dimensions.
  - InsightFace models were not used: their weights are licensed for
    non-commercial research only.
- **Decoding:** `opencv-python-headless` bundles its own FFmpeg. Nothing is
  installed on the server's host.
- **How Tulsa runs it:** once per uploaded video (`DockerFaceAnalyzer`), with
  - `--network none`, `--read-only`, `--cap-drop ALL` and `no-new-privileges`;
  - CPU, memory and process limits;
  - the video bind-mounted read-only.

  The video never leaves the server. Only JSON comes back on stdout. Logs carry
  counts only.
- **Speed:** it analyzes `TULSA_FACE_FPS` frames per second of video (default
  1) and downsizes frames wider than 960 px.

## Build (on the server)

```sh
docker build -t tulsa-face-analyzer:0.1.0 face-analyzer
```

Then, in `~/.config/tulsa/env`:

```
TULSA_FACE_ANALYZER=docker
TULSA_FACE_IMAGE=tulsa-face-analyzer:0.1.0
```

`TULSA_TEMPLATE_KEY` must be set too.

## Test

```sh
docker run --rm --network none --read-only --tmpfs /tmp --entrypoint python tulsa-face-analyzer:0.1.0 -m pytest -q -p no:cacheprovider /app/test_tracker.py
docker run --rm --network none --read-only --tmpfs /tmp --entrypoint python tulsa-face-analyzer:0.1.0 /app/smoke.py
TULSA_FACE_IMAGE_TEST=tulsa-face-analyzer:0.1.0 pnpm vitest run test/docker-face-analyzer.test.ts
```

The tests use synthetic videos only. They haven't been run on footage with
real faces: try it on a first real meeting before relying on it.
