import Gtk from 'gi://Gtk'
import Gdk from 'gi://Gdk'
import GLib from 'gi://GLib'
import Adw from 'gi://Adw'
import WebKit from 'gi://WebKit'
import { gettext as _ } from 'gettext'
import * as utils from './utils.js'

export const themes = [
    {
        name: 'default', label: _('Default'),
        light: { fg: '#000000', bg: '#ffffff', link: '#0066cc' },
        dark: { fg: '#e0e0e0', bg: '#222222', link: '#77bbee' },
    },
    {
        name: 'gray', label: _('Gray'),
        light: { fg: '#222222', bg: '#e0e0e0', link: '#4488cc' },
        dark: { fg: '#c6c6c6', bg: '#444444', link: '#88ccee' },
    },
    {
        name: 'sepia', label: _('Sepia'),
        light: { fg: '#5b4636', bg: '#f1e8d0', link: '#008b8b' },
        dark: { fg: '#ffd595', bg: '#342e25', link: '#48d1cc' },
    },
    {
        name: 'grass', label: _('Grass'),
        light: { fg: '#232c16', bg: '#d7dbbd', link: '#177b4d' },
        dark: { fg: '#d8deba', bg: '#333627', link: '#a6d608' },
    },
    {
        name: 'cherry', label: _('Cherry'),
        light: { fg: '#4e1609', bg: '#f0d1d5', link: '#de3838' },
        dark: { fg: '#e5c4c8', bg: '#462f32', link: '#ff646e' },
    },
    {
        name: 'sky', label: _('Sky'),
        light: { fg: '#262d48', bg: '#cedef5', link: '#2d53e5' },
        dark: { fg: '#babee1', bg: '#282e47', link: '#ff646e' },
    },
    {
        name: 'solarized', label: _('Solarized'),
        light: { fg: '#586e75', bg: '#fdf6e3', link: '#268bd2' },
        dark: { fg: '#93a1a1', bg: '#002b36', link: '#268bd2' },
    },
    {
        name: 'gruvbox', label: _('Gruvbox'),
        light: { fg: '#3c3836', bg: '#fbf1c7', link: '#076678' },
        dark: { fg: '#ebdbb2', bg: '#282828', link: '#83a598' },
    },
    {
        name: 'nord', label: _('Nord'),
        light: { fg: '#2e3440', bg: '#eceff4', link: '#5e81ac' },
        dark: { fg: '#d8dee9', bg: '#2e3440', link: '#88c0d0' },
    },
    {
        name: 'green', label: _('Green'),
        light: { fg: '#111111', bg: '#8acf00', link: '#003fa3' },
        dark: { fg: '#6ea500', bg: '#0f0f0f', link: '#4fc3f7' },
    },
    {
        name: 'turmeric', label: _('Turmeric'),
        light: { fg: '#28282c', bg: '#ffcf00', link: '#0a4fa8' },
        dark: { fg: '#cca500', bg: '#242427', link: '#64b5f6' },
    },
    {
        name: 'purple-gold', label: _('Purple Gold'),
        light: { fg: '#451843', bg: '#ffcf00', link: '#a3123f' },
        dark: { fg: '#cca500', bg: '#3e153c', link: '#ff8fc7' },
    },
    {
        name: 'green2', label: _('Green2'),
        light: { fg: '#004b01', bg: '#8acf00', link: '#003fa3' },
        dark: { fg: '#7cba00', bg: '#004300', link: '#4dd0e1' },
    },
    {
        name: 'blue-yellow', label: _('Blue Yellow'),
        light: { fg: '#010745', bg: '#fbfc33', link: '#b3203a' },
        dark: { fg: '#c8c928', bg: '#00063e', link: '#5cc8ff' },
    },
    {
        name: 'blue-black', label: _('Blue Black'),
        light: { fg: '#050505', bg: '#71cfef', link: '#7a1fa2' },
        dark: { fg: '#5aa5bf', bg: '#040404', link: '#ffb74d' },
    },
]

for (const { file, name } of utils.listDir(pkg.configpath('themes'))) try {
    if (!/\.json$/.test(name)) continue
    const theme = utils.readJSONFile(file)
    themes.push({
        name,
        label: theme.label ?? name.replace(/\.json$/, ''),
        light: {
            fg: theme.light.fg,
            bg: theme.light.bg,
            link: theme.light.link,
        },
        dark: {
            fg: theme.dark.fg,
            bg: theme.dark.bg,
            link: theme.dark.link,
        },
    })
} catch (e) {
    console.error(e)
}

const getContrastColor = color => {
    const { red, green, blue } = utils.RGBA(color)
    return 0.299 * red + 0.587 * green + 0.114 * blue > 0.55 ? '#000' : '#fff'
}

