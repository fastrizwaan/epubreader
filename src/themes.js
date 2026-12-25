import Gtk from 'gi://Gtk'
import Gdk from 'gi://Gdk'
import GLib from 'gi://GLib'
import Gio from 'gi://Gio'
import Adw from 'gi://Adw'
import WebKit from 'gi://WebKit'
import { gettext as _ } from 'gettext'
import * as utils from './utils.js'

const scaleColor = (color, factor) => {
    const { red, green, blue } = utils.RGBA(color)
    return '#' + [red, green, blue].map(x =>
        Math.min(255, Math.trunc(Math.round(x * 255) * factor))
            .toString(16).padStart(2, '0')).join('')
}

// derive the dark variant from the colors of the light one
const makeTheme = (name, label, { fg, bg, link, darkLink }) => ({
    name, label,
    light: { fg, bg, link },
    dark: { fg: scaleColor(bg, .8), bg: scaleColor(fg, .9), link: darkLink },
})

export const themes = [
    {
        name: 'default', label: _('Default'),
        light: { fg: '#1e1e1e', bg: '#ffffff', link: '#0066cc', sidebar: '#ebebed' },
        dark: { fg: '#f0f0f0', bg: '#1d1d20', link: '#77bbee', sidebar: '#2e2e32' },
    },
    makeTheme('gray', _('Gray'),
        { fg: '#222222', bg: '#e0e0e0', link: '#4488cc', darkLink: '#88ccee' }),
    makeTheme('sepia', _('Sepia'),
        { fg: '#5b4636', bg: '#f1e8d0', link: '#008b8b', darkLink: '#48d1cc' }),
    makeTheme('grass', _('Grass'),
        { fg: '#242d17', bg: '#d7dbbd', link: '#177b4d', darkLink: '#a6d608' }),
    makeTheme('cherry', _('Cherry'),
        { fg: '#4e1609', bg: '#f0d1d5', link: '#de3838', darkLink: '#ff646e' }),
    makeTheme('sky', _('Sky'),
        { fg: '#262d48', bg: '#cedef5', link: '#2d53e5', darkLink: '#ff646e' }),
    makeTheme('solarized', _('Solarized'),
        { fg: '#002b36', bg: '#fdf6e3', link: '#268bd2', darkLink: '#268bd2' }),
    {
        name: 'gruvbox', label: _('Gruvbox'),
        light: { fg: '#3c3836', bg: '#fbf1c7', link: '#076678' },
        dark: { fg: '#ebdbb2', bg: '#282828', link: '#83a598' },
    },
    makeTheme('nord', _('Nord'),
        { fg: '#2e3440', bg: '#d8dee9', link: '#5e81ac', darkLink: '#88c0d0' }),
    makeTheme('green', _('Green'),
        { fg: '#111111', bg: '#8acf00', link: '#003fa3', darkLink: '#4fc3f7' }),
    makeTheme('turmeric', _('Turmeric'),
        { fg: '#28282c', bg: '#ffcf00', link: '#0a4fa8', darkLink: '#64b5f6' }),
    makeTheme('purple-gold', _('Purple Gold'),
        { fg: '#451843', bg: '#ffcf00', link: '#a3123f', darkLink: '#ff8fc7' }),
    makeTheme('green2', _('Green2'),
        { fg: '#004b01', bg: '#8acf00', link: '#003fa3', darkLink: '#4dd0e1' }),
    makeTheme('blue-yellow', _('Blue Yellow'),
        { fg: '#010745', bg: '#fbfc33', link: '#b3203a', darkLink: '#5cc8ff' }),
    makeTheme('blue-black', _('Blue Black'),
        { fg: '#050505', bg: '#71cfef', link: '#7a1fa2', darkLink: '#ffb74d' }),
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

for (const { light, dark } of themes) {
    light.sidebar ??= scaleColor(light.bg, .9)
    dark.sidebar ??= scaleColor(dark.bg, 1.3)
}

const getContrastColor = color => {
    const { red, green, blue } = utils.RGBA(color)
    return 0.299 * red + 0.587 * green + 0.114 * blue > 0.55 ? '#000' : '#fff'
}

// These variables are inherited, so setting them on a window recolors all its
// widgets, including popovers and dialogs, see
// https://gnome.pages.gitlab.gnome.org/libadwaita/doc/main/css-variables.html
const getVariables = ({ fg, bg, link, sidebar }, isDark) => {
    const mix = percent => `color-mix(in srgb, ${bg} ${100 - percent}%, ${fg})`
    const surfaces = {
        'window': bg,
        'view': bg,
        'headerbar': bg,
        'sidebar': sidebar,
        'secondary-sidebar': mix(3),
        'card': `color-mix(in srgb, ${fg} 8%, transparent)`,
        'dialog': bg,
        'popover': bg,
        'thumbnail': mix(7),
    }
    return Object.entries(surfaces).map(([name, color]) => `
            --${name}-bg-color: ${color};
            --${name}-fg-color: ${fg};`).join('') + `
            --headerbar-backdrop-color: ${bg};
            --sidebar-backdrop-color: ${sidebar};
            --secondary-sidebar-backdrop-color: ${mix(2)};
            --active-toggle-bg-color: ${isDark ? mix(25) : bg};
            --active-toggle-fg-color: ${fg};
            --accent-bg-color: ${link};
            --accent-fg-color: ${getContrastColor(link)};
            --accent-color: ${link};`
}

// the line between the sidebar and the page; the default one is covered by the
// background of the sidebar
const getSplitterColor = ({ fg, sidebar }) =>
    `color-mix(in srgb, ${sidebar} 75%, ${fg})`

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
            background: ${theme.light.sidebar};
            --splitter-color: ${getSplitterColor(theme.light)};
        }
        .sidebar-${id}:not(.background) toolbarview:dir(ltr) {
            box-shadow: inset -1px 0 var(--splitter-color);
        }
        .sidebar-${id}:not(.background) toolbarview:dir(rtl) {
            box-shadow: inset 1px 0 var(--splitter-color);
        }
        .is-dark .${id}, .is-dark .sidebar-${id}:not(.background) {
            color: ${theme.dark.fg};
            background: ${theme.dark.bg};
        }
        .is-dark .sidebar-${id}:not(.background) toolbarview {
            background: ${theme.dark.sidebar};
            --splitter-color: ${getSplitterColor(theme.dark)};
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

export const makeThemeMenu = action => {
    const menu = new Gio.Menu()
    for (const { name, label } of themes) {
        const item = Gio.MenuItem.new(label, null)
        item.set_action_and_target_value(action, new GLib.Variant('s', name))
        menu.append_item(item)
    }
    return menu
}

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
