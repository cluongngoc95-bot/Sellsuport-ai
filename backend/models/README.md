# Local voice detector

- Model: Silero VAD v6.3, 16 kHz ONNX, MIT license.
- Upstream: https://github.com/snakers4/silero-vad
- File: `silero_vad.onnx`
- SHA-256: `f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31`

The model classifies speech locally. Groq Whisper receives only buffered speech
segments; no audio is sent to a separate VAD service.
