// Splits a document into blocks and sentences for text-to-speech.
//
// What's spoken and what's highlighted come from the same `Sentence`, and every
// sentence has an ID that's unique across blocks and documents. So a sentence
// can't be confused with another one, even if their texts are identical, and
// the ID of a sentence that's no longer being read is recognized as such.

const NS = {
    XML: 'http://www.w3.org/XML/1998/namespace',
    SSML: 'http://www.w3.org/2001/10/synthesis',
    EPUB: 'http://www.idpf.org/2007/ops',
}

const blockTags = new Set([
    'address', 'article', 'aside', 'audio', 'blockquote', 'body', 'caption',
    'dd', 'details', 'dialog', 'div', 'dl', 'dt', 'fieldset', 'figcaption',
    'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header',
    'hgroup', 'hr', 'li', 'main', 'math', 'nav', 'ol', 'p', 'pre', 'section',
    'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
    'video',
])

// `rt` and `rp` would repeat the text that they annotate
const ignoredTags = new Set([
    'head', 'noscript', 'rp', 'rt', 'script', 'style', 'template', 'title',
])

const abbreviation = /(?:\b(?:mr|mrs|ms|dr|prof|st|eg|ie|etc|vs|p|pp|rev|gen|col|maj|capt|sgt|lt|cmdr|dept|univ|assn|bros|inc|ltd|co|corp)|(?:^|\s)[a-z]|(?:^|\s)[a-z]\.[a-z])\.\s*['"”’]*\s*$/i

const isNoteRef = el => el.getAttribute('role') === 'doc-noteref'
    || (el.getAttributeNS(NS.EPUB, 'type') ?? el.getAttribute('epub:type'))
        ?.split(/\s/).includes('noteref')
    || el.localName === 'sup' && el.querySelector('a')
        && /^\W*(?:\d{1,4}|[a-z])?\W*$/i.test(el.textContent)

const isIgnored = el => ignoredTags.has(el.localName.toLowerCase())
    || el.hasAttribute('hidden') || isNoteRef(el)

const getLang = node => {
    for (let el = node.parentElement; el; el = el.parentElement) {
        const lang = el.getAttribute('lang') || el.getAttributeNS(NS.XML, 'lang')
        if (lang) return lang
    }
}

const makeSegmenter = lang => {
    // the language comes from the book, and can be missing or invalid
    try {
        return new Intl.Segmenter(lang || 'en', { granularity: 'sentence' })
    } catch {
        return new Intl.Segmenter('en', { granularity: 'sentence' })
    }
}

// get arrays of pieces of text; a piece without a node is a line break
const getBlocks = root => {
    const blocks = []
    let pieces = []
    const flush = () => {
        if (pieces.some(({ text }) => text.trim())) blocks.push(pieces)
        pieces = []
    }
    const walk = node => {
        for (const child of node.childNodes) {
            const { nodeType } = child
            if (nodeType === 3 || nodeType === 4)
                pieces.push({ node: child, text: child.data })
            else if (nodeType === 1) {
                if (isIgnored(child)) continue
                const name = child.localName.toLowerCase()
                if (name === 'br') pieces.push({ text: ' ' })
                else if (blockTags.has(name)) {
                    flush()
                    walk(child)
                    flush()
                }
                else walk(child)
            }
        }
    }
    walk(root)
    flush()
    return blocks
}

const splitSentences = (str, lang) => {
    // line breaks in the source are just spaces, but the segmenter would treat
    // them as paragraph separators; note that the length must not change
    const text = str.replace(/[\n\r\t\f\v\u0085\u2028\u2029]/g, ' ')
    const result = []
    for (const { segment, index } of makeSegmenter(lang).segment(text)) {
        const last = result.at(-1)
        const shouldMerge = last && (abbreviation.test(last.text)
            || !/[\p{L}\p{N}]/u.test(last.text)
            // only punctuation, or a continuation, as in “What?” he said.
            || !/[\p{L}\p{N}]/u.test(segment)
            || /^[^\p{L}\p{N}]*\p{Ll}/u.test(segment))
        if (shouldMerge) last.text += segment
        else result.push({ start: index, text: segment })
    }
    return result.filter(({ text }) => /[\p{L}\p{N}]/u.test(text))
}

const makeRange = (pieces, start, end) => {
    const range = pieces.find(({ node }) => node).node.ownerDocument.createRange()
    let offset = 0
    let hasStart
    for (const { node, text } of pieces) {
        const next = offset + text.length
        if (node) {
            if (!hasStart && start < next) {
                range.setStart(node, Math.max(0, start - offset))
                hasStart = true
            }
            if (offset < end) range.setEnd(node, Math.min(text.length, end - offset))
        }
        if (next >= end) break
        offset = next
    }
    return range
}

let instances = 0

export class TTS {
    #blocks
    #sentences = new Map()
    #id = instances++
    #index = -1
    #current = 0
    constructor(doc, highlight) {
        this.doc = doc
        this.highlight = highlight
        this.#blocks = getBlocks(doc.body ?? doc.documentElement)
    }
    // returns an array of `{ id, text, range }`
    #getSentences(index) {
        if (!this.#blocks[index]) return []
        if (!this.#sentences.has(index)) {
            const pieces = this.#blocks[index]
            const str = pieces.map(({ text }) => text).join('')
            const lang = getLang(pieces.find(({ node }) => node).node)
            const sentences = splitSentences(str, lang).map(({ start, text }, i) => {
                const from = start + text.length - text.trimStart().length
                const to = start + text.trimEnd().length
                return {
                    id: `${this.#id}.${index}.${i}`,
                    text: str.slice(from, to),
                    range: makeRange(pieces, from, to),
                }
            })
            this.#sentences.set(index, sentences)
        }
        return this.#sentences.get(index)
    }
    #isSpeakable(index) {
        const sentences = this.#getSentences(index)
        // skip what isn't displayed, such as footnotes shown in popups
        return sentences.length > 0 && (!this.doc.defaultView
            || sentences.some(({ range }) => range.getClientRects().length > 0))
    }
    #find(index, dir) {
        for (; index >= 0 && index < this.#blocks.length; index += dir)
            if (this.#isSpeakable(index)) return index
        return -1
    }
    #getSSML(index, from = 0) {
        const doc = document.implementation.createDocument(NS.SSML, 'speak')
        for (const { id, text } of this.#getSentences(index).slice(from)) {
            const mark = doc.createElementNS(NS.SSML, 'mark')
            mark.setAttribute('name', id)
            // control characters are not allowed in XML
            // eslint-disable-next-line no-control-regex
            doc.documentElement.append(mark, text.replace(/[\x00-\x1f\ufffe\uffff]/g, ' ') + ' ')
        }
        return new XMLSerializer().serializeToString(doc)
    }
    #goTo(index, from = 0) {
        if (index < 0) return
        this.#index = index
        this.#current = from
        return this.#getSSML(index, from)
    }
    start() {
        return this.#goTo(this.#find(0, 1))
    }
    resume() {
        return this.#index < 0 ? this.start() : this.#goTo(this.#index, this.#current)
    }
    next() {
        return this.#goTo(this.#find(this.#index + 1, 1))
    }
    #moveToSentence(index, i, paused) {
        const ssml = this.#goTo(index, i)
        if (ssml && paused)
            this.highlight(this.#getSentences(index)[i].range.cloneRange())
        return ssml
    }
    prevSentence(paused) {
        if (this.#index < 0) return this.nextSentence(paused)
        if (this.#current > 0)
            return this.#moveToSentence(this.#index, this.#current - 1, paused)
        const index = this.#find(this.#index - 1, -1)
        // repeat the first sentence if there's nothing before it
        return index < 0 ? this.#moveToSentence(this.#index, 0, paused)
            : this.#moveToSentence(index, this.#getSentences(index).length - 1, paused)
    }
    nextSentence(paused) {
        if (this.#current + 1 < this.#getSentences(this.#index).length)
            return this.#moveToSentence(this.#index, this.#current + 1, paused)
        return this.#moveToSentence(this.#find(this.#index + 1, 1), 0, paused)
    }
    // get what `next()` would return, without moving
    peek() {
        const index = this.#find(this.#index + 1, 1)
        if (index >= 0) return this.#getSSML(index)
    }
    // start from the sentence that contains the start of the range
    from(range) {
        for (let i = 0; i < this.#blocks.length; i++) {
            const { node } = this.#blocks[i].findLast(({ node }) => node)
            if (range.comparePoint(node, node.length) < 0 || !this.#isSpeakable(i)) continue
            const j = this.#getSentences(i).findIndex(sentence =>
                sentence.range.compareBoundaryPoints(Range.START_TO_END, range) > 0)
            if (j >= 0) return this.#goTo(i, j)
        }
    }
    setMark(id) {
        // ignore sentences that don't belong to the current block
        const i = this.#getSentences(this.#index).findIndex(x => x.id === id)
        if (i < 0) return
        this.#current = i
        this.highlight(this.#getSentences(this.#index)[i].range.cloneRange())
    }
}
