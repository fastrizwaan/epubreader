#!/usr/bin/env python3
import glob
import importlib.util
import os
import shutil
import sys
import time
import json
import tempfile
import threading
import subprocess
import wave
import xml.etree.ElementTree as ET
import re
from pathlib import Path
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout

import gi
gi.require_version("Gst", "1.0")
gi.require_version("GLib", "2.0")
from gi.repository import Gst, GLib
import urllib.request

# -------------------------
# Text preparation
# -------------------------
class SpeechError(Exception):
    """An error that makes it pointless to continue with other sentences."""

_CURRENCIES = {
    "$": ("dollar", "dollars", "cents"),
    "£": ("pound", "pounds", "pence"),
    "€": ("euro", "euros", "cents"),
}

def _expand_currency(match):
    symbol, amount, scale = match.groups()
    one, many, cents = _CURRENCIES[symbol]
    if scale:
        return f"{amount} {scale} {many}"
    whole, _, fraction = amount.partition(".")
    unit = one if whole == "1" else many
    if len(fraction) == 2:
        return f"{whole} {unit}" + (f" {int(fraction)} {cents}" if int(fraction) else "")
    return f"{amount} {unit}"

def _expand_time(match):
    hour, minute = match.groups()
    if minute == "00":
        return hour
    return f"{hour} oh {minute[1]}" if minute[0] == "0" else f"{hour} {minute}"

def normalize_text(text, english=True):
    """Clean text for synthesis, keeping the punctuation that shapes intonation."""
    # soft hyphens and zero-width characters occur inside words
    text = re.sub("[\u00ad\u200b-\u200d\u2060\ufeff]", "", text)
    text = re.sub("[\u2018\u2019\u201b\u02bc]", "'", text)
    text = re.sub(r"\s*(?:--+|\u2015)\s*", " \u2014 ", text)
    text = re.sub(r"\.\s?\.\s?\.", "\u2026", text)
    text = re.sub(r"\[\d+\]", "", text) # footnote references
    text = re.sub(r"[*_#|~^<>\\{}\u2022]+", " ", text)
    if english:
        text = re.sub(r"([$£€])\s?(\d+(?:,\d{3})*(?:\.\d+)?)(?:\s(hundred|thousand|million|billion|trillion)\b)?",
            _expand_currency, text)
        text = re.sub(r"\b([01]?\d|2[0-3]):([0-5]\d)\b(?!:)", _expand_time, text)
        text = re.sub(r"\b(\d{3,4})\s?\u2013\s?(\d{2,4})\b", r"\1 to \2", text)
    text = " ".join(text.split())
    return text if re.search(r"[^\W_]", text) else ""

