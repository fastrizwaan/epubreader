#!/usr/bin/env python3
from setuptools import setup


setup(
    name="epubreader-tts",
    version="3.3.0",
    description="Python TTS runtime dependencies for ePubReader",
    python_requires=">=3.10",
    py_modules=["tts_service"],
    package_dir={"": "src"},
    install_requires=[
        "kokoro-onnx>=0.4.9",
        "piper-tts>=1.3.0",
        "soundfile>=0.13.1",
    ],
    entry_points={
        "console_scripts": [
            "epubreader-tts-service=tts_service:main_loop",
        ],
    },
)
