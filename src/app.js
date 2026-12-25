import Gtk from 'gi://Gtk'
import Adw from 'gi://Adw'
import GObject from 'gi://GObject'
import GLib from 'gi://GLib'
import Gio from 'gi://Gio'
import Gdk from 'gi://Gdk'
import WebKit from 'gi://WebKit'
import { gettext as _, ngettext } from 'gettext'
import { vprintf } from './format.js'
import * as utils from './utils.js'
import { addThemeStyles, themeWindow } from './themes.js'
import { Library, getURIStore } from './library.js'
import { BookViewer, importFiles } from './book-viewer.js'

const formatVersion = (a, b, c) => `${a ?? '?'}.${b ?? '?'}.${c ?? '?'}`

const getImportVersion = lib =>
    formatVersion(lib.MAJOR_VERSION, lib.MINOR_VERSION, lib.MICRO_VERSION)

const getGJSVersion = () => {
    const [a, b, c, d, e] = imports.system.version.toString()
    return formatVersion(a, b + c, d + e)
}

const getDebugInfo = () => {
    try {
        return `System: ${GLib.get_os_info('NAME') ?? 'Unknown'} ${GLib.get_os_info('VERSION') ?? GLib.get_os_info('BUILD_ID') ?? ''}
Desktop: ${GLib.getenv('XDG_CURRENT_DESKTOP') ?? 'Unknown'}
Session: ${GLib.getenv('XDG_SESSION_DESKTOP') ?? 'UNknown'} (${GLib.getenv('XDG_SESSION_TYPE') ?? 'Unknown'})
Language: ${GLib.getenv('LANG') ?? 'Unknown'}

Versions:
- ePubReader ${pkg.version}
- GJS ${getGJSVersion()}
- GTK ${getImportVersion(Gtk)}
- Adwaita ${getImportVersion(imports.gi.Adw)}
- GLib ${getImportVersion(GLib)}
- WebKitGTK ${getImportVersion(WebKit)}

User directories:
- ${GLib.get_user_data_dir()}
- ${GLib.get_user_cache_dir()}
`
    } catch (e) {
        console.error(e)
        return ''
    }
}

const makeOpenDialog = () => {
    const dialog = new Gtk.FileDialog()
    const ebooks = new Gtk.FileFilter({
        name: _('E-Book Files'),
        mime_types: [
            'application/epub+zip',
            'application/x-mobipocket-ebook',
            'application/vnd.amazon.mobi8-ebook',
            'application/x-mobi8-ebook',
            'application/x-fictionbook+xml',
            'application/x-zip-compressed-fb2',
            'application/vnd.comicbook+zip',
        ],
    })
    dialog.filters = new Gio.ListStore()
    dialog.filters.append(new Gtk.FileFilter({
        name: _('All Files'),
        patterns: ['*'],
    }))
    dialog.filters.append(ebooks)
    dialog.default_filter = ebooks
    return dialog
}