# -------------------------
# TTSEngine (adapted from epubviewer.py)
# -------------------------
class TTSEngine:
    # Number of sentences to synthesize ahead, in this and in the next paragraph
    LOOKAHEAD = 4
    PREFETCH = 2
    CACHE_SIZE = 16

    # Seconds of silence after a sentence, and after the end of a paragraph
    SENTENCE_PAUSE = 0.25
    PARAGRAPH_PAUSE = 0.5

    PREFERRED_KOKORO_VOICE = "af_heart"
    # The first letter of a Kokoro voice is its language
    KOKORO_LANGS = {
        "a": "en-us", "b": "en-gb", "e": "es", "f": "fr-fr", "h": "hi",
        "i": "it", "j": "ja", "p": "pt-br", "z": "cmn",
    }

    def __init__(self, kokoro_model_path=None, voices_bin_path=None, piper_model_path=None):
        self._temp_dir = tempfile.TemporaryDirectory(prefix="epubreader-tts-")
        self.base_temp_dir = self._temp_dir.name
        self.kokoro = None
        self.player = None
        self.playback_finished = True
        self.should_stop = False
        self.current_thread = None
        self.paused = False
        self._resume_event = threading.Event()
        self._resume_event.set()
        self._tts_voice = self.PREFERRED_KOKORO_VOICE
        self._kokoro_voices = []
        self._tts_speed = 1.0
        self._download_lock = threading.Lock()

        # Synthesis runs in a single thread, as one inference already uses all
        # cores. Results are cached by their parameters, so that a paragraph
        # prepared in advance is ready when it's time to speak it.
        self._executor = ThreadPoolExecutor(max_workers=1)
        self._cache = OrderedDict()
        self._cache_lock = threading.Lock()
        self._prefetched = []
        self._generation = 0  # incremented by each speak()

        # Backends
        self._tts_backend = None
        self.PIPER_AVAILABLE = False
        self.piper_command = None
        self.piper_model_path = None
        self._piper_voice = (None, None)  # path, loaded voice
        self.Kokoro = None

        # Detect Kokoro
        try:
            from kokoro_onnx import Kokoro as _Kokoro
            self.Kokoro = _Kokoro
        except ImportError as e:
            print(f"DEBUG: Kokoro module not available: {e}", file=sys.stderr)

        self.piper_command = self._resolve_piper_command()
        self.piper_model_path = self._resolve_piper_model_path(piper_model_path)
        # Voices are downloaded on first use, so a local model isn't required
        self.PIPER_AVAILABLE = bool(self.piper_command)

        # Initialize GStreamer
        Gst.init(None)
        try:
            self.player = Gst.ElementFactory.make("playbin", "player")
            bus = self.player.get_bus()
            bus.add_signal_watch()
            bus.connect("message", self.on_gst_message)
            self.playback_finished = False
        except Exception as e:
            print(f"DEBUG: GStreamer init failed: {e}", file=sys.stderr)
            self.player = None

        # Initialize Kokoro
        if self.Kokoro:
            try:
                model_path, voices_path = self._resolve_kokoro_assets(kokoro_model_path, voices_bin_path)
                if model_path and voices_path:
                    self.kokoro = self.Kokoro(model_path, voices_path)
                    self._kokoro_voices = self._load_kokoro_voices()
                    if self._kokoro_voices and self._tts_voice not in self._kokoro_voices:
                        self._tts_voice = self._kokoro_voices[0]
                else:
                    print("DEBUG: Kokoro models not found", file=sys.stderr)
            except Exception as e:
                print(f"DEBUG: Kokoro init failed: {e}", file=sys.stderr)
                self.kokoro = None

        # Select backend (priority: Kokoro > Piper)
        if self.kokoro:
            self._tts_backend = "kokoro"
        elif self.PIPER_AVAILABLE:
            self._tts_backend = "piper"

    @staticmethod
    def _first_existing_file(paths):
        for path in paths:
            if not path:
                continue
            expanded = os.path.expanduser(os.path.expandvars(str(path)))
            if os.path.isfile(expanded):
                return expanded
        return None

    @staticmethod
    def _first_glob_match(patterns):
        for pattern in patterns:
            expanded = os.path.expanduser(os.path.expandvars(pattern))
            for match in sorted(glob.glob(expanded, recursive=True)):
                if os.path.isfile(match):
                    return match
        return None

    def _resolve_piper_command(self):
        candidates = []
        if importlib.util.find_spec("piper") is not None:
            candidates.append([sys.executable, "-m", "piper"])
        piper_bin = shutil.which("piper")
        if piper_bin:
            candidates.append([piper_bin])

        for candidate in candidates:
            try:
                result = subprocess.run(
                    [*candidate, "--help"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    check=False,
                )
                if result.returncode == 0:
                    return candidate
            except OSError:
                continue
        return None

    def _resolve_piper_model_path(self, explicit_path):
        home = Path.home()
        direct_candidates = [
            explicit_path,
            os.environ.get("PIPER_MODEL_PATH"),
            "/app/share/piper/en_US-libritts-high.onnx",
            "/usr/share/piper/en_US-libritts-high.onnx",
            home / "Downloads/en_US-libritts-high.onnx",
            home / ".local/share/piper/en_US-libritts-high.onnx",
        ]
        model = self._first_existing_file(direct_candidates)
        if model:
            return model

        return self._first_glob_match([
            "/app/share/piper/*.onnx",
            "/app/share/piper/voices/**/*.onnx",
            "/usr/share/piper/*.onnx",
            "/usr/share/piper/voices/**/*.onnx",
            "/home/*/Downloads/*.onnx",
            "/var/home/*/Downloads/*.onnx",
            str(home / ".local/share/piper/*.onnx"),
            str(home / ".local/share/piper/voices/**/*.onnx"),
            str(home / "Downloads/*.onnx"),
        ])

    def _resolve_kokoro_assets(self, explicit_model, explicit_voices):
        home = Path.home()
        script_dir = Path(__file__).resolve().parent

        model_candidates = [
            explicit_model,
            os.environ.get("KOKORO_ONNX_PATH"),
            "/app/share/kokoro-models/kokoro-v1.0.onnx",
            "/usr/share/kokoro-models/kokoro-v1.0.onnx",
            home / ".local/share/kokoro-models/kokoro-v1.0.onnx",
            home / "Downloads/kokoro-v1.0.onnx",
            script_dir / "kokoro-v1.0.onnx",
            Path.cwd() / "kokoro-v1.0.onnx",
        ]
        voices_candidates = [
            explicit_voices,
            os.environ.get("KOKORO_VOICES_PATH"),
            "/app/share/kokoro-models/voices-v1.0.bin",
            "/usr/share/kokoro-models/voices-v1.0.bin",
            home / ".local/share/kokoro-models/voices-v1.0.bin",
            home / "Downloads/voices-v1.0.bin",
            script_dir / "voices-v1.0.bin",
            Path.cwd() / "voices-v1.0.bin",
        ]

        model_path = self._first_existing_file(model_candidates)
        voices_path = self._first_existing_file(voices_candidates)

        if model_path and not voices_path:
            sibling = Path(model_path).with_name("voices-v1.0.bin")
            voices_path = self._first_existing_file([sibling])

        if not model_path:
            model_path = self._first_glob_match([
                "/app/share/kokoro-models/*.onnx",
                "/usr/share/kokoro-models/*.onnx",
                "/home/*/Downloads/kokoro*.onnx",
                "/var/home/*/Downloads/kokoro*.onnx",
                str(home / ".local/share/kokoro-models/*.onnx"),
                str(home / "Downloads/kokoro*.onnx"),
            ])
        if not voices_path:
            voices_path = self._first_glob_match([
                "/app/share/kokoro-models/*.bin",
                "/usr/share/kokoro-models/*.bin",
                "/home/*/Downloads/voices*.bin",
                "/var/home/*/Downloads/voices*.bin",
                str(home / ".local/share/kokoro-models/*.bin"),
                str(home / "Downloads/voices*.bin"),
            ])

        return model_path, voices_path

    def available_backends(self):
        backends = []
        if self.kokoro:
            backends.append("kokoro")
        if self.PIPER_AVAILABLE:
            backends.append("piper")
        return backends

    def set_backend(self, backend):
        backend = (backend or "").strip().lower()
        self._prefetched = []
        self._trim_cache()
        if backend == "kokoro" and self.kokoro:
            self._tts_backend = "kokoro"
            return True
        if backend == "piper" and self.PIPER_AVAILABLE:
            self._tts_backend = "piper"
            return True
        return False

    def list_voices(self):
        if self._tts_backend == "kokoro" and self.kokoro:
            try:
                return self._load_kokoro_voices()
            except Exception as e:
                print(f"DEBUG: Failed to list Kokoro voices: {e}", file=sys.stderr)
                return ["af_sarah", "af_nicole", "af_sky", "am_adam", "bf_emma", "bf_isabella", "bm_george", "bm_lewis"]
        if self._tts_backend == "piper" and self.PIPER_AVAILABLE:
            return self._load_piper_voices()
        return []

    def _load_kokoro_voices(self):
        if not self.kokoro:
            return []
        if not self._kokoro_voices:
            self._kokoro_voices = sorted(self.kokoro.get_voices(),
                key=lambda x: (x != self.PREFERRED_KOKORO_VOICE, x))
        return self._kokoro_voices

    def _resolve_kokoro_voice(self, voice):
        voices = self._load_kokoro_voices()
        if not voices:
            return voice or "af_sarah"
        if voice in voices:
            return voice
        return voices[0]

    def _load_piper_voices(self):
        voices = [
            "en_US-lessac-medium",
            "en_US-ryan-medium",
            "en_GB-alan-medium",
            "en_US-libritts-high"
        ]
        
        # Add any locally downloaded voices
        piper_dir = os.path.join(GLib.get_user_data_dir(), "piper_models")
        if os.path.exists(piper_dir):
            for f in os.listdir(piper_dir):
                if f.endswith(".onnx"):
                    name = f[:-5]
                    if name not in voices:
                        voices.append(name)
                        
        return voices

    def _download_piper_voice(self, model_name):
        with self._download_lock:
            piper_dir = os.path.join(GLib.get_user_data_dir(), "piper_models")
            os.makedirs(piper_dir, exist_ok=True)
            
            model_onnx = os.path.join(piper_dir, f"{model_name}.onnx")
            model_json = os.path.join(piper_dir, f"{model_name}.onnx.json")
            
            if os.path.exists(model_onnx) and os.path.exists(model_json):
                return model_onnx
                
            print(f"DEBUG: Downloading Piper model {model_name}...", file=sys.stderr)
            try:
                voice_parts = model_name.split('-')
                if len(voice_parts) >= 3:
                    lang = voice_parts[0]
                    speaker = voice_parts[1]
                    quality = voice_parts[2]
                else:
                    lang = "en_US"
                    speaker = "libritts"
                    quality = "high"
                    
                base_url = f"https://huggingface.co/rhasspy/piper-voices/resolve/main/{lang.split('_')[0]}/{lang}/{speaker}/{quality}/"
                
                urllib.request.urlretrieve(base_url + f"{model_name}.onnx", model_onnx)
                urllib.request.urlretrieve(base_url + f"{model_name}.onnx.json", model_json)
                print(f"DEBUG: Piper model downloaded to {model_onnx}", file=sys.stderr)
                return model_onnx
            except Exception as e:
                print(f"DEBUG: Error downloading Piper model: {e}", file=sys.stderr)
                # Ensure we don't leave partial files that would block future downloads
                if os.path.exists(model_onnx):
                    try: os.remove(model_onnx)
                    except: pass
                if os.path.exists(model_json):
                    try: os.remove(model_json)
                    except: pass
                return None

    def on_gst_message(self, bus, message):
        t = message.type
        if t == Gst.MessageType.EOS:
            if self.player:
                self.player.set_state(Gst.State.NULL)
            self.playback_finished = True
        elif t == Gst.MessageType.ERROR:
            if self.player:
                self.player.set_state(Gst.State.NULL)
            err, debug = message.parse_error()
            print(f"DEBUG: GStreamer error: {err}, {debug}", file=sys.stderr)
            self.playback_finished = True

    def synthesize_sentence(self, sentence, voice=None, speed=1.0, lang=None, pause=SENTENCE_PAUSE):
        """
        Synthesize a single sentence and return the path to the temporary WAV file,
        or None if there is nothing to say.
        """
        kokoro = self._tts_backend == "kokoro" and self.kokoro
        if kokoro:
            voice = self._resolve_kokoro_voice(voice)
            lang = lang or self.KOKORO_LANGS.get(voice[0], "en-us")
        elif not voice or voice == "piper":
            voice = "en_US-lessac-medium"
        text = normalize_text(sentence or "", (lang or voice).lower().startswith("en"))
        if not text:
            return None
        speed = min(2.0, max(0.5, speed))

        import soundfile as sf
        fd, out_wav = tempfile.mkstemp(prefix="tts_", suffix=".wav", dir=self.base_temp_dir)
        os.close(fd)
        try:
            if kokoro:
                samples, sample_rate = self.kokoro.create(text, voice=voice, speed=speed, lang=lang)
            elif self._tts_backend == "piper" and self.PIPER_AVAILABLE:
                model_path = self._download_piper_voice(voice) or self.piper_model_path
                if not model_path:
                    raise SpeechError(f"Could not download Piper voice {voice}")
                self._run_piper(text, str(model_path), 1 / speed, out_wav)
                samples, sample_rate = sf.read(out_wav, dtype="float32")
            else:
                raise SpeechError("No speech engine is available")
            sf.write(out_wav, self._set_pause(samples, sample_rate, pause), sample_rate)
            return out_wav
        except Exception as e:
            os.remove(out_wav)
            if isinstance(e, SpeechError):
                raise
            detail = getattr(e, "stderr", None)
            print(f"DEBUG: TTS synthesis error: {detail.decode(errors='ignore') if detail else e}", file=sys.stderr)
            return None

    def _run_piper(self, text, model_path, length_scale, out_wav):
        try:
            from piper import PiperVoice, SynthesisConfig
        except ImportError:
            subprocess.run(
                [
                    *self.piper_command,
                    "--model", model_path,
                    "--length_scale", str(length_scale),
                    "--output_file", out_wav,
                ],
                input=text.encode("utf-8"),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                check=True,
            )
            return
        # Loading a voice takes much longer than speaking a sentence
        if self._piper_voice[0] != model_path:
            self._piper_voice = (model_path, PiperVoice.load(model_path))
        with wave.open(out_wav, "wb") as f:
            self._piper_voice[1].synthesize_wav(text, f,
                syn_config=SynthesisConfig(length_scale=length_scale))

    @staticmethod
    def _set_pause(samples, sample_rate, pause):
        """Replace the silence around the speech, which varies a lot, with a fixed pause."""
        import numpy as np
        loud = np.flatnonzero(np.abs(samples) > 0.004)
        if len(loud):
            margin = int(0.04 * sample_rate)
            samples = samples[max(0, loud[0] - margin):loud[-1] + margin]
        return np.concatenate([samples, np.zeros(int(pause * sample_rate), dtype=samples.dtype)])

    def _request(self, key):
        """Get the future for the audio, starting synthesis if it's not in the cache."""
        with self._cache_lock:
            future = self._cache.get(key)
            if not future or future.cancelled() or future.done() and future.exception():
                backend, *args = key
                future = self._executor.submit(self.synthesize_sentence, *args)
                self._cache[key] = future
            self._cache.move_to_end(key)
            return future

    def _trim_cache(self, keep=()):
        """Cancel synthesis that's no longer needed, and delete the oldest audio files."""
        with self._cache_lock:
            for key, future in list(self._cache.items()):
                if key in keep:
                    continue
                if future.cancel() or future.done() and (
                        future.exception() or not future.result()):
                    del self._cache[key]
                elif future.done() and len(self._cache) > self.CACHE_SIZE:
                    del self._cache[key]
                    try: os.remove(future.result())
                    except OSError: pass

    def parse_ssml(self, ssml_string):
        """Parse SSML and return list of {text, sid}"""
        try:
            root = ET.fromstring(ssml_string)
        except ET.ParseError as e:
            print(f"DEBUG: Invalid SSML: {e}", file=sys.stderr)
            return [{"text": re.sub(r"<[^>]*>", "", ssml_string), "sid": None}]

        # A sentence is everything between two marks. It can span many nodes,
        # as when a word is emphasized, and must not be split up.
        sentences = [{"text": "", "sid": None}]
        def walk(node):
            tag = node.tag.split("}")[-1]
            if tag == "mark":
                sentences.append({"text": "", "sid": node.get("name")})
            elif tag == "break":
                sentences[-1]["text"] += " "
            sentences[-1]["text"] += node.text or ""
            for child in node:
                walk(child)
                sentences[-1]["text"] += child.tail or ""
        walk(root)
        return [s for s in sentences if s["text"].strip()]

    def _prepare(self, input_data, voice, speed, lang):
        """Return a list of (sid, text, key), where key identifies the audio"""
        if isinstance(input_data, str) and input_data.strip().startswith("<speak"):
            sentences = self.parse_ssml(input_data)
        elif isinstance(input_data, list):
            sentences = [s if isinstance(s, dict) else {"text": str(s)} for s in input_data]
        else:
            sentences = [{"text": str(input_data or "")}]
        last = len(sentences) - 1
        return [(s.get("sid"), s.get("text"), (
            self._tts_backend, s.get("text"), voice, speed, lang,
            self.PARAGRAPH_PAUSE if i == last else self.SENTENCE_PAUSE,
        )) for i, s in enumerate(sentences)]

    def speak(self, input_data, voice=None, speed=1.0, lang=None, prefetch=None, speak_id=None):
        """
        Speak the input. `prefetch` is what will likely be spoken after it; it's
        synthesized in advance so that there's no gap between the two.
        """
        self.stop()
        self.should_stop = False
        self.paused = False
        self._resume_event.set()
        self._generation += 1
        generation = self._generation

        items = self._prepare(input_data, voice, speed, lang)
        upcoming = [key for _, _, key in self._prepare(prefetch, voice, speed, lang)[:self.PREFETCH]] \
            if prefetch else []
        self._prefetched = upcoming

        def cancelled():
            # A slow download can outlive stop(); don't let its thread continue
            # once a newer speak() has taken over
            return self.should_stop or generation != self._generation

        def emit(event, data):
            send_event(event, {**data, "id": speak_id})

        def play(audio_file):
            """Return whether the file has been played to its end"""
            self.playback_finished = False
            self.player.set_property("uri", Path(audio_file).as_uri())
            self.player.set_state(Gst.State.PLAYING)
            while not self.playback_finished:
                if cancelled() or self.paused:
                    return False
                time.sleep(0.01)
            return True

        def playback_thread():
            index = 0
            while index < len(items):
                sid, text, key = items[index]
                if cancelled(): return

                keys = [key for _, _, key in items[index:index + self.LOOKAHEAD]]
                if index + self.LOOKAHEAD >= len(items):
                    keys += upcoming
                self._trim_cache(keys)
                future = [self._request(key) for key in keys][0]

                emit("highlight", {"idx": index, "sid": sid, "text": text})

                while self.paused and not cancelled():
                    self._resume_event.wait(0.1)

                while not cancelled():
                    try:
                        audio_file = future.result(timeout=0.05)
                        break
                    except FutureTimeout:
                        continue
                    except Exception as e:
                        if not cancelled():
                            emit("error", {"message": str(e)})
                        return
                if cancelled(): return

                if audio_file and self.player and not play(audio_file):
                    continue # paused, in which case repeat the sentence, or cancelled
                index += 1
            # Only when everything has been spoken, and not when stopped
            emit("finished", {})

        self.current_thread = threading.Thread(target=playback_thread, daemon=True)
        self.current_thread.start()

    def pause(self):
        self.paused = True
        self._resume_event.clear()
        if self.player: self.player.set_state(Gst.State.NULL)

    def resume(self):
        self.paused = False
        self._resume_event.set()

    def stop(self):
        self.should_stop = True
        self._resume_event.set()
        if self.current_thread: self.current_thread.join(1.0)
        if self.player: self.player.set_state(Gst.State.NULL)
        self._trim_cache(self._prefetched)

# -------------------------
# Communication Helpers
# -------------------------
def send_event(event_type, data):
    print(json.dumps({"event": event_type, "data": data}))
    sys.stdout.flush()

def main_loop():
    engine = TTSEngine()
    
    # Run a GLib MainLoop in a separate thread for GStreamer bus messages
    loop = GLib.MainLoop()
    threading.Thread(target=loop.run, daemon=True).start()

    print(json.dumps({
        "event": "ready",
        "backend": engine._tts_backend,
        "backends": engine.available_backends(),
    }))
    sys.stdout.flush()

    for line in sys.stdin:
        try:
            msg = json.loads(line)
            cmd = msg.get("command")
            if cmd == "speak":
                engine.speak(
                    msg.get("text") or msg.get("sentences") or msg.get("ssml"),
                    voice=msg.get("voice"),
                    speed=msg.get("speed", 1.0),
                    lang=msg.get("lang"),
                    prefetch=msg.get("prefetch"),
                    speak_id=msg.get("id"),
                )
            elif cmd == "pause":
                engine.pause()
            elif cmd == "resume":
                engine.resume()
            elif cmd == "stop":
                engine.stop()
            elif cmd == "set_speed":
                engine._tts_speed = msg.get("speed", 1.0)
            elif cmd == "set_backend":
                engine.set_backend(msg.get("backend", "kokoro"))
            elif cmd == "list_voices":
                send_event("voices", {"voices": engine.list_voices()})
            elif cmd == "quit":
                engine.stop()
                break
        except Exception as e:
            print(f"DEBUG: Command error: {e}", file=sys.stderr)

if __name__ == "__main__":
    try:
        main_loop()
    except KeyboardInterrupt:
        # Ctrl+C in the terminal also reaches this process
        pass