// These variables are inherited, so setting them on a window recolors all its
// widgets, including popovers and dialogs, see
// https://gnome.pages.gitlab.gnome.org/libadwaita/doc/main/css-variables.html
const getVariables = ({ fg, bg, link }, isDark) => {
    const mix = percent => `color-mix(in srgb, ${bg} ${100 - percent}%, ${fg})`
    const surfaces = {
        'window': bg,
        'view': bg,
        'headerbar': bg,
        'sidebar': mix(5),
        'secondary-sidebar': mix(3),
        'card': `color-mix(in srgb, ${fg} 8%, transparent)`,
        'dialog': mix(3),
        'popover': mix(7),
        'thumbnail': mix(7),
    }
    return Object.entries(surfaces).map(([name, color]) => `
            --${name}-bg-color: ${color};
            --${name}-fg-color: ${fg};`).join('') + `
            --headerbar-backdrop-color: ${bg};
            --sidebar-backdrop-color: ${mix(3)};
            --secondary-sidebar-backdrop-color: ${mix(2)};
            --active-toggle-bg-color: ${isDark ? mix(25) : bg};
            --active-toggle-fg-color: ${fg};
            --accent-bg-color: ${link};
            --accent-fg-color: ${getContrastColor(link)};
            --accent-color: ${link};`
}

const themeCssProvider = new Gtk.CssProvider()
themeCssProvider.load_from_data(`
    .theme-container .card {
        padding: 9px;
    }
` + themes.map(theme => {
    const id = `theme-${GLib.uuid_string_random()}`
    theme.id = id
    return `
        .${id}, .sidebar-${id}:not(.background) {
            color: ${theme.light.fg};
            background: ${theme.light.bg};
        }
        .sidebar-${id}:not(.background) toolbarview {
            background: rgba(0, 0, 0, .08);
        }
        .is-dark .${id}, .is-dark .sidebar-${id}:not(.background) {
            color: ${theme.dark.fg};
            background: ${theme.dark.bg};
        }
        .is-dark .sidebar-${id}:not(.background) toolbarview {
            background: rgba(255, 255, 255, .05);
        }
        .${id} highlight {
            background: ${theme.light.link};
        }
        .is-dark .${id} highlight {
            background: ${theme.dark.link};
        }
        .${id} popover highlight, .is-dark .${id} popover highlight {
            background: var(--accent-bg-color);
        }
    ` + (theme.name === 'default' ? '' : `
        .window-${id} {${getVariables(theme.light)}
        }
        .window-${id}.is-dark {${getVariables(theme.dark, true)}
        }
    `)
}).join(''), -1)

export const addThemeStyles = () => Gtk.StyleContext.add_provider_for_display(
    Gdk.Display.get_default(), themeCssProvider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)

const viewSettings = utils.settings('viewer.view')

export const getTheme = name => themes.find(theme => theme.name === name) ?? themes[0]
const getCurrentTheme = () => getTheme(viewSettings?.get_string('theme'))

// call `f` now, and whenever the theme changes, until the widget is destroyed
const followTheme = (widget, f) => {
    f(getCurrentTheme())
    const handler = viewSettings?.connect('changed::theme', () => f(getCurrentTheme()))
    if (handler) widget.connect('destroy', () => viewSettings.disconnect(handler))
}

export const themeWindow = window => {
    const styleManager = Adw.StyleManager.get_default()
    const updateDark = () => styleManager.dark
        ? window.add_css_class('is-dark') : window.remove_css_class('is-dark')
    updateDark()
    const handler = styleManager.connect('notify::dark', updateDark)
    window.connect('destroy', () => styleManager.disconnect(handler))

    let lastClass
    followTheme(window, theme => {
        if (lastClass) window.remove_css_class(lastClass)
        lastClass = `window-${theme.id}`
        window.add_css_class(lastClass)
    })
    return window
}

// for web views that are part of the interface, with a transparent background
export const themeWebView = webView => {
    const getStyle = ({ fg, bg, link }) => `html {
        color: ${fg};
        --theme-bg: ${bg};
        --theme-fg: ${fg};
        --theme-link: ${link};
        --theme-link-fg: ${getContrastColor(link)};
    }`
    const manager = webView.get_user_content_manager()
    followTheme(webView, theme => {
        manager.remove_all_style_sheets()
        if (theme.name === 'default') return
        manager.add_style_sheet(new WebKit.UserStyleSheet(`${getStyle(theme.light)}
            @media (prefers-color-scheme: dark) { ${getStyle(theme.dark)} }`,
            WebKit.UserContentInjectedFrames.ALL_FRAMES,
            WebKit.UserStyleLevel.AUTHOR, null, null))
    })
    return webView
}

export const invertTheme = ({ light, dark }) => ({ light, dark, inverted: {
    fg: utils.invertColor(dark.fg),
    link: utils.invertColor(dark.link),
} })