const ApplicationWindow = GObject.registerClass({
    GTypeName: 'EpubReaderApplicationWindow',
    Properties: utils.makeParams({
        'file': 'object',
    }),
}, class extends Adw.ApplicationWindow {
    #library
    #bookViewer
    #stack = new Gtk.Stack()
    #cookie
    constructor(params) {
        super(params)
        Object.assign(this, {
            handle_menubar_accel: false,
            title: pkg.localeName,
            default_width: 1200,
            default_height: 750,
            content: new Adw.ToastOverlay({ child: this.#stack }),
        })

        themeWindow(this)

        utils.addMethods(this, {
            actions: [
                'open', 'open-or-import', 'import-folder',
                'close', 'show-library', 'show-menu', 'new-window', 'open-copy',
            ],
            props: ['fullscreened'],
        })

        utils.bindSettings('window', this,
            ['default-width', 'default-height', 'maximized', 'fullscreened'])


        this.connect('notify::fullscreened', (win) => {
            let app = Gio.Application.get_default()
            if (this.is_fullscreen()) {
                this.#cookie = app.inhibit(win, Gtk.ApplicationInhibitFlags.IDLE,
                    'Reading book in fullscreen')
                if (this.#cookie == 0)
                    console.error('Failed to inhibit session idle')
            } else if (this.#cookie > 0) {
                app.uninhibit(this.#cookie)
            }
        })

        if (this.file) this.openFile(this.file)
        else this.showLibrary()
    }
    add_toast(toast) {
        this.content.add_toast(toast)
    }
    error(heading, body) {
        const dialog = new Adw.AlertDialog({
            heading, body,
        })
        dialog.add_response('close', _('Close'))
        dialog.present(this)
    }
    actionDialog() {
        const window = themeWindow(new Adw.Window({
            modal: true,
            transient_for: this.root,
            content: new Adw.ToolbarView(),
            default_width: 400,
        }))
        window.add_controller(utils.addShortcuts({ 'Escape|<ctrl>w': () => window.close() }))
        const header = new Adw.HeaderBar({
            show_title: false,
            show_start_title_buttons: false,
            show_end_title_buttons: false,
        })
        header.pack_start(utils.connect(new Gtk.Button({
            label: _('Cancel'),
        }), { 'clicked': () => window.close() }))
        const button = utils.addClass(new Gtk.Button(), 'suggested-action')
        header.pack_end(button)
        window.content.add_top_bar(header)
        return { button, window }
    }
    openFile(file) {
        this.file = file
        if (!this.#bookViewer) {
            this.#bookViewer = new BookViewer()
            this.#stack.add_child(this.#bookViewer)
        }
        this.#stack.transition_type = Gtk.StackTransitionType.SLIDE_LEFT
        this.#stack.visible_child = this.#bookViewer
        this.#bookViewer.open(file)
    }
    openOPDS(uri) {
        this.showLibrary()
        this.#library.showCatalog(uri)
    }
    open() {
        const dialog = makeOpenDialog()
        dialog.open(this, null, (_, res) => {
            try {
                const file = dialog.open_finish(res)
                this.openFile(file)
            } catch (e) {
                if (e instanceof Gtk.DialogError) console.debug(e)
                else console.error(e)
            }
        })
    }
    openOrImport() {
        const dialog = makeOpenDialog()
        dialog.open_multiple(this, null, (_, res) => {
            try {
                const files = dialog.open_multiple_finish(res)
                if (files.get_n_items() === 1) this.openFile(files.get_item(0))
                else this.importBooks(Array.from(utils.gliter(files), x => x[1]))
            } catch (e) {
                if (e instanceof Gtk.DialogError) console.debug(e)
                else console.error(e)
            }
        })
    }
    async importBooks(files) {
        const n = files.length
        const progress = new Adw.Toast({
            title: vprintf(ngettext('Adding %d book…', 'Adding %d books…', n), [n]),
            timeout: 0,
        })
        this.add_toast(progress)
        try {
            const results = await importFiles(files)
            const failed = results.filter(([, result]) => result instanceof Error)
            for (const [file, e] of failed)
                console.warn(`Failed to import ${file.get_path()}: ${e.message}`)
            const m = failed.length
            if (n > m) this.add_toast(new Adw.Toast({
                title: vprintf(ngettext(
                    'Imported %d book',
                    'Imported %d books', n - m), [n - m]),
            }))
            if (m) this.add_toast(new Adw.Toast({
                title: vprintf(ngettext(
                    'Failed to import %d book',
                    'Failed to import %d books', m), [m]),
            }))
        } catch (e) {
            console.error(e)
            this.add_toast(new Adw.Toast({ title: _('Could not import books') }))
        } finally {
            progress.dismiss()
        }
    }
    importFolder() {
        const dialog = new Gtk.FileDialog({ title: _('Add Folder') })
        dialog.select_folder(this, null, (_, res) => {
            try {
                const folder = dialog.select_folder_finish(res)
                this.importBooksInFolder(folder).catch(e => console.error(e))
            } catch (e) {
                if (e instanceof Gtk.DialogError) console.debug(e)
                else console.error(e)
            }
        })
    }
    async importBooksInFolder(folder) {
        const files = await utils.findFiles(folder, /\.epub$/i)
        const uris = getURIStore().getFileURIs()
        const newFiles = files.filter(file => !uris.has(file.get_uri()))
        if (newFiles.length) await this.importBooks(newFiles)
        else this.add_toast(new Adw.Toast({
            title: files.length
                ? _('All books in this folder are already in the library')
                : _('No EPUB files found in this folder'),
        }))
    }
    showLibrary() {
        this.file = null
        this.title = pkg.localeName
        if (!this.#library) {
            this.#library = new Library()
            this.#stack.add_child(this.#library)
        }
        this.#stack.transition_type = Gtk.StackTransitionType.SLIDE_RIGHT
        this.#stack.visible_child = this.#library
        if (this.#bookViewer) {
            this.#stack.remove(this.#bookViewer)
            this.#bookViewer = null
        }
    }
    showMenu() {
        if (this.#bookViewer) this.#bookViewer.showPrimaryMenu()
    }
    addWindow(file) {
        const { application } = this
        const win = new ApplicationWindow({ application, file })
        new Gtk.WindowGroup().add_window(win)
        win.present()
    }
    newWindow() {
        this.addWindow(null)
    }
    openCopy() {
        this.addWindow(this.file)
    }
})

export const Application = GObject.registerClass({
    GTypeName: 'EpubReaderApplication',
}, class extends Adw.Application {
    constructor(params) {
        super(params)
        this.application_id = pkg.name
        this.flags = Gio.ApplicationFlags.HANDLES_OPEN

        utils.addMethods(this, {
            actions: ['about', 'quit'],
            signals: ['startup', 'activate', 'open', 'window-removed'],
        })

        for (const [key, val] of Object.entries({
            'app.quit': ['<ctrl>q'],
            'app.about': ['F1'],
            'win.close': ['<ctrl>w'],
            'win.fullscreened': ['F11'],
            'win.show-menu': ['F10'],
            'win.open': ['<ctrl>o'],
            'win.open-copy': ['<ctrl>n'],
        })) this.set_accels_for_action(key, val)
    }
    connectStartup() {
        const settings = utils.settings()
        if (settings) {
            const styleManager = Adw.StyleManager.get_default()
            styleManager.color_scheme = settings.get_int('color-scheme')
            styleManager.connect('notify::color-scheme', () =>
                settings.set_int('color-scheme', styleManager.color_scheme))
        }
        const viewSettings = utils.settings('viewer.view')
        if (viewSettings) this.add_action(viewSettings.create_action('theme'))

        const theme = Gtk.IconTheme.get_for_display(Gdk.Display.get_default())
        if (pkg.useResource) theme.add_resource_path(pkg.modulepath('/icons'))
        else theme.add_search_path(pkg.modulepath('/icons'))

        addThemeStyles()
        const cssProvider = new Gtk.CssProvider()
        cssProvider.load_from_data(`
            gridview {
                padding: 12px;
            }

            /* remove flowboxchild padding so things align better
               when mixing flowbox and other widgets;
               why does Adwaita has flowboxchild padding, anyway?
               there's already row-/column-spacing, plus you can set margin */
            flowboxchild {
                padding: 0;
            }

            .large-button {
                padding: 6px;
            }
            .small-button {
                transform: scale(.7);
            }
            .chips button {
                border-radius: 9999px;
            }

            checkbutton.theme-selector {
                padding: 0;
                min-height: 44px;
                min-width: 44px;
                padding: 1px;
                background-clip: content-box;
                border-radius: 9999px;
                box-shadow: inset 0 0 0 1px var(--border-color);
            }
            checkbutton.theme-selector:checked {
                box-shadow: inset 0 0 0 2px var(--accent-bg-color);
            }
            checkbutton.theme-selector.follow {
                background-image: linear-gradient(to bottom right, #fff 49.99%, #202020 50.01%);
            }
            checkbutton.theme-selector.light {
                background-color: #fff;
            }
            checkbutton.theme-selector.dark {
                background-color: #202020;
            }
            checkbutton.theme-selector radio {
                -gtk-icon-source: none;
                border: none;
                background: none;
                box-shadow: none;
                min-width: 12px;
                min-height: 12px;
                transform: translate(27px, 14px);
                padding: 2px;
            }
            checkbutton.theme-selector radio:checked {
                -gtk-icon-source: -gtk-icontheme("object-select-symbolic");
                background-color: var(--accent-bg-color);
                color: var(--accent-fg-color);
            }

            .card-sidebar {
                padding: 8px;
            }
            .card-sidebar .card {
                padding: 6px 12px 6px 0;
            }
            .card-sidebar .card:dir(rtl) {
                padding: 6px 0 6px 12px;
            }
            .card-sidebar row {
                margin: 4px 0;
            }
            .card-sidebar, .card-sidebar row.activatable {
                background-color: transparent;
            }
            .card-sidebar.flat-list .card {
                padding: 6px 12px;
            }

            .book-image-frame {
                box-shadow: 0 6px 12px rgba(0, 0, 0, .15);
            }
            .book-image-frame-small {
                box-shadow: 0 3px 6px rgba(0, 0, 0, .15);
                border-radius: 6px;
            }
            .book-image-full {
                box-shadow: 0 0 0 1px rgba(0, 0, 0, .1);
            }
            .overlaid windowcontrols > button > image {
                background: rgba(0, 0, 0, .5);
                color: #fff;
            }
            .overlaid windowcontrols > button:hover > image {
                background: rgba(40, 40, 40, .5);
            }
            .overlaid windowcontrols > button:active > image {
                background: rgba(60, 60, 60, .5);
            }

            .book-unavailable {
                opacity: .4;
            }
            .book-status {
                padding: 3px 6px;
                border-radius: 6px;
                background: var(--popover-bg-color);
                color: var(--popover-fg-color);
                box-shadow: 0 1px 3px rgba(0, 0, 0, .3);
            }

            .book-list {
                background: transparent;
            }
            .book-list row {
                margin-top: -1px;
                border-top: 1px solid var(--border-color);
            }
            /* set min-width to 1px,
               so we can have variable width progress bars a la Kindle */
            progress, trough {
                min-width: 1px;
            }
        `, -1)
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(),
            cssProvider,
            Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
    }
    connectActivate(application) {
        if (this.activeWindow) {
            this.activeWindow.present()
            return
        }
        const win = new ApplicationWindow({ application })
        new Gtk.WindowGroup().add_window(win)
        win.present()
    }
    connectOpen(application, files) {
        const oldWins = this.get_windows()
        file: for (const file of files) {
            if (file.get_uri_scheme() === 'opds') {
                const oldWin = oldWins.find(win => !win.file)
                const uri = file.get_uri()
                if (oldWin) oldWin.openOPDS(uri)
                else {
                    const win = new ApplicationWindow({ application })
                    new Gtk.WindowGroup().add_window(win)
                    win.openOPDS(uri)
                    win.present()
                }
                continue
            }
            else for (const oldWin of oldWins) {
                if (oldWin.file?.get_uri() === file.get_uri()) {
                    oldWin.present()
                    continue file
                }
            }
            const win = new ApplicationWindow({ application, file })
            new Gtk.WindowGroup().add_window(win)
            win.present()
        }
    }
    connectWindowRemoved(application, window) {
        // this seems to be needed for destroying the web view
        window.run_dispose()
    }
    about() {
        const win = new Adw.AboutDialog({
            application_name: pkg.localeName,
            application_icon: pkg.name,
            version: pkg.version,
            comments: _('Read e-books in style'),
            developer_name: 'Mohammed Asif Ali Rizvan',
            developers: ['Mohammed Asif Ali Rizvan <fast.rizwaan@gmail.com>',
                'John Factotum (original Foliate author)'],
            artists: ['John Factotum', 'Tobias Bernard <tbernard@gnome.org>'],
            // Translators: put your names here, one name per line
            // they will be shown in the "About" dialog
            translator_credits: _('translator-credits'),
            license_type: Gtk.License.GPL_3_0,
            website: 'https://github.com/fastrizwaan/epubreader',
            issue_url: 'https://github.com/fastrizwaan/epubreader/issues',
            support_url: 'https://github.com/fastrizwaan/epubreader/blob/gtk4/docs/faq.md',
            debug_info: getDebugInfo(),
        })
        win.add_acknowledgement_section(_('Based on'), ['Foliate by John Factotum https://github.com/johnfactotum/foliate'])
        win.add_link(_('Source Code'), 'https://github.com/fastrizwaan/epubreader')
        win.add_legal_section('foliate-js', null, Gtk.License.MIT_X11, null)
        win.add_legal_section('zip.js',
            'Copyright © 2022 Gildas Lormeau',
            Gtk.License.BSD_3, null)
        win.add_legal_section('fflate',
            'Copyright © 2020 Arjun Barrett',
            Gtk.License.MIT_X11, null)
        win.add_legal_section('PDF.js',
            '©Mozilla and individual contributors',
            Gtk.License.APACHE_2_0, null)
        win.present(this.active_window)
    }
})
