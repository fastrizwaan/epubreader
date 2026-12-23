import Gtk from 'gi://Gtk'
import GObject from 'gi://GObject'
import { gettext as _ } from 'gettext'

import * as utils from './utils.js'
import { TTSClient } from './tts-client.js'

const ttsClient = new TTSClient()

GObject.registerClass({
    GTypeName: 'EpubReaderTTSBox',
    Template: pkg.moduleuri('ui/tts-box.ui'),
    Signals: {
        'init': { return_type: GObject.TYPE_JSOBJECT },
        'start': { return_type: GObject.TYPE_JSOBJECT },
        'resume': { return_type: GObject.TYPE_JSOBJECT },
        'backward': { return_type: GObject.TYPE_JSOBJECT },
        'forward': { return_type: GObject.TYPE_JSOBJECT },
        'backward-paused': {},
        'forward-paused': {},
        'highlight': {
            param_types: [GObject.TYPE_STRING],
            return_type: GObject.TYPE_JSOBJECT,
        },
        'next-paragraph': { return_type: GObject.TYPE_JSOBJECT },
        'next-section': { return_type: GObject.TYPE_JSOBJECT },
        'peek': { return_type: GObject.TYPE_JSOBJECT },
        'clear': {},
    },
    InternalChildren: [
        'tts-provider-dropdown', 'tts-voice-dropdown',
        'tts-rate-scale',
        'media-buttons', 'play-button',
    ],
}, class extends Gtk.Box {
    #state = 'stopped'
    #settings = utils.settings('tts')
    #updatingVoices = false
    #turn = 0
    defaultWidget = this._play_button
    constructor(params) {
        super(params)
        this.insert_action_group('tts', utils.addMethods(this, {
            actions: ['play', 'backward', 'forward', 'stop'],
        }))
        utils.setDirection(this._media_buttons, Gtk.TextDirection.LTR)

        if (this.#settings?.get_string('provider') === 'piper')
            this._tts_provider_dropdown.selected = 1
        this._tts_rate_scale.set_value(this.#settings?.get_double('rate') ?? 0)

        this._tts_provider_dropdown.connect('notify::selected', () => {
            this.stop()
            this.#settings?.set_string('provider', this.#provider)
            this.#updateVoices()
        })
        this._tts_voice_dropdown.connect('notify::selected', () => {
            if (this.#updatingVoices) return
            const voice = this._tts_voice_dropdown.selected_item?.get_string()
            if (!voice) return
            ttsClient.setVoice(voice)
            this.#settings?.set_string(`${this.#provider}-voice`, voice)
        })

        this.#connectScale(this._tts_rate_scale, rate => {
            this.#settings?.set_double('rate', rate)
            return ttsClient.setRate(rate)
        })

        ttsClient.setRate(this._tts_rate_scale.get_value()).catch(e => console.error(e))
        this.#updateVoices()
    }
    get currentClient() {
        return ttsClient
    }
    get #provider() {
        return this._tts_provider_dropdown.selected === 1 ? 'piper' : 'kokoro'
    }
    async #updateVoices() {
        try {
            const provider = this.#provider
            await ttsClient.setBackend(provider)
            const voices = (await ttsClient.listSynthesisVoices()).map(v => v.name)
            // changed again in the meantime
            if (provider !== this.#provider) return
            const saved = voices.indexOf(this.#settings?.get_string(`${provider}-voice`))
            // changing the model selects the first voice, which isn't the user's choice
            this.#updatingVoices = true
            this._tts_voice_dropdown.model = Gtk.StringList.new(voices)
            if (voices.length > 0) {
                const index = Math.max(0, saved)
                this._tts_voice_dropdown.selected = index
                ttsClient.setVoice(voices[index])
            }
        } catch (e) {
            console.error('Failed to update voices:', e)
        } finally {
            this.#updatingVoices = false
        }
    }
    #connectScale(scale, f) {
        scale.connect('value-changed', scale => {
            const shouldResume = this.state === 'playing'
            this.state = 'paused'
            this.currentClient.stop()
                .then(() => f(Math.trunc(scale.get_value())))
                .then(() => shouldResume ? this.start() : null)
                .catch(e => this.error(e))
        })
    }
    get state() {
        return this.#state
    }
    set state(state) {
        this.#state = state
        this._play_button.icon_name = state === 'playing'
            ? 'media-playback-pause-symbolic'
            : 'media-playback-start-symbolic'
    }
    // every action supersedes what was going on before; the returned number is
    // for telling if there has been another one since
    #init() {
        const turn = ++this.#turn
        return this.currentClient.stop().then(() => this.emit('init')).then(() => turn)
    }
    async #speak(ssml, turn) {
        this.state = 'playing'
        ssml = await ssml
        if (turn !== this.#turn) return
        if (!ssml) {
            const hasMore = await this.emit('next-section')
            if (turn !== this.#turn) return
            if (hasMore) return this.#continue()
            // reached the end of the book
            this.state = 'stopped'
            this.emit('clear')
            return
        }
        // get the next paragraph so that it can be synthesized in advance
        const next = await Promise.resolve(this.emit('peek')).catch(e => console.error(e))
        if (turn !== this.#turn) return
        const iter = await this.currentClient.speak(ssml, next)
        let state
        for await (const { mark, message } of iter) {
            if (mark) await this.emit('highlight', mark)
            else state = message
        }
        if (state === 'END' && turn === this.#turn) this.#continue()
    }
    // go on to the next paragraph after finishing one
    #continue() {
        this.#init()
            .then(turn => this.state === 'playing'
                ? this.#speak(this.emit('next-paragraph'), turn) : null)
            .catch(e => this.error(e))
    }
    speak(ssml) {
        this.#init().then(turn => this.#speak(ssml, turn)).catch(e => this.error(e))
    }
    play() {
        if (this.#state !== 'playing') this.start()
        else this.pause()
    }
    start() {
        this.#init()
            .then(turn => this.#speak(this.state === 'paused'
                ? this.emit('resume')
                : this.emit('start'), turn))
            .catch(e => this.error(e))
    }
    pause() {
        this.#turn++
        this.state = 'paused'
        this.currentClient.stop().catch(e => this.error(e))
    }
    stop() {
        this.#turn++
        this.state = 'stopped'
        this.emit('clear')
        this.currentClient.stop().catch(e => this.error(e))
    }
    backward() {
        this.#init()
            .then(turn => this.state === 'playing'
                ? this.#speak(this.emit('backward'), turn)
                : (this.state = 'paused', this.emit('backward-paused')))
            .catch(e => this.error(e))
    }
    forward() {
        this.#init()
            .then(turn => this.state === 'playing'
                ? this.#speak(this.emit('forward'), turn)
                : (this.state = 'paused', this.emit('forward-paused')))
            .catch(e => this.error(e))
    }
    error(e) {
        this.state = 'stopped'
        console.error(e)
        this.root.error(_('Text-to-Speech Error'),
            _('The speech engine failed. Piper voices need an internet connection the first time they are used.'))
    }
    kill() {
        this.emit = () => { }
        if (this.state === 'playing') this.currentClient.stop().catch(e => console.error(e))
    }
})


GObject.registerClass({
    GTypeName: 'EpubReaderMediaOverlayBox',
    Template: pkg.moduleuri('ui/media-overlay-box.ui'),
    Properties: utils.makeParams({
        'rate': 'double',
        'volume': 'double',
    }),
    Signals: {
        'start': {},
        'pause': {},
        'resume': {},
        'stop': {},
        'backward': {},
        'forward': {},
    },
    InternalChildren: [
        'volume-scale',
        'media-buttons', 'play-button',
    ],
}, class extends Gtk.Box {
    #state = 'stopped'
    defaultWidget = this._play_button
    constructor(params) {
        super(params)
        this.set_property('rate', 1)
        const actionGroup = utils.addMethods(this, {
            actions: ['play', 'backward', 'forward', 'stop'],
        })
        utils.addPropertyActions(this, ['rate'], actionGroup)
        this.insert_action_group('media-overlay', actionGroup)

        utils.setDirection(this._media_buttons, Gtk.TextDirection.LTR)

        // GtkScale, y u no implement GtkActionable?
        this._volume_scale.connect('value-changed', scale =>
            this.set_property('volume', scale.get_value()))
    }
    get state() {
        return this.#state
    }
    set state(state) {
        this.#state = state
        this._play_button.icon_name = state === 'playing'
            ? 'media-playback-pause-symbolic'
            : 'media-playback-start-symbolic'
    }
    play() {
        if (this.#state !== 'playing') this.start()
        else this.pause()
    }
    start() {
        if (this.state === 'paused') this.emit('resume')
        else this.emit('start')
        this.state = 'playing'
    }
    pause() {
        this.state = 'paused'
        this.emit('pause')
    }
    stop() {
        this.state = 'stopped'
        this.emit('stop')
    }
    backward() {
        if (this.state === 'stopped') this.state = 'playing'
        this.emit('backward')
    }
    forward() {
        if (this.state === 'stopped') this.state = 'playing'
        this.emit('forward')
    }
})
