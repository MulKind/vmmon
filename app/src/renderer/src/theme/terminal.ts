import type { ITheme } from '@xterm/xterm'

/**
 * Obsidian neutral dark terminal theme synced with VMMon 2.0 `--surface-0` (#08080a).
 * Retains full semantic ANSI 16-color palette for CLI/program output clarity.
 */
export const OBSIDIAN_TERMINAL_THEME: ITheme = {
  background: '#08080a',
  foreground: '#ededef',
  cursor: '#ededef',
  cursorAccent: '#08080a',
  selectionBackground: '#5b9dff40',
  black: '#1a1a1e',
  brightBlack: '#6b6b76',
  red: '#ff6369',
  brightRed: '#ff8f93',
  green: '#3ecf8e',
  brightGreen: '#74e0b0',
  yellow: '#f5b83d',
  brightYellow: '#ffd27a',
  blue: '#5b9dff',
  brightBlue: '#8fbcff',
  magenta: '#c792ea',
  brightMagenta: '#ddb6f5',
  cyan: '#5ccfe6',
  brightCyan: '#8fe0f0',
  white: '#d4d4d8',
  brightWhite: '#fafafa'
}
