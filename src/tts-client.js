import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export class TTSClient {
    #proc;
    #stdin;
    #stdout;
    #ready = false;
    #backend = 'kokoro';
    #voice = null;
    #speed = 1.0;
    #queue = [];
    #pendingResolvers = [];
    #voiceResolvers = [];
    #speakId = 0;

    constructor() {
    }

    async init() {
        if (this.#proc) return;

        try {
            const bin = GLib.find_program_in_path('python3');
            const script = GLib.build_filenamev([pkg.pkgdatadir, 'tts_service.py']);

            this.#proc = new Gio.Subprocess({
                argv: [bin, script],
                flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE
            });
            this.#proc.init(null);

            this.#stdin = new Gio.DataOutputStream({
                base_stream: this.#proc.get_stdin_pipe()
            });
            this.#stdout = new Gio.DataInputStream({
                base_stream: this.#proc.get_stdout_pipe()
            });

            this.#readLoop();
        } catch (e) {
            console.error('TTSClient init failed:', e);
            throw e;
        }
    }

    #readLoop() {
        this.#stdout.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
            try {
                const [line] = stream.read_line_finish_utf8(res);
                if (line !== null) {
                    const msg = JSON.parse(line);
                    this.#handleMessage(msg);
                    this.#readLoop();
                }
            } catch (e) {
                console.error('TTSClient read error:', e);
            }
        });
    }

    #handleMessage(msg) {
        if (msg.event === 'ready') {
            this.#ready = true;
            this.#backend = msg.backend;
        } else if (msg.event === 'highlight' || msg.event === 'finished'
            || msg.event === 'error') {
            // ignore what's left from before the last `speak()` or `stop()`
            if (msg.data.id !== this.#speakId) return;
            if (this.#pendingResolvers.length > 0) {
                const resolve = this.#pendingResolvers.shift();
                resolve(msg);
            } else {
                this.#queue.push(msg);
            }
        } else if (msg.event === 'voices') {
            // answers come in the same order as the requests
            this.#voiceResolvers.shift()?.(msg.data.voices);
        }
    }

    async #send(obj) {
        await this.init();
        const str = JSON.stringify(obj) + '\n';
        this.#stdin.put_string(str, null);
    }

    #cancel() {
        this.#speakId++;
        this.#queue = [];
        for (const resolve of this.#pendingResolvers) resolve({ event: 'cancelled' });
        this.#pendingResolvers = [];
    }

    // `prefetch` is the SSML that will likely be spoken next
    async speak(ssml, prefetch) {
        this.#cancel();
        const id = this.#speakId;
        await this.#send({
            command: 'speak',
            id,
            ssml: ssml,
            prefetch,
            voice: this.#voice,
            speed: this.#speed
        });
        let done = false;
        const next = async () => {
            if (id !== this.#speakId) return { done: true };
            const msg = this.#queue.shift() ?? await new Promise(resolve => {
                this.#pendingResolvers.push(resolve);
            });
            if (msg.event === 'cancelled') return { done: true };
            if (msg.event === 'error') throw new Error(msg.data.message);
            if (msg.event === 'finished')
                return { value: { message: 'END' }, done: false };
            return {
                value: {
                    mark: msg.data.sid,
                    message: msg.data.text
                },
                done: false
            };
        };

        const nextWrapper = async () => {
            if (done) return { done: true };
            const res = await next();
            if (res.value?.message === 'END') done = true;
            return res;
        };

        return {
            next: nextWrapper,
            [Symbol.asyncIterator]: () => ({ next: nextWrapper })
        };
    }

    pause() {
        return this.#send({ command: 'pause' });
    }

    resume() {
        return this.#send({ command: 'resume' });
    }

    stop() {
        this.#cancel();
        return this.#send({ command: 'stop' });
    }

    setRate(rate) {
        this.#speed = 1.0 + (rate / 100.0);
        return this.#send({ command: 'set_speed', speed: this.#speed });
    }

    async setBackend(backend) {
        this.#backend = backend;
        await this.#send({ command: 'set_backend', backend: backend });
    }

    async listSynthesisVoices() {
        const promise = new Promise(resolve => this.#voiceResolvers.push(resolve));
        await this.#send({ command: 'list_voices' });
        const voices = await promise;
        return voices.map(v => ({ name: v, lang: 'en-US', variant: 'none' }));
    }

    setVoice(voice) {
        this.#voice = voice;
    }
}
