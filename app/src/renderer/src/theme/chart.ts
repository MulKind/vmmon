import { readCssVar } from '../util'

/**
 * Safely apply an alpha (0..1) to a CSS color (supports 3/6/8-digit hex, rgb/rgba, or CSS var()).
 * Avoids fragile `color + '55'` string concatenation that breaks on `rgb()` or `var()`.
 */
export function withAlpha(rawColor: string, alpha: number): string {
  const a = Math.max(0, Math.min(1, alpha))
  let color = rawColor.trim()
  if (color.startsWith('var(') && color.endsWith(')')) {
    const varName = color.slice(4, -1).split(',')[0].trim()
    color = readCssVar(varName, '#6aa1ff')
  }
  if (color.startsWith('#')) {
    const hex = color.slice(1)
    if (hex.length === 3) {
      const r = parseInt(hex[0] + hex[0], 16)
      const g = parseInt(hex[1] + hex[1], 16)
      const b = parseInt(hex[2] + hex[2], 16)
      return `rgba(${r}, ${g}, ${b}, ${a})`
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16)
      const g = parseInt(hex.slice(2, 4), 16)
      const b = parseInt(hex.slice(4, 6), 16)
      return `rgba(${r}, ${g}, ${b}, ${a})`
    }
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(color)
  if (rgb) {
    return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${a})`
  }
  return color
}

export interface ChartThemePalette {
  text: string
  axis: string
  border: string
  grid: string
  tooltipBg: string
  series1: string
  series2: string
  series3: string
  series4: string
  series5: string
  warn: string
}

export function readChartTheme(): ChartThemePalette {
  return {
    text: readCssVar('--text-1', '#ededef'),
    axis: readCssVar('--chart-axis', '#85858f'),
    border: readCssVar('--border2', 'rgba(255,255,255,0.12)'),
    grid: readCssVar('--chart-grid', '#1c1c20'),
    tooltipBg: readCssVar('--chart-tooltip-bg', 'rgba(19,19,22,0.94)'),
    series1: readCssVar('--chart-1', '#6aa1ff'),
    series2: readCssVar('--chart-2', '#d4d4d8'),
    series3: readCssVar('--chart-3', '#8b8b96'),
    series4: readCssVar('--chart-4', '#4673c4'),
    series5: readCssVar('--chart-5', '#6b6b76'),
    warn: readCssVar('--warn', '#f5b83d')
  }
}
