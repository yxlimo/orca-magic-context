// Renders the real panel for real: `panel.tsx` is transpiled with esbuild, then executed against a
// stand-in for Orca's `orca` module. The stand-in implements the panel contract (atoms, `plugin`,
// `ui`, and the components the panel uses) and turns the component tree it returns into text, so a
// test can read what the panel would put on screen. This is how the panel's output is verified
// without the desktop app: the component code under test is the shipping `panel.tsx`, unchanged.

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** The `orca` module as the panel sees it: a store, a request/on channel, and the components. */
const SHIM = `
const byName = new Map()
export const atom = (name) => ({ name })
export const read = (a) => (byName.has(a.name) ? byName.get(a.name) : null)
export const set = (a, value) => {
  byName.set(a.name, value)
}
export const mount = (initial) => {
  for (const [key, value] of Object.entries(initial)) byName.set(key, value)
}

let requestHandler = null
export const setRequestHandler = (fn) => {
  requestHandler = fn
}
export const plugin = {
  request: async (name, input) => {
    if (requestHandler === null) throw new Error('no request handler')
    requests.push({ name, input })
    return requestHandler(name, input)
  },
  on: (event, handler) => {
    if (eventHandlers.has(event)) eventHandlers.get(event).add(handler)
    return { dispose() {} }
  }
}

/** Event handlers the panel registered with \`on\`, and every request it made, in order. */
const eventHandlers = new Map()
export const requests = []
export const on = (event, handler) => {
  if (!eventHandlers.has(event)) eventHandlers.set(event, new Set())
  eventHandlers.get(event).add(handler)
  return { dispose() {} }
}
export const emit = async (event, payload) => {
  for (const handler of eventHandlers.get(event) ?? []) {
    await handler(payload)
  }
}
export const handlerCount = (event) => (eventHandlers.get(event) ?? new Set()).size
export const ui = { has: () => true }

const node = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
export const h = (type, props, ...children) =>
  typeof type === 'function' ? type({ ...(props ?? {}), children }) : node(type, props, ...children)
export const Fragment = (props) => node('Fragment', {}, ...(props.children ?? []))

export const Text = (props) => node('Text', props, ...(props.children ?? []))
export const Heading = (props) => node('Heading', props, ...(props.children ?? []))
export const Badge = (props) => node('Badge', props, ...(props.children ?? []))
export const Progress = (props) => node('Progress', props)
export const Separator = (props) => node('Separator', props)
export const Spinner = (props) => node('Spinner', props)
export const EmptyState = (props) => node('EmptyState', props)
export const Card = (props) => node('Card', props, ...(props.children ?? []))
export const Button = (props) => node('Button', props, ...(props.children ?? []))
export const IconButton = (props) => node('IconButton', props)
export const Stack = (props) => node('Stack', props, ...(props.children ?? []))
export const Row = (props) => node('Row', props, ...(props.children ?? []))
`

/**
 * The panel's tree as text. Layout is approximated the way a terminal would: a Stack is one line per
 * child, a Row is one line, and a leaf prints its own text.
 */
function renderNode(node, depth, out) {
  if (node === null || node === undefined || node === false || node === true) {
    return
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      renderNode(child, depth, out)
    }
    return
  }
  if (typeof node === 'string' || typeof node === 'number') {
    const text = String(node).trim()
    if (text !== '') {
      out.push(`${'  '.repeat(depth)}${text}`)
    }
    return
  }
  const { type, props, children } = node
  switch (type) {
    case 'Text': {
      // Text is inline: `{a} ({b})` is one line, not one line per fragment.
      const parts = []
      for (const child of children.flat(Infinity)) {
        if (child === null || child === undefined || child === false || child === true) {
          continue
        }
        if (typeof child === 'object') {
          const inner = []
          renderNode(child, 0, inner)
          parts.push(inner.join(' '))
        } else {
          parts.push(String(child))
        }
      }
      const line = parts.join('').trim()
      if (line !== '') {
        out.push(`${'  '.repeat(depth)}${line}`)
      }
      return
    }
    case 'Badge':
      renderNode(children, depth, out)
      out[out.length - 1] = `${out[out.length - 1] ?? ''} [badge:${props.tone ?? 'neutral'}]`
      return
    case 'Heading':
      renderNode(`# ${children.flat(Infinity).join('')}`, depth, out)
      return
    case 'Progress':
      out.push(`${'  '.repeat(depth)}[progress] ${props.label ?? ''} ${props.value}%`)
      return
    case 'Separator':
      out.push(`${'  '.repeat(depth)}${'-'.repeat(40)}`)
      return
    case 'Spinner':
      out.push(`${'  '.repeat(depth)}[spinner] ${props.label ?? ''}`)
      return
    case 'EmptyState':
      out.push(`${'  '.repeat(depth)}[empty] ${props.title}: ${props.description ?? ''}`)
      return
    case 'IconButton':
      out.push(`${'  '.repeat(depth)}[icon:${props.icon}] ${props.label ?? ''}`)
      return
    case 'Button':
      out.push(`${'  '.repeat(depth)}[button:${props.icon ?? ''}] ${children.flat(Infinity).join('')}`)
      return
    case 'Card':
      out.push(`${'  '.repeat(depth)}[card] ${props.title ?? ''}${props.description ? ` — ${props.description}` : ''}`)
      for (const child of children) {
        renderNode(child, depth + 1, out)
      }
      return
    case 'Row': {
      const line = []
      for (const child of children) {
        const inner = []
        renderNode(child, 0, inner)
        line.push(...inner.map((part) => part.trim()))
      }
      const joined = line.filter((part) => part !== '').join('  ')
      if (joined !== '') {
        out.push(`${'  '.repeat(depth)}${joined}`)
      }
      return
    }
    case 'Stack':
      for (const child of children) {
        renderNode(child, depth, out)
      }
      return
    case 'Fragment':
      for (const child of children) {
        renderNode(child, depth, out)
      }
      return
    default:
      for (const child of children) {
        renderNode(child, depth, out)
      }
  }
}

