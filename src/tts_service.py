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
import xml.etree.ElementTree as ET
import re
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor

import gi
gi.require_version("Gst", "1.0")
gi.require_version("GLib", "2.0")
from gi.repository import Gst, GLib
import urllib.request

# -------------------------
# TTSEngine (adapted from epubviewer.py)
# -------------------------
class TTSEngine:
    def __init__(self, kokoro_model_path=None, voices_bin_path=None, piper_model_path=None):
        self.base_temp_dir = tempfile.gettempdir()
        self.kokoro = None
        self.player = None
        self.playback_finished = True
        self.is_playing_flag = False
        self.should_stop = False
        self.current_thread = None
        self.paused = False
        self._resume_event = threading.Event()
        self._resume_event.set()
        self._tts_sentences = []
        self._tts_sids = []
        self._tts_voice = "af_sarah"
        self._kokoro_voices = []
        self._tts_speed = 1.0
        self._tts_lang = "en-us"
        self._current_play_index = 0
        self._audio_files = {}
        self._audio_lock = threading.Lock()
        self._download_lock = threading.Lock()
        
        # Parallel synthesis control
        self.SYNTHESIS_BUFFER_SIZE = 5
        self.MAX_PARALLEL_WORKERS = 2
        self._synthesis_thread = None
        self._synthesis_stop = threading.Event()
        self._executor = None
        self._active_futures = {}

        # Backends
        self._tts_backend = None
        self.PIPER_AVAILABLE = False
        self.piper_command = None
        self.piper_model_path = None
        self.Kokoro = None

        # Detect Kokoro
        try:
            from kokoro_onnx import Kokoro as _Kokoro
            self.Kokoro = _Kokoro
        except ImportError as e:
            print(f"DEBUG: Kokoro module not available: {e}", file=sys.stderr)

        self.piper_command = self._resolve_piper_command()
        self.piper_model_path = self._resolve_piper_model_path(piper_model_path)
        self.PIPER_AVAILABLE = bool(self.piper_command and self.piper_model_path)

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
            self._kokoro_voices = sorted(self.kokoro.get_voices())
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

    def synthesize_sentence(self, sentence, voice="af_sarah", speed=1.0, lang="en-us"):
        """
        Synthesize a single sentence and return the path to the temporary WAV file.
        Uses the selected backend (Kokoro or Piper).
        """
        if not sentence or not sentence.strip():
            return None

        import re
        # Clean text for better synthesis, remove newlines to prevent backend errors
        clean_text = sentence.strip()
        clean_text = re.sub(r'[^\w\s\.,!?\-\'"]', ' ', clean_text)
        clean_text = ' '.join(clean_text.split())
        if not clean_text:
            return None

        base = self.base_temp_dir
        os.makedirs(base, exist_ok=True)
        out_wav = tempfile.NamedTemporaryFile(prefix="tts_", suffix=".wav", delete=False, dir=base).name

        try:
            # --------------------------------------------------
            # Kokoro backend
            # --------------------------------------------------
            if self._tts_backend == "kokoro" and self.kokoro:
                voice = self._resolve_kokoro_voice(voice)
                samples, sample_rate = self.kokoro.create(clean_text, voice=voice, speed=speed, lang=lang)
                import soundfile as sf
                
                # Write the file
                sf.write(out_wav, samples, sample_rate)
                
                # FIX: Ensure file is fully written and flushed
                try:
                    # Force flush to disk
                    with open(out_wav, 'r+b') as f:
                        f.flush()
                        os.fsync(f.fileno())
                    
                    # Verify file is complete by reading it back
                    time.sleep(0.05)  # Brief pause
                    test_data, test_sr = sf.read(out_wav)
                    if len(test_data) < len(samples) * 0.9:  # Check if at least 90% present
                        print(f"DEBUG: Audio file may be incomplete, waiting...", file=sys.stderr)
                        time.sleep(0.1)
                except Exception as e:
                    print(f"DEBUG: Could not verify audio file: {e}", file=sys.stderr)
                    time.sleep(0.1)  # Safety delay
                
                return out_wav

            # --------------------------------------------------
            # Piper backend
            # --------------------------------------------------
            elif self._tts_backend == "piper" and self.PIPER_AVAILABLE:
                # Use default voice if "piper" or non-existent is provided
                if voice == "piper":
                    voice = "en_US-lessac-medium"
                
                # Fetch/download model if needed
                model_path = self._download_piper_voice(voice)
                if not model_path:
                    # Fallback to existing logic if download fails but we have a predefined path
                    model_path = self.piper_model_path
                    if not model_path:
                        print("DEBUG: Piper model path missing and download failed.", file=sys.stderr)
                        return None
                        
                cmd = [
                    *self.piper_command,
                    "--model", str(model_path),
                    "--length_scale", str(max(0.1, 2.0 - speed)), # Approximation for speed mapping
                    "--output_file", out_wav,
                ]
                try:
                    result = subprocess.run(
                        cmd,
                        input=clean_text.encode("utf-8"),
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        check=True,
                    )
                    
                    # CRITICAL: Wait for Piper to fully complete
                    time.sleep(0.12)  # Increased delay
                    
                    if os.path.exists(out_wav) and os.path.getsize(out_wav) > 0:
                        # Validate WAV file structure
                        try:
                            import wave
                            with wave.open(out_wav, 'rb') as wav:
                                nframes = wav.getnframes()
                                if nframes == 0:
                                    print(f"DEBUG: WAV has 0 frames, skipping", file=sys.stderr)
                                    return None
                                # print(f"DEBUG: Piper OK: {nframes} frames", file=sys.stderr)
                        except Exception as e:
                            print(f"DEBUG: WAV validation failed: {e}", file=sys.stderr)
                            return None
                        
                        # Force flush
                        try:
                            with open(out_wav, 'r+b') as f:
                                f.flush()
                                os.fsync(f.fileno())
                        except Exception:
                            pass
                        
                        time.sleep(0.1)  # Extra safety
                        return out_wav
                    else:
                        print(f"DEBUG: Piper produced no output file: {out_wav}", file=sys.stderr)
                        if result.stderr:
                            print(result.stderr.decode(errors="ignore"), file=sys.stderr)
                        return None
                except subprocess.CalledProcessError as e:
                    print(f"DEBUG: Piper synthesis failed: {e.stderr.decode(errors='ignore')}", file=sys.stderr)
                    return None

            # --------------------------------------------------
            # No valid backend
            # --------------------------------------------------
            else:
                print("DEBUG: No valid TTS backend for synthesis.", file=sys.stderr)
                return None

        except Exception as e:
            print(f"DEBUG: TTS synthesis error: {e}", file=sys.stderr)
        return None

    def _synthesize_with_index(self, idx, sentence, voice, speed, lang):
        """
        Wrapper for synthesize_sentence that includes the index.
        Used by parallel synthesis to track which sentence is being synthesized.
        """
        try:
            audio_file = self.synthesize_sentence(sentence, voice, speed, lang)
            return (idx, audio_file)
        except Exception as e:
            print(f"DEBUG: Parallel synthesis failed for idx {idx}: {e}", file=sys.stderr)
            return (idx, None)

    def _parallel_synthesis_worker(self):
        """
        Continuously synthesizes sentences in parallel using a thread pool.
        Maintains a buffer of SYNTHESIS_BUFFER_SIZE sentences ahead.
        """
        try:
            # Create thread pool executor
            self._executor = ThreadPoolExecutor(max_workers=self.MAX_PARALLEL_WORKERS)
            
            while not self._synthesis_stop.is_set() and not self.should_stop:
                current_idx = self._current_play_index
                
                # Determine which sentences need synthesis
                sentences_to_synthesize = []
                with self._audio_lock:
                    for offset in range(self.SYNTHESIS_BUFFER_SIZE):
                        idx = current_idx + offset
                        if idx >= len(self._tts_sentences):
                            break
                        # Only synthesize if not already done and not currently being synthesized
                        if idx not in self._audio_files and idx not in self._active_futures:
                            sentences_to_synthesize.append(idx)
                
                # Submit synthesis tasks in parallel
                for idx in sentences_to_synthesize:
                    if self._synthesis_stop.is_set() or self.should_stop:
                        break
                    
                    # Submit to thread pool
                    future = self._executor.submit(
                        self._synthesize_with_index,
                        idx,
                        self._tts_sentences[idx],
                        self._tts_voice,
                        self._tts_speed,
                        self._tts_lang
                    )
                    self._active_futures[idx] = future
                
                # Check for completed synthesis tasks
                completed_indices = []
                for idx, future in list(self._active_futures.items()):
                    if future.done():
                        try:
                            result_idx, audio_file = future.result(timeout=0.1)
                            if audio_file:
                                with self._audio_lock:
                                    self._audio_files[result_idx] = audio_file
                        except Exception as e:
                            print(f"DEBUG: Failed to get result for idx {idx}: {e}", file=sys.stderr)
                        completed_indices.append(idx)
                
                # Remove completed futures
                for idx in completed_indices:
                    del self._active_futures[idx]
                
                # Brief sleep to avoid busy-waiting
                time.sleep(0.05)
                
        except Exception as e:
            print(f"DEBUG: Parallel synthesis worker: {e}", file=sys.stderr)
        finally:
            # Shutdown thread pool
            if self._executor:
                self._executor.shutdown(wait=True, cancel_futures=True)

    def parse_ssml(self, ssml_string):
        """Parse SSML and return list of {text, sid}"""
        try:
            # Handle possible namespace issues
            ssml_string = ssml_string.replace('xmlns="http://www.w3.org/2001/10/synthesis"', '')
            import xml.etree.ElementTree as ET
            root = ET.fromstring(ssml_string)
            sentences = []
            
            latest_sid = [None]
            
            def walk(node):
                if node.tag == "mark":
                    latest_sid[0] = node.get("name")
                    
                if node.text:
                    text = node.text.strip()
                    if text:
                        sentences.append({"text": text, "sid": latest_sid[0]})
                
                for child in node:
                    walk(child)
                    
                if node.tail:
                    text = node.tail.strip()
                    if text:
                        sentences.append({"text": text, "sid": latest_sid[0]})

            walk(root)
            return sentences
        except Exception as e:
            # If not valid XML, try a simple regex to extract text and marks
            # This is a fallback for simple SSML or plain text
            return [{"text": ssml_string, "sid": None}]

    def speak(self, input_data, voice="af_sarah", speed=1.0, lang="en-us"):
        self.stop()
        self.should_stop = False
        self.paused = False
        self._resume_event.set()
        
        if isinstance(input_data, str) and input_data.strip().startswith("<speak"):
            sentences_with_meta = self.parse_ssml(input_data)
        elif isinstance(input_data, list):
            sentences_with_meta = input_data
        else:
            sentences_with_meta = [{"text": str(input_data), "sid": None}]

        self._tts_sentences = []
        self._tts_sids = []
        for s in sentences_with_meta:
            if isinstance(s, dict):
                self._tts_sids.append(s.get("sid"))
                self._tts_sentences.append(s.get("text"))
            else:
                self._tts_sids.append(None)
                self._tts_sentences.append(str(s))

        if self._tts_backend == "kokoro" and self.kokoro:
            self._tts_voice = self._resolve_kokoro_voice(voice)
        else:
            self._tts_voice = voice
        self._tts_speed = speed
        self._tts_lang = lang
        self._current_play_index = 0
        self._audio_files = {}
        self._synthesis_stop.clear()

        def playback_thread():
            self._synthesis_thread = threading.Thread(target=self._parallel_synthesis_worker, daemon=True)
            self._synthesis_thread.start()
            self.is_playing_flag = True

            while self._current_play_index < len(self._tts_sentences) and not self.should_stop:
                idx = self._current_play_index
                
                # Emit highlight event
                send_event("highlight", {"idx": idx, "sid": self._tts_sids[idx], "text": self._tts_sentences[idx]})
                
                while self.paused and not self.should_stop:
                    self._resume_event.wait(0.1)
                if self.should_stop: break

                audio_file = None
                for _ in range(100): # Wait up to 5s
                    with self._audio_lock: audio_file = self._audio_files.get(idx)
                    if audio_file or self.should_stop: break
                    time.sleep(0.05)
                
                if not audio_file and not self.should_stop:
                    audio_file = self.synthesize_sentence(self._tts_sentences[idx], self._tts_voice, self._tts_speed, self._tts_lang)
                
                if not audio_file or self.should_stop:
                    self._current_play_index += 1
                    continue

                if self.player:
                    self.player.set_property("uri", f"file://{audio_file}")
                    self.player.set_state(Gst.State.PLAYING)
                    self.playback_finished = False
                    
                    while not self.playback_finished and not self.should_stop and not self.paused:
                        time.sleep(0.05)
                    
                    if not self.paused:
                        self.player.set_state(Gst.State.NULL)
                
                if not self.paused:
                    # Cleanup old files
                    with self._audio_lock:
                        old_idx = idx - 5
                        if old_idx in self._audio_files:
                            try: os.remove(self._audio_files[old_idx])
                            except: pass
                            del self._audio_files[old_idx]
                    self._current_play_index += 1

            self.is_playing_flag = False
            self._synthesis_stop.set()
            send_event("finished", {})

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
        self._synthesis_stop.set()
        self._resume_event.set()
        if self.player: self.player.set_state(Gst.State.NULL)
        if self.current_thread: self.current_thread.join(1.0)
        with self._audio_lock:
            for f in self._audio_files.values():
                try: os.remove(f)
                except: pass
            self._audio_files.clear()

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
                    voice=msg.get("voice", "af_sarah"),
                    speed=msg.get("speed", 1.0),
                    lang=msg.get("lang", "en-us")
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
    main_loop()
