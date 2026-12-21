/** RGB channels in the range 0–1 for color literals accepted by Hermes. */
export function hermesColorRgb(color: string): number[] | undefined {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(color)?.[1]
  const hsl = /^hsl\((\d+) (\d+)% (\d+)%\)$/i.exec(color)
  if (hex) {
    const bytes = hex.length === 3 ? [...hex].map(digit => digit.repeat(2)) : hex.slice(0, 6).match(/../g)!
    return bytes.map(byte => Number.parseInt(byte, 16) / 255)
  } else if (hsl) {
    const hue = Number(hsl[1]) % 360 / 30
    const saturation = Math.min(Number(hsl[2]), 100) / 100
    const lightness = Math.min(Number(hsl[3]), 100) / 100
    const amplitude = saturation * Math.min(lightness, 1 - lightness)
    return [0, 8, 4].map(offset => {
      const k = (offset + hue) % 12
      return lightness - amplitude * Math.max(-1, Math.min(k - 3, 9 - k, 1))
    })
  }
}
