# Tulsa face analyzer. Built once on the server; Tulsa runs it per uploaded video with
# --network none, a read-only root filesystem and the video mounted read-only.
FROM python:3.12-slim

# Models from OpenCV Zoo, pinned by checksum. YuNet: MIT. SFace: Apache-2.0.
ADD --checksum=sha256:8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4 \
    https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx \
    /models/face_detection_yunet_2023mar.onnx
ADD --checksum=sha256:0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79 \
    https://github.com/opencv/opencv_zoo/raw/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx \
    /models/face_recognition_sface_2021dec.onnx

# opencv-python-headless bundles its own FFmpeg for decoding: nothing else to install.
RUN pip install --no-cache-dir opencv-python-headless==4.13.0.92 numpy==2.4.6 pytest==8.4.2 \
    && chmod -R a+r /models

WORKDIR /app
COPY tracker.py analyze.py test_tracker.py smoke.py /app/
USER 65534:65534
ENTRYPOINT ["python", "/app/analyze.py"]
