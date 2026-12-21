import { resolve } from 'node:path'

export const rendererRoot = resolve('src/renderer')

export const rendererAlias = {
  '@': resolve('src/renderer/src'),
  '@adapters': resolve('src/adapters'),
  '@shared': resolve('src/shared')
}

export const sharedAlias = {
  '@shared': resolve('src/shared')
}