/** Turns whatever the panel's component returned into the lines a person would read. */
export function renderToText(tree) {
  const out = []
  renderNode(tree, 0, out)
  return out.join('\n')
}

/**
 * Transpiles and runs the shipping panel with its `setup`, so a test can drive the events Orca
 * delivers: `emit('agent.status.changed', payload)` then `requests` shows what the panel asked for.
 *
 * `requestHandler` answers `plugin.request`; it defaults to refusing, which is the loading state.
 */
export async function mountPanel({ initial = {}, requestHandler = null, setup = true } = {}) {
  const esbuild = await import('esbuild')
  const dir = mkdtempSync(join(tmpdir(), 'orca-panel-'))
  const shimPath = join(dir, 'orca-shim.mjs')
  writeFileSync(shimPath, SHIM)
  // Bundled, not merely transpiled: the panel imports its own modules (`../event-scope.mjs`), and a
  // transpiled copy in a temp directory would resolve those against the temp directory. `orca` stays
  // external so it can be pointed at the stand-in.
  const built = await esbuild.build({
    stdin: {
      contents: await (await import('node:fs/promises')).readFile(
        new URL('./panel.tsx', import.meta.url),
        'utf8'
      ),
      resolveDir: dirname(fileURLToPath(new URL('./panel.tsx', import.meta.url))),
      sourcefile: 'panel.tsx',
      loader: 'tsx'
    },
    bundle: true,
    external: ['orca'],
    format: 'esm',
    jsxFactory: 'h',
    jsxFragment: 'Fragment',
    target: 'node22',
    write: false
  })
  const compiled = built.outputFiles[0]
  // The compiled JSX calls `h`/`Fragment`, which the panel itself does not import: Orca's bundler
  // injects them the same way.
  const shimUrl = JSON.stringify(pathToFileURL(shimPath).href)
  const code =
    `import { h as __h, Fragment as __Fragment } from ${shimUrl}\n` +
    `const h = __h, Fragment = __Fragment\n` +
    compiled.text.replace(/from ['"]orca['"]/g, `from ${shimUrl}`)
  const panelPath = join(dir, 'panel.mjs')
  writeFileSync(panelPath, code)
  const shim = await import(pathToFileURL(shimPath).href)
  const panel = await import(pathToFileURL(panelPath).href)
  shim.setRequestHandler(requestHandler)
  // Atoms are keyed by object identity, and the panel creates them at import time; priming by value
  // has to go through the shim so it writes the same store the panel reads.
  for (const [key, value] of Object.entries(initial)) {
    shim.mount({ [key]: value })
  }
  const subscriptions = []
  if (setup && typeof panel.setup === 'function') {
    panel.setup({ subscriptions, signal: new AbortController().signal })
  }
  return {
    render: () => renderToText(panel.default()),
    emit: shim.emit,
    requests: shim.requests,
    subscriptions,
    /** Resolves after the microtask queue drains, so an awaited `load` has landed. */
    settle: async () => {
      for (let i = 0; i < 20; i += 1) await Promise.resolve()
    }
  }
}

/**
 * Transpiles and runs the shipping panel, primed with `initial` atom values, and returns its text.
 * A one-shot convenience over `mountPanel`: no events are fired and no timers are waited for.
 */
export async function renderPanel({ initial = {}, requestHandler = null } = {}) {
  const mounted = await mountPanel({ initial, requestHandler, setup: false })
  return mounted.render()
}
